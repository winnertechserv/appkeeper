'use strict';
// "Can this Mac stay up 24x7?" checks. All read-only, none need sudo.
const os = require('os');
const { execFile } = require('child_process');
const { dirSize } = require('./logs');

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 8000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') }));
});

function parseBatt(out) {
  const src = (out.match(/drawing from '([^']+)'/) || [])[1] || null;
  const pct = (out.match(/(\d+)%/) || [])[1];
  return { ac: src ? /AC/i.test(src) : null, source: src, percent: pct ? Number(pct) : null };
}

// `pmset -g custom` has one block per power source.
function parsePmsetCustom(out) {
  const res = {};
  let section = null;
  for (const line of out.split('\n')) {
    const h = line.match(/^(AC Power|Battery Power|UPS Power):/);
    if (h) { section = h[1]; res[section] = {}; continue; }
    const m = line.match(/^\s+(\w+)\s+(-?\d+)/);
    if (section && m) res[section][m[1]] = Number(m[2]);
  }
  return res;
}

// Decimal GB, the way Finder and Disk Utility count.
function parseDf(out) {
  const line = out.trim().split('\n').pop() || '';
  const p = line.split(/\s+/);
  const availKb = Number(p[3]);
  return Number.isFinite(availKb) ? Math.round((availKb * 1024) / 1e9) : null;
}

class MacHealth {
  constructor({ paths, isAwakeHeld = () => false }) {
    this.paths = paths;
    this.isAwakeHeld = isAwakeHeld;
    this.cache = null;
    this.cacheAt = 0;
  }

  async computerName() {
    if (this._name) return this._name;
    if (process.platform === 'darwin') {
      const r = await run('scutil', ['--get', 'ComputerName']);
      if (r.ok && r.out.trim()) return (this._name = r.out.trim());
    }
    return (this._name = os.hostname());
  }

  async check(force = false) {
    if (!force && this.cache && Date.now() - this.cacheAt < 30000) return this.cache;
    const mac = process.platform === 'darwin';
    const df = await run('df', ['-k', os.homedir()]);
    const freeGb = df.ok ? parseDf(df.out) : null;
    const logsMb = Math.round(dirSize(this.paths.logs) / 1024 / 1024);
    const items = [];
    let power = { ac: null, percent: null };
    let acSleep = null;
    if (mac) {
      const [batt, custom, auto, fv, upd] = await Promise.all([
        run('pmset', ['-g', 'batt']),
        run('pmset', ['-g', 'custom']),
        run('defaults', ['read', '/Library/Preferences/com.apple.loginwindow', 'autoLoginUser']),
        run('fdesetup', ['status']),
        run('defaults', ['read', '/Library/Preferences/com.apple.SoftwareUpdate', 'AutomaticallyInstallMacOSUpdates']),
      ]);
      power = parseBatt(batt.out);
      const pm = parsePmsetCustom(custom.out);
      acSleep = pm['AC Power'] ? pm['AC Power'].sleep : (pm['Battery Power'] ? null : undefined);
      const held = this.isAwakeHeld();
      const hasBattery = !!pm['Battery Power'];

      items.push(power.ac === false
        ? { key: 'power', level: 'warn', title: `Running on battery (${power.percent}%)`, detail: 'Plug in the charger. On battery the Mac will eventually sleep or shut down.' }
        : { key: 'power', level: 'ok', title: 'On power adapter', detail: hasBattery && power.percent != null ? `Battery ${power.percent}%. Leave Optimised Battery Charging on to limit wear.` : '' });

      if (acSleep === 0) items.push({ key: 'sleep', level: 'ok', title: 'Sleep on power: never', detail: 'pmset shows sleep 0 for AC Power.' });
      else items.push({ key: 'sleep', level: held ? 'ok' : 'warn', title: held ? `Sleep on power is ${acSleep == null ? 'unknown' : acSleep + ' min'}, but AppKeeper is keeping the Mac awake` : `Mac sleeps after ${acSleep} min on power`, detail: 'For belt and braces, turn sleep off on the charger:', fix: 'sudo pmset -c sleep 0' });

      items.push({ key: 'awake', level: held ? 'ok' : 'warn', title: held ? 'AppKeeper is holding a no-sleep lock' : 'No-sleep lock is off', detail: held ? 'caffeinate runs while the hub runs.' : 'Set "preventSleep": true in settings.json, or turn sleep off with pmset.' });

      const user = auto.ok ? auto.out.trim() : '';
      items.push(user
        ? { key: 'autologin', level: 'ok', title: `Automatic login as ${user}`, detail: 'After a restart, apps marked "Start at login" come back by themselves.' }
        : { key: 'autologin', level: 'warn', title: 'Automatic login is off', detail: 'After a power cut or update restart, apps wait until someone logs in. Turn it on in System Settings → Users & Groups → Automatically log in as.' });

      const fvOn = /FileVault is On/i.test(fv.out);
      items.push({ key: 'filevault', level: fvOn ? 'info' : 'ok', title: fvOn ? 'FileVault is on' : 'FileVault is off', detail: fvOn ? 'macOS does not allow automatic login with FileVault on, so apps start only after you log in.' : 'Automatic login is possible.' });

      const u = upd.ok ? upd.out.trim() : '';
      items.push(u === '0'
        ? { key: 'updates', level: 'ok', title: 'macOS updates are not installed automatically', detail: 'No surprise restarts.' }
        : { key: 'updates', level: 'warn', title: u === '1' ? 'macOS installs updates automatically' : 'macOS may install updates automatically', detail: 'An update can restart the Mac at night. Turn off "Install macOS updates" in System Settings → General → Software Update → Automatic updates.' });
    } else {
      items.push({ key: 'platform', level: 'info', title: `Not macOS (${process.platform})`, detail: 'Mac checks are skipped. The dev backend is for trying AppKeeper, not for 24x7 use.' });
    }
    items.push(freeGb == null
      ? { key: 'disk', level: 'info', title: 'Disk space unknown', detail: '' }
      : { key: 'disk', level: freeGb < 10 ? 'warn' : 'ok', title: `${freeGb} GB free on disk`, detail: `App logs use ${logsMb} MB (rotated at 10 MB, 5 kept per app).` });

    this.cache = {
      at: Date.now(),
      platform: process.platform,
      items,
      summary: { ac: power.ac, percent: power.percent, acSleep, awakeHeld: this.isAwakeHeld(), freeGb, logsMb },
    };
    this.cacheAt = Date.now();
    return this.cache;
  }
}

module.exports = { MacHealth, parseBatt, parsePmsetCustom, parseDf };
