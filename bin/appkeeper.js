#!/usr/bin/env node
'use strict';
// AppKeeper command line: install / uninstall the hub, and quick controls.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawnSync } = require('child_process');
const { resolvePaths, isMac } = require('../src/paths');
const { loadSettings, loadApps, writeAtomic } = require('../src/config');
const { toPlist, PREFIX } = require('../src/backends/launchd');

const ROOT = path.resolve(__dirname, '..');
const HUB_LABEL = `${PREFIX}hub`;
const paths = resolvePaths();
const uid = process.getuid ? process.getuid() : 501;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const c = process.stdout.isTTY ? { b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m` } : { b: (s) => s, g: (s) => s, y: (s) => s, r: (s) => s, d: (s) => s };

function launchctl(args, quiet = true) {
  const r = spawnSync('launchctl', args, { encoding: 'utf8' });
  if (!quiet && r.status !== 0) console.error(r.stderr.trim());
  return r.status;
}

function findOnPath(bin, pathStr) {
  for (const dir of pathStr.split(':')) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

function request(method, urlPath, settings, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: settings.port, path: urlPath, method, headers: { host: `localhost:${settings.port}`, 'x-appkeeper-token': settings.token, ...(data ? { 'content-type': 'application/json' } : {}) }, timeout: 30000 }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(out); } catch { /* text */ }
        if (res.statusCode >= 400) reject(new Error((json && json.error) || out || res.statusCode));
        else resolve(json);
      });
    });
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? new Error(`AppKeeper is not running on port ${settings.port}. Start it with: appkeeper install`) : e));
    req.on('timeout', () => req.destroy(new Error('timed out')));
    if (data) req.write(data);
    req.end();
  });
}

async function waitForHub(settings, ms = 20000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { await request('GET', '/api/ping', settings); return true; } catch { await sleep(500); }
  }
  return false;
}

function hubPlistPath() { return path.join(paths.launchAgents, `${HUB_LABEL}.plist`); }

async function install() {
  if (!isMac) {
    console.log('The installer sets up a macOS LaunchAgent. On other systems, try AppKeeper with:');
    console.log('  npm run dev    (dev backend: apps stop when the hub stops)');
    process.exit(1);
  }
  const top = path.relative(require('os').homedir(), ROOT).split(path.sep)[0];
  if (['Desktop', 'Documents', 'Downloads'].includes(top)) {
    console.error(c.r(`AppKeeper is in ~/${top}, which macOS blocks for background apps.`));
    console.error(`Move it first, for example:\n  mkdir -p ~/code && mv "${ROOT}" ~/code/ && cd ~/code/appkeeper && ./install.sh`);
    process.exit(1);
  }
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 18) { console.error(c.r(`Node 18 or newer is needed (you have ${process.version}).`)); process.exit(1); }

  fs.mkdirSync(paths.home, { recursive: true });
  fs.mkdirSync(paths.logs, { recursive: true });
  fs.mkdirSync(paths.launchAgents, { recursive: true });

  // Remember the PATH of this terminal, so apps find npm, node, python, etc.
  const settings = loadSettings(paths);
  settings.path = process.env.PATH;
  if (process.env.LANG) settings.lang = process.env.LANG;
  writeAtomic(paths.settings, JSON.stringify(settings, null, 2) + '\n', 0o600);

  let createdConfig = false;
  if (!fs.existsSync(paths.config)) {
    const tpl = fs.readFileSync(path.join(ROOT, 'apps.example.yaml'), 'utf8').replace(/\{\{APPKEEPER_DIR\}\}/g, ROOT);
    writeAtomic(paths.config, tpl);
    createdConfig = true;
  }

  const node = findOnPath('node', process.env.PATH) || process.execPath;
  const plist = toPlist({
    Label: HUB_LABEL,
    ProgramArguments: [node, path.join(ROOT, 'src', 'server.js')],
    EnvironmentVariables: { PATH: settings.path, LANG: settings.lang, APPKEEPER_HOME: paths.home },
    WorkingDirectory: ROOT,
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 5,
    ProcessType: 'Interactive',
    StandardOutPath: path.join(paths.logs, 'hub.log'),
    StandardErrorPath: path.join(paths.logs, 'hub.log'),
  });
  fs.writeFileSync(hubPlistPath(), plist);

  const target = `gui/${uid}/${HUB_LABEL}`;
  launchctl(['bootout', target]);
  await sleep(800);
  launchctl(['enable', target]);
  let ok = false;
  for (let i = 0; i < 10 && !ok; i++) {
    ok = launchctl(['bootstrap', `gui/${uid}`, hubPlistPath()]) === 0 || launchctl(['print', target]) === 0;
    if (!ok) await sleep(600);
  }
  if (!ok) { console.error(c.r('launchd refused to load the hub.'), `Check: plutil -lint "${hubPlistPath()}"`); process.exit(1); }

  process.stdout.write('Starting AppKeeper… ');
  if (!(await waitForHub(settings))) {
    console.log(c.r('it did not answer.'));
    console.log(`See the log: ${path.join(paths.logs, 'hub.log')}`);
    process.exit(1);
  }
  console.log(c.g('running.'));
  const url = `http://localhost:${settings.port}`;
  console.log(`
${c.b('AppKeeper is installed')} and will start every time you log in.

  Dashboard   ${c.b(url)}
  Your apps   ${paths.config}${createdConfig ? c.d('  (created with one demo app)') : ''}
  Logs        ${paths.logs}
  Node        ${node}

${c.b('For 24x7 on this Mac')} (once):
  sudo pmset -c sleep 0          ${c.d('# never sleep on the charger')}
  System Settings → Users & Groups → Automatically log in as: you
  System Settings → General → Software Update → Automatic updates → turn off "Install macOS updates"

macOS may show "Background Items Added". Keep AppKeeper allowed in
System Settings → General → Login Items & Extensions.

Tip: Safari → File → Add to Dock turns the dashboard into a Dock app.
`);
  spawnSync('open', [url]);
}

