'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const { Hub } = require('../src/hub');
const { LaunchdBackend } = require('../src/backends/launchd');
const { Notifier } = require('../src/notify');
const { tmpPaths, settings, fakeLaunchctl } = require('./helpers');

const stubMac = { check: async () => ({ items: [], summary: {} }), computerName: async () => 'test-mac', _name: 'test-mac' };

function yamlFor(root, apps) {
  return 'apps:\n' + apps.map((a) => Object.entries({ dir: root, ...a }).map(([k, v], i) => `${i ? '    ' : '  - '}${k}: ${v}`).join('\n')).join('\n') + '\n';
}

function make(paths, fake, apps) {
  if (apps) fs.writeFileSync(paths.config, yamlFor(paths.root, apps));
  const s = settings();
  const backend = new LaunchdBackend({ paths, settings: s, exec: fake.exec, uid: 501 });
  return new Hub({ paths, settings: s, backend, notifier: new Notifier({ enabled: false, minGapMs: 0 }), mac: stubMac, timers: false });
}
const view = (hub, id) => hub.snapshot().apps.find((a) => a.id === id);

test('first run starts "start at login" apps only', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const hub = make(paths, fake, [{ id: 'web', run: 'npm start' }, { id: 'manual', run: 'x', start_at_login: false }]);
  await hub.init();
  assert.equal(view(hub, 'web').state, 'running');
  assert.ok(view(hub, 'web').pid > 0);
  assert.equal(view(hub, 'manual').state, 'stopped');
  assert.equal(view(hub, 'manual').msg, 'Not started yet.');
  await hub.shutdown();
});

test('stop, start and restart from the dashboard', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const hub = make(paths, fake, [{ id: 'web', run: 'npm start' }]);
  await hub.init();
  await hub.action('web', 'stop');
  await hub.tick();
  assert.equal(view(hub, 'web').state, 'stopped');
  assert.match(view(hub, 'web').msg, /Stopped by you/);
  await hub.action('web', 'start');
  await hub.tick();
  assert.equal(view(hub, 'web').state, 'running');
  const pid = view(hub, 'web').pid;
  await hub.action('web', 'restart');
  await hub.tick();
  assert.notEqual(view(hub, 'web').pid, pid);
  assert.equal(view(hub, 'web').restarts24h, 0, 'restarts you ask for are not counted as crashes');
  await assert.rejects(hub.action('nope', 'start'), /No app/);
  await hub.shutdown();
});

test('counts crashes and pauses a crash loop', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const hub = make(paths, fake, [{ id: 'bad', run: 'python3 crash.py' }]);
  await hub.init();
  fake.crash('com.appkeeper.bad', 1);
  await hub.tick();
  assert.equal(view(hub, 'bad').restarts24h, 1);
  assert.equal(view(hub, 'bad').state, 'running');
  fake.die('com.appkeeper.bad', 1);
  await hub.tick();
  assert.equal(view(hub, 'bad').state, 'waiting');
  // launchd relaunches it twice more without us seeing the pid (fast crashes)
  fake.crash('com.appkeeper.bad', 1); fake.crash('com.appkeeper.bad', 1);
  fake.die('com.appkeeper.bad', 1);
  await hub.tick();
  const v = view(hub, 'bad');
  assert.equal(v.state, 'crash');
  assert.match(v.msg, /Exited with code 1, 3 times in 10 min/);
  assert.ok(!fake.loaded.has('com.appkeeper.bad'), 'paused = unloaded');
  assert.ok(!fake.disabled.has('com.appkeeper.bad'), 'not disabled, so a reboot retries');
  // Try again clears the loop and starts it
  await hub.action('bad', 'start');
  await hub.tick();
  assert.equal(view(hub, 'bad').state, 'running');
  const texts = hub.events.list('bad').map((e) => e.text);
  assert.ok(texts.some((t) => /Crash loop/.test(t)));
  await hub.shutdown();
});

test('restarts an app that stops answering its health check', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
  const hub = make(paths, fake, [{ id: 'api', run: 'node api.js', health: `http://127.0.0.1:${port}/health`, health_grace: 0 }]);
  await hub.init();
  const pid = view(hub, 'api').pid;
  await hub.healthTick();
  assert.equal(view(hub, 'api').state, 'unhealthy');
  assert.match(view(hub, 'api').msg, /failed 1 of 3/);
  await hub.healthTick();
  await hub.healthTick();
  await hub.tick();
  assert.notEqual(view(hub, 'api').pid, pid, 'restarted');
  assert.equal(view(hub, 'api').restarts24h, 1);
  assert.ok(fake.calls.includes('kickstart -k gui/501/com.appkeeper.api'));
  await hub.shutdown();
});

