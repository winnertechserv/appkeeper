'use strict';
// Live numbers for the Mac health page: memory, CPU, battery, disk, heat, network
// and what is using them. All read-only, none need sudo.
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { readPs } = require('./procs');
const { writeAtomic } = require('./config');
const { parseBatt } = require('./mac');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
});
const round1 = (n) => Math.round(n * 10) / 10;

// ---------- parsers ----------

// Same split as Activity Monitor: used = app + wired + compressed. Cached files are given back on demand.
function parseVmStat(out, total) {
  const page = Number((out.match(/page size of (\d+) bytes/) || [])[1]);
  const get = (name) => Number((out.match(new RegExp(`^"?${name}"?:\\s+(\\d+)`, 'm')) || [])[1]);
  const anon = get('Anonymous pages');
  const wired = get('Pages wired down');
  const compressed = get('Pages occupied by compressor');
  if (![page, anon, wired, compressed].every(Number.isFinite)) return null;
  const purgeable = get('Pages purgeable') || 0;
  const app = Math.max(0, anon - purgeable) * page;
  const used = Math.min(total, app + (wired + compressed) * page);
  const cached = Math.min(total - used, ((get('File-backed pages') || 0) + purgeable) * page);
  return { total, used, app, wired: wired * page, compressed: compressed * page, cached, free: total - used - cached };
}

function parseSwap(out) {
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
  const get = (k) => { const m = out.match(new RegExp(`${k} = ([\\d.]+)([KMG])`)); return m ? Math.round(Number(m[1]) * unit[m[2]]) : null; };
  return { swapUsed: get('used'), swapTotal: get('total') };
}

