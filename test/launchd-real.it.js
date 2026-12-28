'use strict';
// Real launchd check, macOS only:  npm run test:mac
// Uses a throwaway app (`sleep`) whose plist lives in a temp folder, so
// nothing is added to ~/Library/LaunchAgents. Takes about 30 seconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { LaunchdBackend } = require('../src/backends/launchd');
const { normalizeApp } = require('../src/config');
const { tmpPaths, waitFor } = require('./helpers');

const run = process.platform === 'darwin' && process.env.APPKEEPER_IT === '1';

test('real launchd: start, restart, crash relaunch, stop, start again, remove', { skip: !run && 'macOS only, run with: npm run test:mac', timeout: 90000 }, async () => {
  const paths = tmpPaths();
  const settings = { path: process.env.PATH, lang: 'en_US.UTF-8' };
  const be = new LaunchdBackend({ paths, settings });
  const id = `it-${process.pid}`;
  const app = normalizeApp({ id, dir: paths.root, run: `echo "hello from $APPKEEPER_APP_ID"; exec sleep 300`, start_at_login: false }, 0).app;
  const state = async () => (await be.snapshot()).get(id) || { loaded: false };

  try {
    await be.start(app);
    assert.ok(await waitFor(async () => (await state()).pid, 10000), 'started');
    const pid1 = (await state()).pid;
    assert.ok(fs.existsSync(path.join(paths.privateAgents, `com.appkeeper.${id}.plist`)));
    assert.ok(!fs.existsSync(path.join(paths.launchAgents, `com.appkeeper.${id}.plist`)), 'not added to login items');
    assert.ok(await waitFor(() => fs.readFileSync(be.logFile(id), 'utf8').includes(`hello from ${id}`), 5000), 'log written, env passed');

    await be.restart(app);
    assert.ok(await waitFor(async () => { const s = await state(); return s.pid && s.pid !== pid1; }, 10000), 'restart gave a new pid');

    const pid2 = (await state()).pid;
    const runsBefore = (await be.info(id)).runs;
    process.kill(pid2, 'SIGKILL');
    assert.ok(await waitFor(async () => { const s = await state(); return s.pid && s.pid !== pid2; }, 20000), 'launchd relaunched it after a crash');
    assert.ok((await be.info(id)).runs > runsBefore, '"runs" counter went up');

    await be.stop(app);
    const s = await state();
    assert.equal(s.loaded, false, 'stopped');
    assert.equal(s.disabled, true, 'disabled so it stays off');

    await be.start(app);
    assert.ok(await waitFor(async () => (await state()).pid, 10000), 'starts again after stop');
  } finally {
    await be.remove(app);
  }
  const s = await state();
  assert.equal(s.loaded, false);
  assert.ok(!s.disabled, 'remove clears the disabled flag');
});
