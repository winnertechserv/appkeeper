'use strict';
const { execFile } = require('child_process');

// AppleScript string literal
const as = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

class Notifier {
  constructor({ enabled = process.platform === 'darwin', minGapMs = 10 * 60 * 1000 } = {}) {
    this.enabled = enabled;
    this.minGapMs = minGapMs;
    this.last = new Map();
    this.sent = [];
  }

  send(key, title, text) {
    const now = Date.now();
    if (now - (this.last.get(key) || 0) < this.minGapMs) return false;
    this.last.set(key, now);
    this.sent.push({ t: now, title, text });
    if (this.sent.length > 50) this.sent.shift();
    if (!this.enabled) return true;
    execFile('osascript', ['-e', `display notification ${as(text)} with title "AppKeeper" subtitle ${as(title)}`], { timeout: 10000 }, () => {});
    return true;
  }
}

module.exports = { Notifier };
