'use strict';
// Development backend for Linux and tests. It mimics launchd's behaviour
// (keep-alive, 10 s throttle, process-group stop) with child processes, so
// the dashboard can be built and tested anywhere. Apps stop when the hub
// stops, so this is NOT for 24x7 use.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { buildScript, buildEnv } = require('./common');

class DevBackend {
  constructor({ paths, settings, throttleMs = Number(process.env.APPKEEPER_THROTTLE_MS) || 10000 }) {
    this.name = 'dev';
    this.paths = paths;
    this.settings = settings;
    this.throttleMs = throttleMs;
    this.jobs = new Map(); // id -> { app, loaded, disabled, child, pid, runs, lastExit, timer, script }
  }

  logFile(id) { return path.join(this.paths.logs, `${id}.log`); }

  job(app) {
    let j = this.jobs.get(app.id);
    if (!j) { j = { app, loaded: false, disabled: false, child: null, pid: null, runs: 0, lastExit: null, timer: null, script: null }; this.jobs.set(app.id, j); }
    return j;
  }

  async write(app) {
    fs.mkdirSync(this.paths.logs, { recursive: true });
    const j = this.job(app);
    const script = JSON.stringify([buildScript(app), buildEnv(app, this.settings), app.restart]);
    const changed = j.script !== null && j.script !== script;
    j.app = app;
    j.pendingScript = script;
    if (j.script === null) j.script = script;
    return changed;
  }

  spawnJob(j) {
    clearTimeout(j.timer);
    j.timer = null;
    if (!j.loaded || j.child) return;
    j.script = j.pendingScript || j.script;
    const fd = fs.openSync(this.logFile(j.app.id), 'a');
    const child = spawn('/bin/sh', ['-c', buildScript(j.app)], {
      env: { HOME: process.env.HOME, USER: process.env.USER, ...buildEnv(j.app, this.settings) },
      stdio: ['ignore', fd, fd],
      detached: true,
    });
    fs.closeSync(fd);
    j.child = child;
    j.pid = child.pid;
    j.runs++;
    child.on('exit', (code, signal) => {
      if (j.child !== child) return;
      j.child = null;
      j.pid = null;
      j.lastExit = code != null ? code : -(require('os').constants.signals[signal] || 1);
      const p = j.app.restart;
      if (j.loaded && (p === 'always' || (p === 'on-crash' && j.lastExit !== 0))) {
        j.timer = setTimeout(() => this.spawnJob(j), this.throttleMs);
      }
    });
    child.on('error', () => { /* exit handler covers it */ });
  }

  killJob(j) {
    return new Promise((resolve) => {
      clearTimeout(j.timer);
      j.timer = null;
      const child = j.child;
      if (!child) return resolve();
      const done = () => { clearTimeout(t); resolve(); };
      child.once('exit', done);
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
      const t = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000);
    });
  }

  async snapshot() {
    const out = new Map();
    for (const [id, j] of this.jobs) {
      if (j.loaded || j.disabled) out.set(id, { loaded: j.loaded, pid: j.pid, lastExit: j.lastExit, disabled: j.disabled });
    }
    return out;
  }

  async info(id) {
    const j = this.jobs.get(id);
    return j && j.loaded ? { pid: j.pid, runs: j.runs, lastExit: j.lastExit, state: j.pid ? 'running' : 'not running' } : null;
  }

  async start(app) {
    await this.write(app);
    const j = this.job(app);
    j.disabled = false;
    if (!j.loaded) { j.loaded = true; j.runs = 0; }
    if (!j.child) this.spawnJob(j);
  }

  async stop(app) {
    const j = this.job(app);
    j.loaded = false;
    j.disabled = true;
    await this.killJob(j);
  }

  async disable(app) {
    this.job(app).disabled = true;
  }

  async pause(app) {
    const j = this.job(app);
    j.loaded = false;
    await this.killJob(j);
  }

  async restart(app) {
    await this.write(app);
    const j = this.job(app);
    j.disabled = false;
    j.loaded = true;
    await this.killJob(j);
    this.spawnJob(j);
  }

  async remove(app) {
    const j = this.jobs.get(app.id);
    if (!j) return;
    j.loaded = false;
    await this.killJob(j);
    this.jobs.delete(app.id);
  }

  async shutdown() {
    await Promise.all([...this.jobs.values()].map((j) => { j.loaded = false; return this.killJob(j); }));
  }
}

module.exports = { DevBackend };
