'use strict';
// CPU, memory and uptime for each app's whole process tree, from one `ps` call.
const { execFile } = require('child_process');

// ps etime: [[dd-]hh:]mm:ss
function parseEtime(s) {
  const m = String(s).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3]) * 60) + Number(m[4]);
}

function parsePs(out) {
  const procs = new Map();
  for (const line of out.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length < 5 || !/^\d+$/.test(p[0])) continue;
    procs.set(Number(p[0]), { pid: Number(p[0]), ppid: Number(p[1]), cpu: parseFloat(p[2]) || 0, rssKb: Number(p[3]) || 0, etime: parseEtime(p[4]), comm: p.slice(5).join(' ') });
  }
  return procs;
}

function readPs() {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pcpu=,rss=,etime=,comm='], { maxBuffer: 16 * 1024 * 1024, timeout: 10000 }, (err, stdout) => {
      resolve(err ? new Map() : parsePs(String(stdout)));
    });
  });
}

function treeStats(procs, rootPid) {
  const root = procs.get(rootPid);
  if (!root) return null;
  const kids = new Map();
  for (const p of procs.values()) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  let cpu = 0, rssKb = 0;
  const pids = [];
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = procs.get(pid);
    if (!p) continue;
    pids.push(pid);
    cpu += p.cpu;
    rssKb += p.rssKb;
    for (const k of kids.get(pid) || []) stack.push(k);
  }
  return { cpu: Math.round(cpu * 10) / 10, memMb: Math.round(rssKb / 1024), uptime: root.etime, pids };
}

// Who is listening on a TCP port? Uses lsof (present on macOS).
function portOwner(port) {
  return new Promise((resolve) => {
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { timeout: 5000 }, (err, stdout) => {
      if (err && !stdout) return resolve(null);
      let pid = null, cmd = '';
      for (const line of String(stdout).split('\n')) {
        if (line[0] === 'p' && pid == null) pid = Number(line.slice(1));
        else if (line[0] === 'c' && !cmd) cmd = line.slice(1);
      }
      resolve(pid ? { pid, cmd } : null);
    });
  });
}

module.exports = { parseEtime, parsePs, readPs, treeStats, portOwner };
