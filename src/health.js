'use strict';
const net = require('net');
const http = require('http');
const https = require('https');

// GET a URL; any status below 400 counts as healthy.
function checkUrl(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let mod;
    try { mod = new URL(url).protocol === 'https:' ? https : http; } catch { return resolve({ ok: false, error: 'bad URL' }); }
    const started = Date.now();
    const req = mod.get(url, { timeout: timeoutMs, headers: { 'user-agent': 'AppKeeper health check' } }, (res) => {
      res.resume();
      const ok = res.statusCode < 400;
      resolve({ ok, ms: Date.now() - started, error: ok ? null : `HTTP ${res.statusCode}` });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: `no answer in ${Math.round(timeoutMs / 1000)} s` }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code === 'ECONNREFUSED' ? 'connection refused' : (e.code || e.message) }));
  });
}

function checkPort(port, host = '127.0.0.1', timeoutMs = 3000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.connect({ port, host });
    const done = (ok, error) => { sock.destroy(); resolve({ ok, ms: Date.now() - started, error }); };
    sock.setTimeout(timeoutMs, () => done(false, `port ${port} did not answer`));
    sock.on('connect', () => done(true, null));
    sock.on('error', (e) => done(false, e.code === 'ECONNREFUSED' ? `nothing listening on port ${port}` : (e.code || e.message)));
  });
}

function check(app) {
  if (app.health) return checkUrl(app.health);
  if (app.port) return checkPort(app.port);
  return null;
}

module.exports = { checkUrl, checkPort, check };
