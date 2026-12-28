'use strict';
// state.json (what the hub intends for each app) and events.jsonl (history).
const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./config');

class StateStore {
  constructor(file) {
    this.file = file;
    this.data = { apps: {} };
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
    if (!this.data.apps) this.data.apps = {};
    this.timer = null;
  }
  app(id) {
    if (!this.data.apps[id]) this.data.apps[id] = { desired: null, crashLoop: false, autoRestarts: [] };
    const a = this.data.apps[id];
    if (!Array.isArray(a.autoRestarts)) a.autoRestarts = [];
    return a;
  }
  has(id) { return !!this.data.apps[id]; }
  remove(id) { delete this.data.apps[id]; this.save(); }
  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 300);
  }
  flush() {
    clearTimeout(this.timer);
    writeAtomic(this.file, JSON.stringify(this.data, null, 2) + '\n');
  }
}

class EventLog {
  constructor(file, { perApp = 200 } = {}) {
    this.file = file;
    this.perApp = perApp;
    this.byApp = new Map();
    this.listeners = [];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      const stat = fs.statSync(file);
      const start = Math.max(0, stat.size - 512 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      for (const l of lines) { try { this.remember(JSON.parse(l)); } catch { /* partial line */ } }
      if (stat.size > 5 * 1024 * 1024) this.compact();
    } catch { /* new file */ }
  }
  remember(e) {
    if (!e || !e.id) return;
    if (!this.byApp.has(e.id)) this.byApp.set(e.id, []);
    const list = this.byApp.get(e.id);
    list.push(e);
    if (list.length > this.perApp) list.shift();
  }
  add(id, kind, text) {
    const e = { t: Date.now(), id, kind, text };
    this.remember(e);
    try { fs.appendFileSync(this.file, JSON.stringify(e) + '\n'); } catch { /* disk full: keep in memory */ }
    for (const fn of this.listeners) fn(e);
    return e;
  }
  list(id) { return (this.byApp.get(id) || []).slice(); }
  compact() {
    const all = [...this.byApp.values()].flat().sort((a, b) => a.t - b.t);
    writeAtomic(this.file, all.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
}

module.exports = { StateStore, EventLog };
