'use strict';
// HTTP server for the dashboard. Listens on 127.0.0.1 only.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { resolvePaths, isMac } = require('./paths');
const { loadSettings } = require('./config');
const { Hub, HttpError } = require('./hub');
const { readLog } = require('./logs');

const WEB = path.join(__dirname, '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function createBackend(paths, settings, env = process.env) {
  const kind = env.APPKEEPER_BACKEND || (isMac ? 'launchd' : 'dev');
  if (kind === 'launchd') return new (require('./backends/launchd').LaunchdBackend)({ paths, settings });
  if (kind === 'dev') return new (require('./backends/dev').DevBackend)({ paths, settings });
  throw new Error(`Unknown APPKEEPER_BACKEND "${kind}" (use launchd or dev)`);
}

const safeEq = (a, b) => {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function createServer(hub, settings) {
  const port = settings.port;
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  const streams = new Set();

  hub.on('change', () => {
    if (!streams.size) return;
    const data = `event: state\ndata: ${JSON.stringify(hub.snapshot())}\n\n`;
    for (const res of streams) res.write(data);
  });
  const ping = setInterval(() => { for (const res of streams) res.write(': ping\n\n'); }, 15000);

  function send(res, status, body, headers = {}) {
    const isStr = typeof body === 'string' || Buffer.isBuffer(body);
    res.writeHead(status, {
      'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...headers,
    });
    res.end(isStr ? body : JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 64 * 1024) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Body must be JSON')); }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(res, file) {
    const full = path.join(WEB, file);
    if (!full.startsWith(WEB + path.sep)) return send(res, 404, 'Not found');
    fs.readFile(full, (err, buf) => {
      if (err) return send(res, 404, 'Not found');
      let body = buf;
      if (file === 'index.html') body = Buffer.from(buf.toString('utf8').replace('__APPKEEPER_TOKEN__', settings.token));
      send(res, 200, body, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'x-frame-options': 'DENY',
      });
    });
  }

  const routes = [
    ['GET', /^\/api\/state$/, () => hub.snapshot()],
    ['GET', /^\/api\/mac$/, (req, m, url) => hub.mac.check(url.searchParams.get('refresh') === '1')],
    ['GET', /^\/api\/system$/, () => hub.stats.read()],
    ['POST', /^\/api\/apps\/([a-z0-9-]+)\/(start|stop|restart)$/, (req, m) => hub.action(m[1], m[2])],
    ['POST', /^\/api\/restart-all$/, () => hub.restartAll()],
    ['GET', /^\/api\/apps\/([a-z0-9-]+)\/logs$/, (req, m, url) => {
      hub.get(m[1]);
      const off = url.searchParams.get('offset');
      return readLog(hub.logFile(m[1]), { offset: off == null || off === '' ? null : Number(off), lines: Math.min(Number(url.searchParams.get('lines')) || 500, 2000) });
    }],
    ['GET', /^\/api\/apps\/([a-z0-9-]+)\/events$/, (req, m) => { hub.get(m[1]); return hub.events.list(m[1]); }],
    ['GET', /^\/api\/apps\/([a-z0-9-]+)$/, (req, m) => hub.rawApp(m[1])],
    ['POST', /^\/api\/apps$/, async (req) => { const b = await readBody(req); return hub.addApp(b, { start: b.start !== false }); }],
    ['PUT', /^\/api\/apps\/([a-z0-9-]+)$/, async (req, m) => hub.updateApp(m[1], await readBody(req))],
    ['DELETE', /^\/api\/apps\/([a-z0-9-]+)$/, (req, m) => hub.removeApp(m[1])],
  ];

  const server = http.createServer(async (req, res) => {
    try {
      // Host check blocks DNS-rebinding attacks from other websites.
      if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) return send(res, 421, 'Use http://localhost:' + port);
      const url = new URL(req.url, `http://${req.headers.host}`);
      const p = url.pathname;

      if (p === '/api/ping') return send(res, 200, { ok: true, version: hub.snapshot().hub.version });
      if (req.method === 'GET' && !p.startsWith('/api/')) {
        if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
        if (/^\/[a-z0-9-]+\.(js|css|svg)$/.test(p)) return serveStatic(res, p.slice(1));
        return send(res, 404, 'Not found');
      }

      // Every API call needs the token that only the dashboard page has.
      const token = req.headers['x-appkeeper-token'] || (req.method === 'GET' ? url.searchParams.get('token') : null);
      if (!safeEq(token, settings.token)) return send(res, 401, { error: 'Missing or wrong token. Reload the page.' });
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && !allowedOrigins.has(origin)) return send(res, 403, { error: 'Cross-site request blocked' });
        if (!/^application\/json/.test(req.headers['content-type'] || '') && req.method !== 'DELETE') return send(res, 415, { error: 'Send JSON' });
      }

      if (p === '/api/stream' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify(hub.snapshot())}\n\n`);
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }

      for (const [method, re, fn] of routes) {
        const m = p.match(re);
        if (m && method === req.method) return send(res, 200, await fn(req, m, url));
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) send(res, status, { error: e.message, details: e.details });
    }
  });
  server.on('close', () => clearInterval(ping));
  return server;
}

async function main() {
  const paths = resolvePaths();
  fs.mkdirSync(paths.home, { recursive: true });
  const settings = loadSettings(paths);
  const backend = createBackend(paths, settings);
  const hub = new Hub({ paths, settings, backend });
  await hub.init();
  const server = createServer(hub, settings);
  server.listen(settings.port, '127.0.0.1', () => {
    console.log(`AppKeeper ${hub.snapshot().hub.version} (${backend.name} backend) on http://localhost:${settings.port}`);
    console.log(`Config: ${paths.config}`);
  });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${settings.port} is in use. Is AppKeeper already running? Set APPKEEPER_PORT to use another port.` : e.message);
    process.exit(1);
  });
  let closing = false;
  const stop = async () => {
    if (closing) return; closing = true;
    server.close();
    await hub.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { createServer, createBackend, main };
