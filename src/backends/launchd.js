'use strict';
// macOS backend: every app is its own launchd LaunchAgent. launchd keeps it
// alive; AppKeeper only writes the plist and calls launchctl.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { buildScript, buildEnv } = require('./common');

const PREFIX = 'com.appkeeper.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function plistValue(v, ind) {
  const pad = '\t'.repeat(ind);
  if (v === true) return `${pad}<true/>`;
  if (v === false) return `${pad}<false/>`;
  if (typeof v === 'number') return `${pad}<integer>${Math.trunc(v)}</integer>`;
  if (Array.isArray(v)) return `${pad}<array>\n${v.map((x) => plistValue(x, ind + 1)).join('\n')}\n${pad}</array>`;
  if (v && typeof v === 'object') {
    const body = Object.entries(v).map(([k, x]) => `${pad}\t<key>${xml(k)}</key>\n${plistValue(x, ind + 1)}`).join('\n');
    return `${pad}<dict>\n${body}\n${pad}</dict>`;
  }
  return `${pad}<string>${xml(v)}</string>`;
}

function toPlist(obj) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' + plistValue(obj, 0) + '\n</plist>\n';
}

function keepAlive(policy) {
  if (policy === 'always') return true;
  if (policy === 'on-crash') return { SuccessfulExit: false };
  return false;
}

// `launchctl list`:  PID<TAB>Status<TAB>Label
function parseList(out) {
  const map = new Map();
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3 || parts[0] === 'PID') continue;
    const [pid, status, label] = parts;
    map.set(label, { pid: /^\d+$/.test(pid) ? Number(pid) : null, lastExit: /^-?\d+$/.test(status) ? Number(status) : null });
  }
  return map;
}

// `launchctl print-disabled gui/UID`:  "label" => disabled|enabled|true|false
function parseDisabled(out) {
  const set = new Set();
  const re = /"([^"]+)"\s*=>\s*(disabled|enabled|true|false)/g;
  let m;
  while ((m = re.exec(out))) if (m[2] === 'disabled' || m[2] === 'true') set.add(m[1]);
  return set;
}

// `launchctl print gui/UID/label`: only the top-level fields we need.
function parsePrint(out) {
  const get = (re) => { const m = out.match(re); return m ? m[1] : null; };
  const pid = get(/^\s*pid = (\d+)/m);
  const runs = get(/^\s*runs = (\d+)/m);
  const exit = get(/^\s*last exit code = (-?\d+)/m);
  return {
    state: get(/^\s*state = ([\w ]+)$/m),
    pid: pid ? Number(pid) : null,
    runs: runs ? Number(runs) : null,
    lastExit: exit != null ? Number(exit) : null,
  };
}

class LaunchdBackend {
  constructor({ paths, settings, exec = run, uid = process.getuid ? process.getuid() : 501 }) {
    this.name = 'launchd';
    this.paths = paths;
    this.settings = settings;
    this.exec = exec;
    this.uid = uid;
    this.domain = `gui/${uid}`;
  }

  label(id) { return PREFIX + id; }
  target(id) { return `${this.domain}/${this.label(id)}`; }
  plistFor(app) {
    return path.join(app.start_at_login ? this.paths.launchAgents : this.paths.privateAgents, `${this.label(app.id)}.plist`);
  }
  otherPlistFor(app) {
    return path.join(app.start_at_login ? this.paths.privateAgents : this.paths.launchAgents, `${this.label(app.id)}.plist`);
  }
  logFile(id) { return path.join(this.paths.logs, `${id}.log`); }

  buildPlist(app) {
    const log = this.logFile(app.id);
    return toPlist({
      Label: this.label(app.id),
      ProgramArguments: ['/bin/zsh', app.login_shell ? '-lc' : '-c', buildScript(app)],
      EnvironmentVariables: buildEnv(app, this.settings),
      RunAtLoad: true,
      KeepAlive: keepAlive(app.restart),
      ThrottleInterval: 10,
      ExitTimeOut: 10,
      ProcessType: 'Standard',
      StandardOutPath: log,
      StandardErrorPath: log,
    });
  }

