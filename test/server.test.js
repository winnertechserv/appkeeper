'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const http = require('http');
const { EventEmitter } = require('events');
const { createServer } = require('../src/server');

function freePort() {
  return new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
}

function req(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

test('dashboard API is locked to this machine and this page', async (t) => {
  const port = await freePort();
  const calls = [];
  const hub = Object.assign(new EventEmitter(), {
    snapshot: () => ({ hub: { version: '0.0.0' }, apps: [] }),
    action: async (id, kind) => { calls.push(`${kind}:${id}`); return { ok: true }; },
    get: () => ({}),
  });
  const server = createServer(hub, { port, token: 'secret-token' });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => server.close());

  const page = await req(port);
  assert.equal(page.status, 200);
  assert.match(page.body, /secret-token/, 'token is embedded in the page');
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);

  assert.equal((await req(port, { headers: { host: `attacker.example:${port}` } })).status, 421, 'DNS rebinding blocked');
  assert.equal((await req(port, { path: '/api/state' })).status, 401, 'token required');
  assert.equal((await req(port, { path: '/api/state', headers: { 'x-appkeeper-token': 'nope-nope-no' } })).status, 401);
  assert.equal((await req(port, { path: '/api/state', headers: { 'x-appkeeper-token': 'secret-token' } })).status, 200);

  const post = (headers) => req(port, { method: 'POST', path: '/api/apps/web/stop', headers: { 'x-appkeeper-token': 'secret-token', 'content-type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await post({ origin: 'https://evil.example' })).status, 403, 'cross-site POST blocked');
  assert.equal((await post({ 'content-type': 'text/plain' })).status, 415, 'form posts blocked');
  assert.equal((await post({ origin: `http://localhost:${port}` })).status, 200);
  assert.deepEqual(calls, ['stop:web']);
  assert.equal((await req(port, { path: '/../package.json' })).status, 404);
  assert.equal((await req(port, { path: '/api/ping' })).status, 200);
});