async function uninstall(withApps) {
  if (!isMac) { console.log('Nothing to uninstall on this system.'); return; }
  launchctl(['bootout', `gui/${uid}/${HUB_LABEL}`]);
  try { fs.unlinkSync(hubPlistPath()); } catch { /* gone */ }
  console.log('Removed the AppKeeper hub. ');
  if (withApps) {
    const { apps } = loadApps(paths.config);
    for (const a of apps) {
      launchctl(['bootout', `gui/${uid}/${PREFIX}${a.id}`]);
      launchctl(['enable', `gui/${uid}/${PREFIX}${a.id}`]);
      for (const dir of [paths.launchAgents, paths.privateAgents]) { try { fs.unlinkSync(path.join(dir, `${PREFIX}${a.id}.plist`)); } catch { /* gone */ } }
      console.log(`Stopped and removed ${a.id}`);
    }
  } else {
    console.log('Your apps are still running under launchd. To stop and remove them too: appkeeper uninstall --apps');
  }
  console.log(`Your config and logs are kept in ${paths.home} and ${paths.logs}.`);
}

function pad(s, n) { s = String(s); return s.length >= n ? s.slice(0, n - 1) + ' ' : s + ' '.repeat(n - s.length); }

async function status() {
  const settings = loadSettings(paths);
  const s = await request('GET', '/api/state', settings);
  const col = { running: c.g, starting: c.y, unhealthy: c.y, waiting: c.y, crash: c.r, stopped: c.d, exited: c.d, restarting: c.y, stopping: c.y };
  console.log(c.b(pad('ID', 22) + pad('STATE', 14) + pad('UPTIME', 10) + pad('CPU', 7) + pad('MEM', 9) + 'LINK'));
  for (const a of s.apps) {
    const up = a.uptime == null ? '-' : a.uptime < 3600 ? `${Math.floor(a.uptime / 60)}m` : a.uptime < 86400 ? `${Math.floor(a.uptime / 3600)}h` : `${Math.floor(a.uptime / 86400)}d`;
    console.log(pad(a.id, 22) + (col[a.state] || ((x) => x))(pad(a.state, 14)) + pad(a.pid ? up : '-', 10) + pad(a.pid ? a.cpu + '%' : '-', 7) + pad(a.pid ? a.memMb + 'MB' : '-', 9) + (a.link || ''));
    if (a.msg) console.log(c.d(`  ${a.msg}`));
  }
  if (s.configError) console.log(c.r(`\napps.yaml: ${s.configError}`));
}

