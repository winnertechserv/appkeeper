'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appkeeper-test-'));
  const p = {
    root,
    home: path.join(root, 'home'),
    config: path.join(root, 'home', 'apps.yaml'),
    settings: path.join(root, 'home', 'settings.json'),
    state: path.join(root, 'home', 'state.json'),
    events: path.join(root, 'home', 'events.jsonl'),
    privateAgents: path.join(root, 'home', 'agents'),
    launchAgents: path.join(root, 'LaunchAgents'),
    logs: path.join(root, 'logs'),
  };
  fs.mkdirSync(p.home, { recursive: true });
  return p;
}

const settings = () => ({ port: 7777, path: process.env.PATH, lang: 'en_US.UTF-8', preventSleep: false, healthIntervalSec: 15, crashLoop: { count: 3, windowMin: 10 }, token: 'test-token' });

// An in-memory launchctl that behaves like the real one for the calls we make.
function fakeLaunchctl() {
  const loaded = new Map(); // label -> { pid, runs, status, file }
  const disabled = new Set();
  const calls = [];
  let nextPid = 1000;
  const label = (t) => t.split('/').pop();
  const exec = async (cmd, args) => {
    calls.push(args.join(' '));
    const [sub, a1, a2] = args;
    switch (sub) {
      case 'list':
        return { code: 0, stdout: 'PID\tStatus\tLabel\n' + [...loaded].map(([l, j]) => `${j.pid || '-'}\t${j.status}\t${l}`).join('\n') + '\n-\t0\tcom.apple.Something\n', stderr: '' };
      case 'print-disabled':
        return { code: 0, stdout: `disabled services = {\n${[...disabled].map((l) => `\t"${l}" => disabled`).join('\n')}\n\t"com.apple.x" => enabled\n}\n`, stderr: '' };
      case 'print': {
        const j = loaded.get(label(a1));
        if (!j) return { code: 113, stdout: '', stderr: `Could not find service "${label(a1)}" in domain` };
        return { code: 0, stdout: `${a1} = {\n\tactive count = 1\n\tpath = ${j.file}\n\tstate = ${j.pid ? 'running' : 'not running'}\n${j.pid ? `\tpid = ${j.pid}\n` : ''}\truns = ${j.runs}\n\tlast exit code = ${j.status}\n\n\tenvironment = {\n\t\tPATH => /usr/bin\n\t}\n}\n`, stderr: '' };
      }
      case 'bootstrap': {
        const l = path.basename(a2, '.plist');
        if (loaded.has(l)) return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
        if (disabled.has(l)) return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
        if (!fs.existsSync(a2)) return { code: 2, stdout: '', stderr: 'No such file' };
        loaded.set(l, { pid: nextPid++, runs: 1, status: 0, file: a2 });
        return { code: 0, stdout: '', stderr: '' };
      }
      case 'bootout':
        return loaded.delete(label(a1)) ? { code: 0, stdout: '', stderr: '' } : { code: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' };
      case 'enable': disabled.delete(label(a1)); return { code: 0, stdout: '', stderr: '' };
      case 'disable': disabled.add(label(a1)); return { code: 0, stdout: '', stderr: '' };
      case 'kickstart': {
        const kill = a1 === '-k';
        const j = loaded.get(label(kill ? a2 : a1));
        if (!j) return { code: 113, stdout: '', stderr: 'Could not find service' };
        if (kill || !j.pid) { j.pid = nextPid++; j.runs++; }
        return { code: 0, stdout: '', stderr: '' };
      }
      default:
        return { code: 1, stdout: '', stderr: `unknown ${sub}` };
    }
  };
  // Simulate the process crashing and launchd relaunching it.
  const crash = (l, code = 1) => { const j = loaded.get(l); j.status = code; j.pid = nextPid++; j.runs++; };
  const die = (l, code = 1) => { const j = loaded.get(l); j.status = code; j.pid = null; };
  return { exec, calls, loaded, disabled, crash, die };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, step = 50) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await sleep(step); }
  return false;
}

module.exports = { tmpPaths, settings, fakeLaunchctl, sleep, waitFor };
