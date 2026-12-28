'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DevBackend } = require('../src/backends/dev');
const { normalizeApp } = require('../src/config');
const { tmpPaths, settings, waitFor } = require('./helpers');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('dev backend relaunches crashes and stop kills the whole process group', async () => {
  const paths = tmpPaths();
  const be = new DevBackend({ paths, settings: settings(), throttleMs: 100 });
  const crashy = normalizeApp({ id: 'crashy', dir: paths.root, run: 'node -e "console.log(\'boom\'); process.exit(3)"' }, 0).app;
  await be.start(crashy);
  assert.ok(await waitFor(async () => ((await be.info('crashy')) || {}).runs >= 3), 'relaunched');
  assert.equal((await be.info('crashy')).lastExit, 3);
  await be.stop(crashy);
  assert.match(fs.readFileSync(path.join(paths.logs, 'crashy.log'), 'utf8'), /boom/);

  // A command with a child process: stopping must kill the child too.
  const pidFile = path.join(paths.root, 'child.pid');
  const tree = normalizeApp({ id: 'tree', dir: paths.root, run: `sh -c 'sleep 60 & echo $! > ${pidFile}; wait'` }, 0).app;
  await be.start(tree);
  assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()));
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(childPid));
  await be.stop(tree);
  assert.ok(await waitFor(() => !alive(childPid)), 'child process was killed');
  const snap = await be.snapshot();
  assert.equal(snap.get('tree').loaded, false);
  assert.equal(snap.get('tree').disabled, true);
  await be.shutdown();
});
