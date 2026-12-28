'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { LaunchdBackend, parseList, parseDisabled, parsePrint, keepAlive } = require('../src/backends/launchd');
const { normalizeApp } = require('../src/config');
const { tmpPaths, settings, fakeLaunchctl } = require('./helpers');

const mkApp = (over = {}) => normalizeApp({ id: 'web', name: 'Web', dir: '/tmp', run: 'npm run dev', ...over }, 0).app;

function setup() {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const be = new LaunchdBackend({ paths, settings: settings(), exec: fake.exec, uid: 501 });
  return { paths, fake, be };
}

// Validate a plist with plutil (macOS) or Python's plistlib, when available.
function readPlist(file) {
  try {
    if (process.platform === 'darwin') return JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
    return JSON.parse(execFileSync('python3', ['-I', '-c', 'import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', file], { encoding: 'utf8' }));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

test('parses launchctl output', () => {
  const list = parseList('PID\tStatus\tLabel\n123\t0\tcom.appkeeper.web\n-\t-9\tcom.appkeeper.x\n-\t0\tcom.apple.y\n');
  assert.deepEqual(list.get('com.appkeeper.web'), { pid: 123, lastExit: 0 });
  assert.deepEqual(list.get('com.appkeeper.x'), { pid: null, lastExit: -9 });
  const dis = parseDisabled('disabled services = {\n\t"com.appkeeper.a" => disabled\n\t"com.appkeeper.b" => enabled\n\t"com.appkeeper.c" => true\n}');
  assert.deepEqual([...dis].sort(), ['com.appkeeper.a', 'com.appkeeper.c']);
  const pr = parsePrint('gui/501/com.appkeeper.web = {\n\tstate = running\n\tpid = 4411\n\truns = 3\n\tlast exit code = 1\n\tsubsystem = {\n\t\tpid = 9\n\t}\n}');
  assert.deepEqual(pr, { state: 'running', pid: 4411, runs: 3, lastExit: 1 });
  assert.equal(parsePrint('x = {\n\tstate = not running\n\truns = 0\n\tlast exit code = (never exited)\n}').lastExit, null);
});

test('restart policy maps to KeepAlive', () => {
  assert.equal(keepAlive('always'), true);
  assert.deepEqual(keepAlive('on-crash'), { SuccessfulExit: false });
  assert.equal(keepAlive('never'), false);
});

test('writes a valid plist in the right folder', async () => {
  const { paths, be } = setup();
  const app = mkApp({ env: { A: 'x & <y>' }, env_file: '.env' });
  assert.equal(await be.write(app), true);
  const file = path.join(paths.launchAgents, 'com.appkeeper.web.plist');
  assert.ok(fs.existsSync(file));
  assert.equal(await be.write(app), false, 'unchanged plist is not rewritten');
  const pl = readPlist(file);
  if (pl) {
    assert.equal(pl.Label, 'com.appkeeper.web');
    assert.deepEqual(pl.ProgramArguments.slice(0, 2), ['/bin/zsh', '-c']);
    assert.match(pl.ProgramArguments[2], /exec npm run dev$/);
    assert.equal(pl.EnvironmentVariables.A, 'x & <y>');
    assert.equal(pl.EnvironmentVariables.PYTHONUNBUFFERED, '1');
    assert.equal(pl.RunAtLoad, true);
    assert.equal(pl.KeepAlive, true);
    assert.equal(pl.ThrottleInterval, 10);
    assert.equal(pl.StandardOutPath, path.join(paths.logs, 'web.log'));
  }
  // Turning off "start at login" moves it out of ~/Library/LaunchAgents.
  assert.equal(await be.write({ ...app, start_at_login: false }), true);
  assert.ok(!fs.existsSync(file));
  assert.ok(fs.existsSync(path.join(paths.privateAgents, 'com.appkeeper.web.plist')));
});

test('start enables before bootstrapping, so a stopped app can start again', async () => {
  const { fake, be } = setup();
  const app = mkApp();
  await be.start(app);
  assert.ok(fake.loaded.has('com.appkeeper.web'));
  await be.stop(app);
  assert.ok(!fake.loaded.has('com.appkeeper.web'));
  assert.ok(fake.disabled.has('com.appkeeper.web'), 'stop disables so login does not restart it');
  fake.calls.length = 0;
  await be.start(app);
  assert.ok(fake.loaded.has('com.appkeeper.web'));
  assert.ok(!fake.disabled.has('com.appkeeper.web'));
  assert.ok(fake.calls.indexOf('enable gui/501/com.appkeeper.web') < fake.calls.findIndex((c) => c.startsWith('bootstrap')));
});

test('start on a loaded but exited job kickstarts it', async () => {
  const { fake, be } = setup();
  const app = mkApp({ restart: 'never' });
  await be.start(app);
  fake.die('com.appkeeper.web', 0);
  await be.start(app);
  assert.ok(fake.loaded.get('com.appkeeper.web').pid);
  assert.ok(fake.calls.includes('kickstart gui/501/com.appkeeper.web'));
});

test('restart uses kickstart -k, or reloads when the plist changed', async () => {
  const { fake, be } = setup();
  const app = mkApp();
  await be.start(app);
  const pid = fake.loaded.get('com.appkeeper.web').pid;
  await be.restart(app);
  assert.ok(fake.calls.includes('kickstart -k gui/501/com.appkeeper.web'));
  assert.notEqual(fake.loaded.get('com.appkeeper.web').pid, pid);
  fake.calls.length = 0;
  await be.restart({ ...app, run: 'npm start' });
  assert.ok(fake.calls.includes('bootout gui/501/com.appkeeper.web'));
  assert.ok(fake.calls.some((c) => c.startsWith('bootstrap gui/501 ')));
});

test('pause unloads without disabling (a reboot retries)', async () => {
  const { fake, be } = setup();
  const app = mkApp();
  await be.start(app);
  await be.pause(app);
  assert.ok(!fake.loaded.has('com.appkeeper.web'));
  assert.ok(!fake.disabled.has('com.appkeeper.web'));
});

test('snapshot reports only AppKeeper jobs, including disabled ones', async () => {
  const { be } = setup();
  await be.start(mkApp({ id: 'a' }));
  await be.start(mkApp({ id: 'b' }));
  await be.stop(mkApp({ id: 'b' }));
  const snap = await be.snapshot();
  assert.deepEqual([...snap.keys()].sort(), ['a', 'b']);
  assert.equal(snap.get('a').loaded, true);
  assert.ok(snap.get('a').pid > 0);
  assert.equal(snap.get('b').loaded, false);
  assert.equal(snap.get('b').disabled, true);
  assert.equal((await be.info('a')).runs, 1);
});

test('remove unloads, clears the disabled flag and deletes plists', async () => {
  const { fake, be, paths } = setup();
  const app = mkApp();
  await be.start(app);
  await be.stop(app);
  await be.remove(app);
  assert.ok(!fake.disabled.has('com.appkeeper.web'));
  assert.ok(!fs.existsSync(path.join(paths.launchAgents, 'com.appkeeper.web.plist')));
});