test('after a reboot: login apps come back, others and stopped ones stay off', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const apps = [{ id: 'web', run: 'a' }, { id: 'manual', run: 'b', start_at_login: false }, { id: 'off', run: 'c' }];
  const hub = make(paths, fake, apps);
  await hub.init();
  await hub.action('manual', 'start');
  await hub.action('off', 'stop');
  await hub.shutdown();

  // Reboot: launchd forgets loaded jobs but keeps the disabled list. It
  // reloads plists from ~/Library/LaunchAgents unless disabled.
  const fake2 = fakeLaunchctl();
  for (const l of fake.disabled) fake2.disabled.add(l);
  const hub2 = make(paths, fake2);
  await hub2.init();
  assert.equal(view(hub2, 'web').state, 'running');
  assert.equal(view(hub2, 'manual').state, 'stopped');
  assert.match(view(hub2, 'manual').msg, /Start at login is off/);
  assert.equal(view(hub2, 'off').state, 'stopped');
  assert.match(view(hub2, 'off').msg, /Stopped by you/);
  await hub2.shutdown();
});

test('picks up edits to apps.yaml and flags settings that need a restart', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const hub = make(paths, fake, [{ id: 'web', run: 'npm start' }, { id: 'old', run: 'x' }]);
  await hub.init();
  fs.writeFileSync(paths.config, yamlFor(paths.root, [{ id: 'web', run: 'npm run prod' }, { id: 'new', run: 'y' }]));
  await hub.reloadConfig();
  await hub.tick();
  assert.deepEqual(hub.snapshot().apps.map((a) => a.id), ['web', 'new']);
  assert.ok(!fake.loaded.has('com.appkeeper.old'), 'removed app is unloaded');
  assert.equal(view(hub, 'new').state, 'running');
  assert.match(view(hub, 'web').warnings[0], /Restart to apply/);
  fake.calls.length = 0;
  await hub.action('web', 'restart');
  assert.ok(fake.calls.includes('bootout gui/501/com.appkeeper.web'), 'changed plist is reloaded');
  await hub.tick();
  assert.equal(view(hub, 'web').warnings.length, 0);

  // A broken file is reported and nothing is changed.
  fs.writeFileSync(paths.config, 'apps:\n  - id: web\n    run: [oops]\n');
  await hub.reloadConfig();
  assert.match(hub.snapshot().configError, /inline lists/);
  assert.equal(hub.snapshot().apps.length, 2);
  await assert.rejects(hub.addApp({ name: 'X', dir: paths.root, run: 'x' }), /Fix the error/);
  await hub.shutdown();
});

test('add, edit and remove apps from the dashboard', async () => {
  const paths = tmpPaths();
  const fake = fakeLaunchctl();
  const hub = make(paths, fake, []);
  await hub.init();
  const r = await hub.addApp({ name: 'My API', dir: paths.root, run: 'node api.js', link: 'http://localhost:4000', port: '4000', env: { PORT: '4000' } });
  assert.equal(r.id, 'my-api');
  await hub.tick();
  assert.equal(view(hub, 'my-api').state, 'starting', 'waits for the port check');
  assert.match(fs.readFileSync(paths.config, 'utf8'), /id: my-api/);
  const r2 = await hub.addApp({ name: 'My API', dir: paths.root, run: 'x' }, { start: false });
  assert.equal(r2.id, 'my-api-2');
  await assert.rejects(hub.addApp({ name: 'Bad', dir: 'rel', run: 'x' }), /full path/);
  await hub.updateApp('my-api', { name: 'My API', dir: paths.root, run: 'node api.js --prod', port: '' });
  assert.match(fs.readFileSync(paths.config, 'utf8'), /--prod/);
  assert.ok(fake.disabled.has('com.appkeeper.my-api-2'), '"Save only" app will not start at the next login');
  await hub.removeApp('my-api-2');
  assert.ok(!/my-api-2/.test(fs.readFileSync(paths.config, 'utf8')));
  await hub.shutdown();
});