  // Write the plist where it belongs. Returns true if its content changed.
  async write(app) {
    fs.mkdirSync(this.paths.logs, { recursive: true });
    const file = this.plistFor(app);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = this.buildPlist(app);
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
    const other = this.otherPlistFor(app);
    let moved = false;
    if (fs.existsSync(other)) { fs.unlinkSync(other); moved = true; }
    if (old === text) return moved;
    fs.writeFileSync(file, text);
    return true;
  }

  async snapshot() {
    const [list, dis] = await Promise.all([this.exec('launchctl', ['list']), this.exec('launchctl', ['print-disabled', this.domain])]);
    if (list.code !== 0) throw new Error(`launchctl list failed: ${list.stderr.trim()}`);
    const jobs = parseList(list.stdout);
    const disabled = parseDisabled(dis.stdout);
    const out = new Map();
    for (const [label, j] of jobs) if (label.startsWith(PREFIX)) out.set(label.slice(PREFIX.length), { loaded: true, ...j });
    for (const label of disabled) {
      if (!label.startsWith(PREFIX)) continue;
      const id = label.slice(PREFIX.length);
      out.set(id, { ...(out.get(id) || { loaded: false, pid: null, lastExit: null }), disabled: true });
    }
    return out;
  }

  async info(id) {
    const r = await this.exec('launchctl', ['print', this.target(id)]);
    if (r.code !== 0) return null;
    return parsePrint(r.stdout);
  }

  async isLoaded(id) {
    const r = await this.exec('launchctl', ['print', this.target(id)]);
    return r.code === 0;
  }

  async bootstrap(app) {
    const file = this.plistFor(app);
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await this.isLoaded(app.id)) return;
      const r = await this.exec('launchctl', ['bootstrap', this.domain, file]);
      if (r.code === 0) return;
      // "5: Input/output error" usually means the old instance is still
      // shutting down; wait and try again.
      await sleep(500);
    }
    if (await this.isLoaded(app.id)) return;
    throw new Error(`launchd would not load ${path.basename(file)}. Check that background items are allowed in System Settings → General → Login Items & Extensions, and check the file with: plutil -lint "${file}"`);
  }

  async bootout(id) {
    await this.exec('launchctl', ['bootout', this.target(id)]);
    for (let i = 0; i < 52; i++) { // up to 13 s: ExitTimeOut is 10 s
      if (!(await this.isLoaded(id))) return;
      await sleep(250);
    }
  }

  async start(app) {
    await this.write(app);
    await this.exec('launchctl', ['enable', this.target(app.id)]);
    if (await this.isLoaded(app.id)) {
      await this.exec('launchctl', ['kickstart', this.target(app.id)]);
      return;
    }
    await this.bootstrap(app);
  }

  // Stop for good: unload and mark disabled so login does not bring it back.
  async stop(app) {
    await this.bootout(app.id);
    await this.exec('launchctl', ['disable', this.target(app.id)]);
  }

  // Keep a not-running app from being started by launchd at the next login.
  async disable(app) {
    await this.exec('launchctl', ['disable', this.target(app.id)]);
  }

  // Crash loop: unload but leave enabled, so a reboot gives it a fresh try.
  async pause(app) {
    await this.bootout(app.id);
  }

  async restart(app, { reload = false } = {}) {
    const changed = await this.write(app);
    const loaded = await this.isLoaded(app.id);
    if (reload || changed || !loaded) {
      if (loaded) await this.bootout(app.id);
      await this.exec('launchctl', ['enable', this.target(app.id)]);
      await this.bootstrap(app);
      return;
    }
    await this.exec('launchctl', ['kickstart', '-k', this.target(app.id)]);
  }

  async remove(app) {
    await this.bootout(app.id);
    await this.exec('launchctl', ['enable', this.target(app.id)]);
    for (const f of [this.plistFor(app), this.otherPlistFor(app)]) {
      try { fs.unlinkSync(f); } catch { /* gone */ }
    }
  }

  async shutdown() { /* apps belong to launchd; nothing to do */ }
}

module.exports = { LaunchdBackend, parseList, parseDisabled, parsePrint, toPlist, keepAlive, PREFIX, run };