async function act(kind, id) {
  if (!id) { console.error(`Usage: appkeeper ${kind} <app-id>`); process.exit(1); }
  const settings = loadSettings(paths);
  await request('POST', `/api/apps/${encodeURIComponent(id)}/${kind}`, settings, {});
  console.log(`${kind}: ${id} ✓`);
}

function logs(id, followIt) {
  if (!id) { console.error('Usage: appkeeper logs <app-id|hub> [-f]'); process.exit(1); }
  const file = path.join(paths.logs, `${id}.log`);
  if (!fs.existsSync(file)) { console.error(`No log yet at ${file}`); process.exit(1); }
  spawnSync('tail', followIt ? ['-n', '200', '-f', file] : ['-n', '200', file], { stdio: 'inherit' });
}

async function doctor() {
  const { MacHealth } = require('../src/mac');
  const r = await new MacHealth({ paths }).check(true);
  const mark = { ok: c.g('✓'), warn: c.y('!'), info: c.d('i'), bad: c.r('×') };
  for (const it of r.items) {
    console.log(`${mark[it.level] || '-'} ${it.title}`);
    if (it.detail) console.log(c.d(`    ${it.detail}`));
    if (it.fix) console.log(`    ${it.fix}`);
  }
  const settings = loadSettings(paths);
  const up = await waitForHub(settings, 1500);
  console.log(`${up ? mark.ok : mark.warn} AppKeeper hub ${up ? `is running on http://localhost:${settings.port}` : 'is not answering'}`);
}

const HELP = `AppKeeper: keep your Mac's 24x7 apps running.

  appkeeper install            Install and start the dashboard (runs at every login)
  appkeeper uninstall [--apps] Remove the dashboard (--apps also stops and removes your apps)
  appkeeper open               Open the dashboard
  appkeeper status             List apps and their state
  appkeeper start <id>         Start an app        (also: stop, restart)
  appkeeper logs <id> [-f]     Show an app's log   (use "hub" for AppKeeper's own log)
  appkeeper doctor             Check this Mac's 24x7 settings
  appkeeper run                Run the hub in this terminal (for development)
`;

(async () => {
  const [cmd, arg, flag] = process.argv.slice(2);
  try {
    switch (cmd) {
      case 'install': await install(); break;
      case 'uninstall': await uninstall(arg === '--apps' || flag === '--apps'); break;
      case 'open': { const s = loadSettings(paths); execFileSync(isMac ? 'open' : 'xdg-open', [`http://localhost:${s.port}`]); break; }
      case 'status': await status(); break;
      case 'start': case 'stop': case 'restart': await act(cmd, arg); break;
      case 'logs': logs(arg, flag === '-f' || arg === '-f'); break;
      case 'doctor': await doctor(); break;
      case 'run': require('../src/server').main(); break;
      case undefined: case 'help': case '-h': case '--help': console.log(HELP); break;
      default: console.error(`Unknown command "${cmd}"\n`); console.log(HELP); process.exit(1);
    }
  } catch (e) {
    console.error(c.r(e.message));
    process.exit(1);
  }
})();

