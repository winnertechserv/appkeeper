'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const { parseApps, normalizeApp, saveApps, loadApps, portFromUrl, slugify, toRaw } = require('../src/config');
const { buildScript, buildEnv } = require('../src/backends/common');
const { tmpPaths } = require('./helpers');

test('applies defaults and expands ~', () => {
  const { app, errors } = normalizeApp({ id: 'web', dir: '~/code/web', run: 'npm start' }, 0);
  assert.deepEqual(errors, []);
  assert.equal(app.dir, `${os.homedir()}/code/web`);
  assert.equal(app.name, 'web');
  assert.equal(app.restart, 'always');
  assert.equal(app.start_at_login, true);
  assert.equal(app.health_grace, 30);
});

test('rejects bad entries with readable messages', () => {
  const { app, errors } = normalizeApp({ id: 'Bad Id', dir: 'relative', run: '', restart: 'sometimes', link: 'localhost:3000', port: 99999, env: { 'BAD-NAME': 1 } }, 0);
  assert.equal(app, null);
  const text = errors.join('\n');
  for (const s of ['lowercase', '"run"', 'full path', 'restart must be', 'link must start', 'port must be', 'not a valid environment']) assert.match(text, new RegExp(s.replace(/[".]/g, '.')));
});

test('duplicate ids are an error', () => {
  const r = parseApps('apps:\n  - id: a\n    dir: /tmp\n    run: x\n  - id: a\n    dir: /tmp\n    run: y\n');
  assert.equal(r.apps.length, 1);
  assert.match(r.errors[0], /used twice/);
});

test('warns about missing folders', () => {
  const r = parseApps('apps:\n  - id: a\n    dir: /definitely/not/here\n    run: x\n');
  assert.match(r.warnings.a[0], /does not exist/);
});

test('save then load gives the same apps', () => {
  const p = tmpPaths();
  const { apps } = parseApps(`apps:\n  - id: web\n    name: Web\n    dir: ${p.root}\n    run: npm run dev\n    link: http://localhost:3000\n    restart: on-crash\n    start_at_login: false\n    env:\n      PORT: "3000"\n`);
  saveApps(p.config, apps);
  const back = loadApps(p.config);
  assert.deepEqual(back.errors, []);
  assert.deepEqual(back.apps, apps);
  assert.match(fs.readFileSync(p.config, 'utf8'), /^# AppKeeper apps/);
  assert.equal(toRaw(apps[0]).env.PORT, '3000');
});

test('helpers', () => {
  assert.equal(portFromUrl('http://localhost:3000/health'), 3000);
  assert.equal(portFromUrl('http://127.0.0.1/'), 80);
  assert.equal(portFromUrl('https://example.com:8443'), null);
  assert.equal(slugify('My Cool App!'), 'my-cool-app');
  assert.equal(slugify('***'), 'app');
});

test('shell line: exec for single commands, quoting for paths', () => {
  const base = { id: 'a', dir: "/Users/me/my app's", run: 'npm run dev', env: {} };
  assert.equal(buildScript(base), `cd '/Users/me/my app'\\''s' && exec npm run dev`);
  assert.equal(buildScript({ ...base, run: 'npm i && npm start' }), `cd '/Users/me/my app'\\''s' && npm i && npm start`);
  assert.equal(buildScript({ ...base, env_file: '.env' }), `cd '/Users/me/my app'\\''s' && set -a && . './.env' && set +a && exec npm run dev`);
  const env = buildEnv({ id: 'a', env: { PORT: '1' } }, { path: '/opt/homebrew/bin:/usr/bin', lang: 'en_GB.UTF-8' });
  assert.equal(env.PATH, '/opt/homebrew/bin:/usr/bin');
  assert.equal(env.PYTHONUNBUFFERED, '1');
  assert.equal(env.PORT, '1');
});
