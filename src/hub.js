'use strict';
// The brain: watches each app's real state, runs health checks, spots crash
// loops, and carries out Start / Stop / Restart.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { loadApps, saveApps, normalizeApp, slugify } = require('./config');
const { StateStore, EventLog } = require('./store');
const { readPs, treeStats, portOwner } = require('./procs');
const health = require('./health');
const logs = require('./logs');
const { MacHealth } = require('./mac');
const { SystemStats } = require('./stats');
const { Notifier } = require('./notify');
const pkg = require('../package.json');

const MIN = 60 * 1000;
const fmtDate = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

class Hub extends EventEmitter {
  constructor({ paths, settings, backend, notifier, mac, timers = true }) {
    super();
    this.paths = paths;
    this.settings = settings;
    this.backend = backend;
    this.notifier = notifier || new Notifier();
    this.state = new StateStore(paths.state);
    this.events = new EventLog(paths.events);
    this.mac = mac || new MacHealth({ paths, isAwakeHeld: () => this.awakeHeld() });
    this.stats = new SystemStats({ file: path.join(path.dirname(paths.state), 'mac-history.json') });
    this.apps = new Map();
    this.warnings = {};
    this.rt = new Map();
    this.configError = null;
    this.backendError = null;
    this.lastConfigText = null;
    this.startedAt = Date.now();
    this.useTimers = timers;
    this.intervals = [];
    this.caffeinate = null;
    this.macSummary = null;
    this.events.listeners.push(() => this.changed());
  }

  r(id) {
    if (!this.rt.has(id)) {
      this.rt.set(id, { loaded: false, pid: null, lastExit: null, runs: null, disabled: false, cpu: 0, memMb: 0, uptime: null, startedAt: null, healthFails: 0, healthOkSinceStart: false, healthMsg: null, busy: null, needsApply: false, portOwner: null, pids: [] });
    }
    return this.rt.get(id);
  }