// Physical ports only (en0, en1…), so VPN and bridge traffic isn't counted twice.
function parseNetstat(out) {
  let down = 0; let up = 0;
  for (const line of out.split('\n')) {
    if (!/^en\d+\*?\s.*<Link#/.test(line)) continue;
    const p = line.trim().split(/\s+/);
    down += Number(p[p.length - 5]) || 0;
    up += Number(p[p.length - 2]) || 0;
  }
  return { down, up };
}

function parseTherm(out) {
  if (!out) return null;
  const limit = Number((out.match(/CPU_Speed_Limit\s*=\s*(\d+)/) || [])[1]);
  const level = Number((out.match(/thermal warning level[^\d\n]*(\d+)/i) || [])[1]);
  const speedLimit = Number.isFinite(limit) ? limit : null;
  return { hot: (speedLimit != null && speedLimit < 100) || level > 0, speedLimit };
}

function parseBattery(profilerJson, pmset) {
  let list;
  try { list = JSON.parse(profilerJson).SPPowerDataType; } catch { return null; }
  const b = list.find((x) => x.sppower_battery_health_info);
  if (!b) return null;
  const h = b.sppower_battery_health_info;
  const ch = list.find((x) => x._name === 'sppower_ac_charger_information') || {};
  const { ac, percent } = parseBatt(pmset);
  const left = pmset.match(/(\d+):(\d\d) remaining/);
  const mins = left ? Number(left[1]) * 60 + Number(left[2]) : 0;
  return {
    percent, ac,
    state: /not charging/.test(pmset) ? 'Not charging' : /discharging/.test(pmset) ? 'On battery' : /finishing charge/.test(pmset) ? 'Finishing charge' : /;\s*charging/.test(pmset) ? 'Charging' : 'Charged',
    minutesLeft: mins || null,
    condition: h.sppower_battery_health || null,
    maxCapacity: parseInt(h.sppower_battery_health_maximum_capacity, 10) || null,
    cycles: h.sppower_battery_cycle_count == null ? null : Number(h.sppower_battery_cycle_count),
    chargerWatts: Number(ch.sppower_ac_charger_watts) || null,
  };
}

function parseDisk(out) {
  const p = (out.trim().split('\n').pop() || '').split(/\s+/);
  const total = Number(p[1]) * 1024; const free = Number(p[3]) * 1024;
  return Number.isFinite(total) && Number.isFinite(free) ? { total, free, used: total - free } : null;
}

// Helpers count toward the app they belong to, e.g. "Claude Helper (Renderer)" -> Claude.
function topApps(procs, cores) {
  const by = new Map();
  for (const p of procs.values()) {
    const name = (p.comm.match(/\/([^/]+)\.app\//) || [])[1] || p.comm.split('/').pop() || p.comm;
    const g = by.get(name) || { name, cpu: 0, mem: 0, count: 0 };
    g.cpu += p.cpu; g.mem += p.rssKb * 1024; g.count++;
    by.set(name, g);
  }
  const all = [...by.values()].map((g) => ({ ...g, cpu: round1(g.cpu / cores) }));
  const pick = (k) => all.slice().sort((a, b) => b[k] - a[k]).slice(0, 7);
  return { mem: pick('mem'), cpu: pick('cpu') };
}

function cpuDelta(prev, next) {
  let busyAll = 0; let totalAll = 0;
  const cores = next.map((c, i) => {
    const p = prev[i] || c;
    let total = 0;
    for (const k of Object.keys(c.times)) total += c.times[k] - p.times[k];
    const busy = total - (c.times.idle - p.times.idle);
    busyAll += busy; totalAll += total;
    return total > 0 ? Math.round((busy / total) * 100) : 0;
  });
  return { pct: totalAll > 0 ? round1((busyAll / totalAll) * 100) : 0, cores };
}

// What is wrong right now, in plain words.
function findIssues({ now, slow, recentCpu }) {
  const out = [];
  const add = (level, title, detail) => out.push({ level, title, detail });
  if (now.mem.pressure >= 4) add('bad', 'Memory is critically low', 'Quit something from the list below, or restart the Mac.');
  else if (now.mem.pressure === 2) add('warn', 'Memory is getting tight', 'The Mac is compressing and swapping memory. Quit apps you don’t need.');
  if (recentCpu != null && recentCpu > 85) add('warn', `CPU has been ${Math.round(recentCpu)}% busy for 10 minutes`, 'See what is using it below.');
  if (slow.heat && slow.heat.hot) add('warn', 'The Mac is running hot', slow.heat.speedLimit ? `macOS has limited the CPU to ${slow.heat.speedLimit}% speed.` : 'macOS has raised a heat warning.');
  const b = slow.battery;
  if (b) {
    if (b.condition && !/^(good|normal)$/i.test(b.condition)) add('warn', `Battery condition: ${b.condition}`, 'Apple suggests having the battery checked.');
    else if (b.maxCapacity && b.maxCapacity < 80) add('warn', `Battery holds ${b.maxCapacity}% of what it did when new`, 'Below 80% Apple considers a battery worn.');
    if (b.ac === false) add('warn', `Running on battery (${b.percent}%)`, 'Plug in the charger to keep your apps up.');
  }
  const d = slow.disk;
  if (d && (d.free < 10e9 || d.free / d.total < 0.05)) add('warn', `Only ${Math.round(d.free / 1e9)} GB free on disk`, 'macOS needs free space for swap and updates.');
  if (slow.smart && !/^(verified|not supported)$/i.test(slow.smart)) add('bad', `Disk health check says: ${slow.smart}`, 'Back up now, the disk may be failing.');
  return out;
}

// ---------- collector ----------

class SystemStats {
  constructor({ file } = {}) {
    this.file = file;
    this.now = null;
    this.prevCpu = os.cpus();
    this.prevNet = null;
    this.history = []; // one [minute, cpu %, memory %] per minute, last 24 hours
    this.bucket = null;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved)) this.history = saved.filter((p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite) && p[0] > Date.now() - DAY);
    } catch { /* first run */ }
  }

  // Shared by the background timer and the page, so close calls reuse one reading.
  sample() {
    if (this.now && Date.now() - this.now.at < 1500) return Promise.resolve(this.now);
    if (!this.pending) this.pending = this._sample().finally(() => { this.pending = null; });
    return this.pending;
  }

  async _sample() {
    const total = os.totalmem();
    let mem = null;
    if (process.platform === 'darwin') {
      const [vm, swap, pressure] = await Promise.all([run('vm_stat', []), run('sysctl', ['-n', 'vm.swapusage']), run('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])]);
      mem = parseVmStat(vm, total);
      if (mem) Object.assign(mem, parseSwap(swap), { pressure: Number(pressure) || null });
    }
    if (!mem) mem = { total, used: total - os.freemem(), free: os.freemem(), pressure: null };
    const cpus = os.cpus();
    const cpu = { ...cpuDelta(this.prevCpu, cpus), load: os.loadavg().map((n) => Math.round(n * 100) / 100) };
    this.prevCpu = cpus;
    this.now = { at: Date.now(), cpu, mem };
    this.remember(this.now.at, cpu.pct, (mem.used / mem.total) * 100);
    return this.now;
  }

  remember(at, cpu, mem) {
    const t = Math.floor(at / MIN) * MIN;
    const b = this.bucket;
    if (b && b.t === t) { b.n++; b.cpu += cpu; b.mem += mem; } else {
      if (b) this.history.push(this.closeBucket());
      this.bucket = { t, n: 1, cpu, mem };
      while (this.history.length && this.history[0][0] < at - DAY) this.history.shift();
    }
  }
  closeBucket() { const b = this.bucket; return [b.t, round1(b.cpu / b.n), round1(b.mem / b.n)]; }
  points() { return this.bucket ? [...this.history, this.closeBucket()] : this.history.slice(); }

  save() {
    if (!this.file) return;
    // Join readings from the same minute, which happens when the hub restarts.
    const byMinute = new Map(this.points().map((p) => [p[0], p]));
    try { writeAtomic(this.file, JSON.stringify([...byMinute.values()])); } catch { /* disk full: keep in memory */ }
  }

  async network() {
    const at = Date.now();
    if (this.net && at - this.net.at < 1500) return this.net;
    const out = await run('netstat', ['-ibn']);
    if (!out) return null;
    const cur = { at, ...parseNetstat(out) };
    const prev = this.prevNet;
    this.prevNet = cur;
    const sec = prev ? (at - prev.at) / 1000 : 0;
    if (sec < 0.5 || sec > 60) return null; // too short or too stale to call "right now"
    this.net = { at, down: Math.max(0, (cur.down - prev.down) / sec), up: Math.max(0, (cur.up - prev.up) / sec) };
    return this.net;
  }

  async about() {
    if (this._about) return this._about;
    const mac = process.platform === 'darwin';
    const [ver, levels] = mac ? await Promise.all([
      run('sw_vers', ['-productVersion']),
      run('sysctl', ['-n', 'hw.perflevel0.name', 'hw.perflevel0.physicalcpu', 'hw.perflevel1.name', 'hw.perflevel1.physicalcpu']),
    ]) : ['', ''];
    const l = levels.trim().split('\n');
    const cpus = os.cpus();
    this._about = {
      chip: cpus[0] ? cpus[0].model.trim() : 'Unknown chip',
      cores: cpus.length,
      coreKinds: l.length === 4 ? `${l[1]} ${l[0].toLowerCase()}, ${l[3]} ${l[2].toLowerCase()}` : '',
      os: ver.trim() ? `macOS ${ver.trim()}` : `${os.type()} ${os.release()}`,
    };
    return this._about;
  }

  // Things that change slowly are read at most every 20 seconds.
  async slowStats() {
    if (this._slow && Date.now() - this._slow.at < 20000) return this._slow;
    const mac = process.platform === 'darwin';
    const [df, power, batt, therm, du] = await Promise.all([
      run('df', ['-k', os.homedir()]),
      mac ? run('system_profiler', ['SPPowerDataType', '-json']) : '',
      mac ? run('pmset', ['-g', 'batt']) : '',
      mac ? run('pmset', ['-g', 'therm']) : '',
      mac ? run('diskutil', ['info', '/']) : '',
    ]);
    this._slow = {
      at: Date.now(),
      disk: parseDisk(df),
      battery: parseBattery(power, batt),
      heat: parseTherm(therm),
      smart: (du.match(/SMART Status:\s*(.+)/) || [])[1] || null,
    };
    return this._slow;
  }

  async read() {
    const [now, net, about, slow, procs] = await Promise.all([this.sample(), this.network(), this.about(), this.slowStats(), readPs()]);
    const points = this.points();
    const recent = points.filter((p) => p[0] > Date.now() - 11 * MIN);
    const recentCpu = recent.length >= 10 ? recent.reduce((n, p) => n + p[1], 0) / recent.length : null;
    return {
      ...now, net: net && { down: net.down, up: net.up }, about,
      disk: slow.disk, battery: slow.battery, heat: slow.heat, smart: slow.smart,
      top: topApps(procs, about.cores), history: points,
      issues: findIssues({ now, slow, recentCpu }),
    };
  }

  summary() {
    const n = this.now;
    return n && { cpu: n.cpu.pct, memUsed: n.mem.used, memTotal: n.mem.total, pressure: n.mem.pressure };
  }
}

module.exports = { SystemStats, parseVmStat, parseSwap, parseNetstat, parseTherm, parseBattery, parseDisk, topApps, cpuDelta, findIssues };
