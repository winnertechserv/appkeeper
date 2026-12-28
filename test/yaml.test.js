'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('../src/yaml');

test('parses an apps file with comments, quotes and nested env', () => {
  const doc = yaml.parse(`
# top comment
apps:
  - id: web          # trailing comment
    name: "My Web: site"
    dir: ~/code/web
    run: npm run dev -- --port 3000
    link: http://localhost:3000/#home
    port: 3000
    start_at_login: false
    env:
      NODE_ENV: production
      QUOTED: 'it''s'
  - id: worker
    run: python3 worker.py
    restart: on-crash
`);
  assert.equal(doc.apps.length, 2);
  const [web, worker] = doc.apps;
  assert.equal(web.name, 'My Web: site');
  assert.equal(web.run, 'npm run dev -- --port 3000');
  assert.equal(web.link, 'http://localhost:3000/#home');
  assert.equal(web.port, 3000);
  assert.equal(web.start_at_login, false);
  assert.deepEqual(web.env, { NODE_ENV: 'production', QUOTED: "it's" });
  assert.equal(worker.restart, 'on-crash');
});

test('lists may sit at the same indent as their key', () => {
  const doc = yaml.parse('apps:\n- id: a\n  run: x\n- id: b\n  run: y\n');
  assert.deepEqual(doc.apps.map((a) => a.id), ['a', 'b']);
});

test('empty values and empty collections', () => {
  assert.deepEqual(yaml.parse('apps: []\n'), { apps: [] });
  assert.deepEqual(yaml.parse('a:\nb: ~\nc: {}\n'), { a: null, b: null, c: {} });
  assert.deepEqual(yaml.parse(''), {});
});

test('clear errors for unsupported or broken input', () => {
  assert.throws(() => yaml.parse('apps:\n\t- id: x\n'), /tabs/);
  assert.throws(() => yaml.parse('a: 1\n   b: 2\n'), /line 2/);
  assert.throws(() => yaml.parse('a: [1, 2]\n'), /inline lists/);
  assert.throws(() => yaml.parse('a: |\n  text\n'), /multi-line/);
  assert.throws(() => yaml.parse('a: 1\na: 2\n'), /duplicate key/);
  assert.throws(() => yaml.parse('a: "open\n'), /unterminated/);
});

test('stringify round-trips tricky values', () => {
  const value = {
    apps: [
      { id: 'x', name: 'Has: colon', run: 'echo "hi" # not a comment', port: 8080, flag: true, num: '123', yes: 'yes', empty: '', env: { A: '1', B: 'two words' } },
      { id: 'y', run: '- dash first', tags: [] },
    ],
  };
  const text = yaml.stringify(value);
  assert.deepEqual(yaml.parse(text), value);
});