  changed() {
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => { this._emitTimer = null; this.emit('change'); }, 150);
  }

  logFile(id) { return this.backend.logFile(id); }

  // ---------- startup ----------

  async init() {
    fs.mkdirSync(this.paths.logs, { recursive: true });
    fs.mkdirSync(this.paths.privateAgents, { recursive: true });
    const cfg = loadApps(this.paths.config);
    this.lastConfigText = cfg.text;
    this.configError = cfg.errors.length ? cfg.errors.join('\n') : null;
    for (const app of cfg.apps) { this.apps.set(app.id, app); this.warnings[app.id] = cfg.warnings[app.id] || []; }

    let snap = new Map();
    try { snap = await this.backend.snapshot(); } catch (e) { this.backendError = e.message; }
    for (const app of this.apps.values()) {
      try { await this.reconcile(app, snap); } catch (e) { this.events.add(app.id, 'bad', `Could not set up: ${e.message}`); }
    }
    this.state.save();
    this.holdAwake();
    await this.mac.computerName();
    await this.tick();
    if (this.useTimers) {
      setTimeout(() => this.healthTick(), 1500);
      this.intervals.push(setInterval(() => this.tick(), 2000));
      this.intervals.push(setInterval(() => this.statsTick(), 5000));
      this.intervals.push(setInterval(() => this.healthTick(), (this.settings.healthIntervalSec || 15) * 1000));
      this.intervals.push(setInterval(() => this.portTick(), 15000));
      this.intervals.push(setInterval(() => this.maintenance(), 10 * MIN));
      this.intervals.push(setInterval(() => this.refreshMac(), 60000));
      this.intervals.push(setInterval(() => this.stats.sample().catch(() => {}), 10000));
      fs.watchFile(this.paths.config, { interval: 2000 }, () => this.reloadConfig().catch((e) => { this.configError = e.message; this.changed(); }));
      this.statsTick();
      this.refreshMac();
      this.maintenance();
    }
  }

  async reconcile(app, snap) {
    const s = this.state.app(app.id);
    const j = snap.get(app.id) || { loaded: false };
    const changed = await this.backend.write(app);
    if (j.loaded && changed) this.r(app.id).needsApply = true;
    if (j.loaded && s.crashLoop) s.crashLoop = false; // launchd gave it a fresh start (e.g. after reboot)
    if (s.desired == null) {
      if (j.loaded) s.desired = 'running';
      else if (app.start_at_login) await this.doStart(app, 'First start (Start at login is on)');
      else s.desired = 'stopped';
    } else if (s.desired === 'running' && !j.loaded) {
      if (s.crashLoop) return;
      if (app.start_at_login) await this.doStart(app, 'Started by AppKeeper (Start at login is on)');
      else {
        s.desired = 'stopped';
        s.stopReason = 'login-off';
        s.stoppedAt = Date.now();
        this.events.add(app.id, 'off', 'Not started after the Mac restarted (Start at login is off)');
      }
    } else if (s.desired === 'stopped' && j.loaded) {
      s.desired = 'running';
    }
    if (s.desired === 'stopped' && !j.loaded && !j.disabled) await this.backend.disable(app);
  }

  async doStart(app, why) {
    const s = this.state.app(app.id);
    s.desired = 'running';
    s.crashLoop = false;
    s.loopResetAt = Date.now();
    s.stopReason = null;
    this.events.add(app.id, 'info', why);
    logs.appendMarker(this.logFile(app.id), why);
    await this.backend.start(app);
  }

  // ---------- config file ----------

  async reloadConfig() {
    let text;
    try { text = fs.readFileSync(this.paths.config, 'utf8'); } catch { text = ''; }
    if (text === this.lastConfigText) return;
    this.lastConfigText = text;
    let cfg;
    try { cfg = loadApps(this.paths.config); } catch (e) { this.configError = e.message; this.changed(); return; }
    if (cfg.errors.length) { this.configError = cfg.errors.join('\n'); this.changed(); return; }
    this.configError = null;
    const next = new Map(cfg.apps.map((a) => [a.id, a]));
    for (const [id, old] of this.apps) {
      if (!next.has(id)) {
        await this.backend.remove(old);
        this.apps.delete(id);
        this.rt.delete(id);
        this.state.remove(id);
        this.events.add(id, 'off', 'Removed from apps.yaml');
      }
    }
    let snap = new Map();
    try { snap = await this.backend.snapshot(); } catch { /* keep going */ }
    for (const [id, app] of next) {
      this.warnings[id] = cfg.warnings[id] || [];
      const old = this.apps.get(id);
      this.apps.set(id, app);
      if (!old) { await this.reconcile(app, snap); this.events.add(id, 'info', 'Added from apps.yaml'); continue; }
      if (JSON.stringify(old) !== JSON.stringify(app)) {
        const changed = await this.backend.write(app);
        if (changed && this.r(id).loaded) this.r(id).needsApply = true;
        this.events.add(id, 'info', 'Settings changed in apps.yaml');
      }
    }
    this.state.save();
    this.changed();
  }

  saveConfig(list) {
    if (this.configError) throw new HttpError(409, 'Fix the error in apps.yaml first', this.configError);
    this.lastConfigText = saveApps(this.paths.config, list);
  }

  // ---------- watching ----------

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const snap = await this.backend.snapshot();
      this.backendError = null;
      const now = Date.now();
      for (const app of this.apps.values()) {
        const id = app.id;
        const j = snap.get(id) || { loaded: false, pid: null, lastExit: null };
        const r = this.r(id);
        const s = this.state.app(id);
        const prev = { loaded: r.loaded, pid: r.pid, runs: r.runs };
        let runs = r.runs;
        if (j.loaded && (j.pid !== prev.pid || !j.pid || runs == null)) {
          const inf = await this.backend.info(id);
          if (inf && inf.runs != null) runs = inf.runs;
        }
        r.loaded = !!j.loaded;
        r.pid = j.pid || null;
        r.lastExit = j.lastExit;
        r.disabled = !!j.disabled;
        if (r.pid && r.pid !== prev.pid) {
          r.startedAt = now; r.uptime = 0; r.healthFails = 0; r.healthOkSinceStart = false; r.healthMsg = null; r.portOwner = null;
        }
        if (!r.pid) { r.cpu = 0; r.memMb = 0; r.uptime = null; r.pids = []; }

        if (!r.busy && prev.loaded && r.loaded) {
          let relaunches = 0;
          if (runs != null && prev.runs != null && runs > prev.runs) relaunches = runs - prev.runs;
          else if (runs == null && prev.pid && r.pid && r.pid !== prev.pid) relaunches = 1;
          if (prev.pid && !r.pid) {
            const code = r.lastExit;
            this.events.add(id, code === 0 ? 'off' : 'bad', code === 0 ? 'Exited normally (code 0)' : `Crashed, exit code ${code}`);
          }
          if (relaunches > 0) await this.onRelaunch(app, relaunches, r.lastExit);
        } else if (!r.busy && prev.loaded && !r.loaded && !s.crashLoop && s.desired === 'running') {
          s.desired = 'stopped';
          s.stopReason = 'outside';
          s.stoppedAt = now;
          this.events.add(id, 'off', 'Unloaded outside AppKeeper');
          this.state.save();
        }
        r.runs = runs;

        if (r.busy) {
          const b = r.busy;
          const age = now - b.since;
          if (b.kind === 'stopping' && !r.loaded) r.busy = null;
          else if (b.kind === 'starting' && r.pid) r.busy = null;
          else if (b.kind === 'restarting' && r.pid && r.pid !== b.fromPid) r.busy = null;
          else if (age > 25000) r.busy = null;
          if (!r.busy && b.kind !== 'stopping' && r.pid) {
            // a fresh process: count runs from here
            r.runs = runs;
          }
        }
      }
      for (const app of this.apps.values()) {
        const r = this.r(app.id);
        if (r.pid && !r.busy && !r.healthOkSinceStart && !r.quickBusy && (app.health || app.port) && !this.state.app(app.id).crashLoop) this.quickHealth(app, r);
      }
      this.changed();
    } catch (e) {
      this.backendError = e.message;
      this.changed();
    } finally {
      this.ticking = false;
    }
  }

  // Right after a start, check every tick until the first success so the
  // dashboard flips to Running quickly. Failures here are not counted.
  quickHealth(app, r) {
    r.quickBusy = true;
    const pid = r.pid;
    health.check(app).then((res) => {
      r.quickBusy = false;
      if (!res || !res.ok || r.pid !== pid || r.busy || r.healthOkSinceStart) return;
      r.healthFails = 0; r.healthOkSinceStart = true; r.healthMsg = null;
      this.events.add(app.id, 'ok', `Health check OK (${res.ms} ms)`);
    }, () => { r.quickBusy = false; });
  }

  recentRestarts(s, sinceMs) {
    const from = Math.max(Date.now() - sinceMs, s.loopResetAt || 0);
    return s.autoRestarts.filter((t) => t >= from).length;
  }

  async onRelaunch(app, n, code) {
    const s = this.state.app(app.id);
    const now = Date.now();
    for (let i = 0; i < n; i++) s.autoRestarts.push(now);
    s.autoRestarts = s.autoRestarts.filter((t) => now - t < 24 * 60 * MIN);
    const after = code != null ? ` (last exit code ${code})` : '';
    this.events.add(app.id, 'info', n > 1 ? `Relaunched ${n} times by ${this.backend.name}${after}` : `Relaunched by ${this.backend.name}${after}`);
    this.notifier.send(`${app.id}:crash`, app.name, `Crashed${code != null ? ` (exit code ${code})` : ''} and was restarted`);
    this.state.save();
    await this.checkCrashLoop(app, code);
  }

  async checkCrashLoop(app, code) {
    const s = this.state.app(app.id);
    const { count, windowMin } = this.settings.crashLoop;
    const n = this.recentRestarts(s, windowMin * MIN);
    if (n < count || s.crashLoop) return;
    s.crashLoop = true;
    s.crashMsg = `${code != null && code !== 0 ? `Exited with code ${code}, ` : 'Restarted '}${n} times in ${windowMin} min. Auto-restart paused.`;
    this.state.save();
    this.events.add(app.id, 'bad', `Crash loop: ${n} restarts in ${windowMin} min. Auto-restart paused, see the log.`);
    logs.appendMarker(this.logFile(app.id), `crash loop: ${n} restarts in ${windowMin} min, auto-restart paused`);
    this.notifier.send(`${app.id}:loop`, app.name, `Crash loop: ${n} restarts in ${windowMin} min. Auto-restart paused.`);
    const r = this.r(app.id);
    r.busy = null;
    try { await this.backend.pause(app); } catch (e) { this.events.add(app.id, 'bad', `Could not pause: ${e.message}`); }
  }

  async statsTick() {
    const running = [...this.apps.values()].filter((a) => this.r(a.id).pid);
    if (!running.length) return;
    const procs = await readPs();
    for (const app of running) {
      const r = this.r(app.id);
      const t = treeStats(procs, r.pid);
      if (!t) continue;
      r.cpu = t.cpu; r.memMb = t.memMb; r.pids = t.pids;
      if (t.uptime != null) r.uptime = t.uptime;
    }
    this.statsAt = Date.now();
    this.changed();
  }

  async healthTick() {
    const now = Date.now();
    const jobs = [];
    for (const app of this.apps.values()) {
      const r = this.r(app.id);
      const s = this.state.app(app.id);
      if (!r.pid || r.busy || s.crashLoop || !(app.health || app.port)) continue;
      const pid = r.pid;
      jobs.push((async () => {
        const res = await health.check(app);
        if (!res || r.pid !== pid || r.busy) return;
        r.lastHealthAt = Date.now();
        if (res.ok) {
          if (r.healthFails > 0) this.events.add(app.id, 'ok', 'Health check OK again');
          else if (!r.healthOkSinceStart) this.events.add(app.id, 'ok', `Health check OK (${res.ms} ms)`);
          r.healthFails = 0; r.healthOkSinceStart = true; r.healthMsg = null;
          return;
        }
        const inGrace = !r.healthOkSinceStart && now - (r.startedAt || now) < app.health_grace * 1000;
        if (inGrace) { r.healthMsg = 'Waiting for the first answer'; return; }
        r.healthFails++;
        r.healthMsg = res.error;
        this.events.add(app.id, 'warn', `Health check failed (${r.healthFails} of 3): ${res.error}`);
        if (r.healthFails >= 3 && app.restart !== 'never') {
          this.events.add(app.id, 'warn', 'Not answering 3 times in a row, restarting');
          this.notifier.send(`${app.id}:health`, app.name, `Not answering (${res.error}). Restarting it.`);
          logs.appendMarker(this.logFile(app.id), `health check failed 3 times (${res.error}), restarting`);
          s.autoRestarts.push(Date.now());
          this.state.save();
          r.busy = { kind: 'restarting', since: Date.now(), fromPid: r.pid, auto: true };
          r.healthFails = 0;
          try { await this.backend.restart(app); } catch (e) { r.busy = null; this.events.add(app.id, 'bad', `Restart failed: ${e.message}`); }
          await this.checkCrashLoop(app, null);
        }
      })());
    }
    await Promise.all(jobs);
    this.changed();
  }

  async portTick() {
    for (const app of this.apps.values()) {
      const r = this.r(app.id);
      if (!app.checkPort || r.pid) { r.portOwner = null; continue; }
      r.portOwner = await portOwner(app.checkPort);
    }
    this.changed();
  }

  maintenance() {
    const now = Date.now();
    for (const app of this.apps.values()) {
      if (logs.rotate(this.logFile(app.id))) this.events.add(app.id, 'info', 'Log rotated (over 10 MB)');
      const s = this.state.app(app.id);
      s.autoRestarts = s.autoRestarts.filter((t) => now - t < 24 * 60 * MIN);
    }
    logs.rotate(`${this.paths.logs}/hub.log`);
    this.holdAwake();
    this.stats.save();
    this.state.save();
  }

  async refreshMac() {
    try { this.macSummary = (await this.mac.check()).summary; this.changed(); } catch { /* ignore */ }
  }

  holdAwake() {
    if (process.platform !== 'darwin' || !this.settings.preventSleep) return;
    if (this.caffeinate && this.caffeinate.exitCode === null) return;
    try {
      this.caffeinate = spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
      this.caffeinate.on('error', () => { this.caffeinate = null; });
    } catch { this.caffeinate = null; }
  }

  awakeHeld() { return !!(this.caffeinate && this.caffeinate.exitCode === null && !this.caffeinate.killed); }

  // ---------- actions ----------

  get(id) {
    const app = this.apps.get(id);
    if (!app) throw new HttpError(404, `No app with id "${id}"`);
    return app;
  }

  async action(id, kind) {
    const app = this.get(id);
    const r = this.r(id);
    const s = this.state.app(id);
    if (r.busy) throw new HttpError(409, `${app.name} is busy ${r.busy.kind}, try again in a moment`);
    const now = Date.now();
    try {
      if (kind === 'start') {
        r.busy = { kind: 'starting', since: now };
        this.changed();
        await this.doStart(app, 'Started by you');
        r.needsApply = false;
      } else if (kind === 'stop') {
        r.busy = { kind: 'stopping', since: now };
        s.desired = 'stopped'; s.stopReason = 'user'; s.stoppedAt = now; s.crashLoop = false;
        this.changed();
        this.events.add(id, 'off', 'Stopped by you');
        logs.appendMarker(this.logFile(id), 'stopped from dashboard');
        await this.backend.stop(app);
      } else if (kind === 'restart') {
        r.busy = { kind: 'restarting', since: now, fromPid: r.pid };
        s.desired = 'running'; s.crashLoop = false; s.loopResetAt = now; s.stopReason = null;
        this.changed();
        this.events.add(id, 'info', r.needsApply ? 'Restarted by you (applying new settings)' : 'Restarted by you');
        logs.appendMarker(this.logFile(id), 'restart requested from dashboard');
        await this.backend.restart(app, { reload: r.needsApply });
        r.needsApply = false;
      } else {
        throw new HttpError(400, `Unknown action "${kind}"`);
      }
    } catch (e) {
      r.busy = null;
      if (!(e instanceof HttpError)) this.events.add(id, 'bad', `${kind} failed: ${e.message}`);
      this.changed();
      throw e;
    } finally {
      this.state.save();
    }
    setTimeout(() => this.tick(), 400);
    return { ok: true };
  }

  async restartAll() {
    const ids = [...this.apps.values()].filter((a) => this.r(a.id).loaded && !this.r(a.id).busy).map((a) => a.id);
    await Promise.allSettled(ids.map((id) => this.action(id, 'restart')));
    return { ok: true, restarted: ids };
  }

  formToApp(raw, id) {
    const env = {};
    if (raw.env && typeof raw.env === 'object') Object.assign(env, raw.env);
    const app = {
      id, name: raw.name, dir: raw.dir, run: raw.run,
      link: raw.link || undefined, health: raw.health || undefined,
      port: raw.port === '' || raw.port == null ? undefined : Number(raw.port),
      restart: raw.restart || 'always',
      start_at_login: raw.start_at_login !== false,
      env, env_file: raw.env_file || undefined,
      login_shell: raw.login_shell === true,
    };
    const r = normalizeApp(app, 0);
    if (r.errors.length) throw new HttpError(400, r.errors.map((e) => e.replace(/^app "[^"]*": |^app #\d+: /, '')).join('\n'));
    return r;
  }

  async addApp(raw, { start = true } = {}) {
    let id = raw.id ? String(raw.id) : slugify(raw.name);
    if (!raw.id) { const base = id; let n = 2; while (this.apps.has(id)) id = `${base}-${n++}`; }
    if (this.apps.has(id)) throw new HttpError(409, `An app with id "${id}" already exists`);
    const { app, warnings } = this.formToApp(raw, id);
    this.saveConfig([...this.apps.values(), app]);
    this.apps.set(id, app);
    this.warnings[id] = warnings;
    const s = this.state.app(id);
    s.desired = 'stopped';
    this.events.add(id, 'info', 'Added from the dashboard');
    await this.backend.write(app);
    if (start) await this.action(id, 'start');
    else await this.backend.disable(app);
    this.state.save();
    this.changed();
    return { ok: true, id };
  }

  async updateApp(id, raw) {
    this.get(id);
    const { app, warnings } = this.formToApp(raw, id);
    this.saveConfig([...this.apps.values()].map((a) => (a.id === id ? app : a)));
    this.apps.set(id, app);
    this.warnings[id] = warnings;
    this.events.add(id, 'info', 'Settings changed from the dashboard');
    const changed = await this.backend.write(app);
    const r = this.r(id);
    if (r.loaded && changed) { r.needsApply = true; await this.action(id, 'restart'); }
    this.changed();
    return { ok: true, id };
  }

  async removeApp(id) {
    const app = this.get(id);
    if (this.r(id).busy) throw new HttpError(409, `${app.name} is busy, try again in a moment`);
    this.saveConfig([...this.apps.values()].filter((a) => a.id !== id));
    await this.backend.remove(app);
    this.apps.delete(id);
    this.rt.delete(id);
    this.state.remove(id);
    this.events.add(id, 'off', 'Removed from the dashboard');
    this.changed();
    return { ok: true };
  }

  // ---------- what the page sees ----------

  view(app) {
    const r = this.r(app.id);
    const s = this.state.app(app.id);
    const hasHealth = !!(app.health || app.port);
    let st;
    if (r.busy) st = r.busy.kind;
    else if (s.crashLoop) st = 'crash';
    else if (!r.loaded) st = 'stopped';
    else if (r.pid) st = hasHealth && r.healthFails > 0 ? 'unhealthy' : hasHealth && !r.healthOkSinceStart ? 'starting' : 'running';
    else st = app.restart === 'always' || (app.restart === 'on-crash' && r.lastExit !== 0) ? 'waiting' : 'exited';

    let msg = '';
    if (st === 'crash') msg = s.crashMsg || 'Keeps crashing. Auto-restart paused.';
    else if (st === 'stopped') msg = s.stopReason === 'login-off' ? 'Not started after the Mac restarted (Start at login is off).'
      : s.stopReason === 'outside' ? 'Unloaded outside AppKeeper.'
        : s.stoppedAt ? `Stopped by you on ${fmtDate(s.stoppedAt)}. Stays off after a restart.` : 'Not started yet.';
    else if (st === 'unhealthy') msg = `Health check failed ${r.healthFails} of 3: ${r.healthMsg}. ${app.restart === 'never' ? 'Restart policy is "never".' : 'Restarts automatically at 3.'}`;
    else if (st === 'starting' && !r.busy) msg = r.healthMsg === 'Waiting for the first answer' || !r.healthMsg ? 'Waiting for the first good health check.' : r.healthMsg;
    else if (st === 'waiting') msg = `Exited with code ${r.lastExit}. Restarts within 10 s.`;
    else if (st === 'exited') msg = `Exited with code ${r.lastExit}. Restart policy: ${app.restart}.`;

    const warnings = [...(this.warnings[app.id] || [])];
    if (r.needsApply) warnings.unshift('Settings changed. Restart to apply them.');
    if (r.portOwner) warnings.unshift(`Port ${app.checkPort} is already used by ${r.portOwner.cmd || 'another process'} (PID ${r.portOwner.pid}). Stop it first, e.g. kill ${r.portOwner.pid}`);

    return {
      id: app.id, name: app.name, run: app.run, dir: app.dir, link: app.link,
      health: app.health || (app.port ? `port ${app.port}` : ''),
      restart: app.restart, startAtLogin: app.start_at_login,
      state: st, busy: !!r.busy, msg, warnings,
      pid: r.pid, cpu: r.cpu, memMb: r.memMb, uptime: r.uptime,
      restarts24h: s.autoRestarts.filter((t) => Date.now() - t < 24 * 60 * MIN).length,
      lastExit: r.lastExit, log: this.logFile(app.id),
    };
  }

  snapshot() {
    return {
      at: Date.now(),
      hub: {
        name: this.mac._name || os.hostname(), platform: process.platform, backend: this.backend.name,
        version: pkg.version, startedAt: this.startedAt, macUptime: Math.round(os.uptime()),
      },
      configError: this.configError,
      backendError: this.backendError,
      configPath: this.paths.config,
      home: os.homedir(),
      mac: this.macSummary,
      system: this.stats.summary(),
      apps: [...this.apps.values()].map((a) => this.view(a)),
    };
  }

  rawApp(id) {
    const a = this.get(id);
    return { id: a.id, name: a.name, dir: a.dir, run: a.run, link: a.link, health: a.health, port: a.port, restart: a.restart, start_at_login: a.start_at_login, env: a.env, env_file: a.env_file, login_shell: a.login_shell };
  }

  async shutdown() {
    for (const i of this.intervals) clearInterval(i);
    fs.unwatchFile(this.paths.config);
    this.state.flush();
    if (this.useTimers) this.stats.save();
    if (this.caffeinate) try { this.caffeinate.kill(); } catch { /* gone */ }
    await this.backend.shutdown();
  }
}

module.exports = { Hub, HttpError };
