// A tiny demo app for AppKeeper: a web page on port 8765 with a /health URL.
const http = require('http');

const port = Number(process.env.PORT) || 8765;
const started = new Date();

http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, uptimeSec: Math.round(process.uptime()) }));
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Hello from AppKeeper</title>
<body style="font:16px -apple-system,system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>Hello from AppKeeper</h1>
<p>This demo app has been running since ${started.toLocaleString()} (PID ${process.pid}).</p>
<p>Stop or restart it from the dashboard, then reload this page.</p></body>`);
}).listen(port, '127.0.0.1', () => {
  console.log(`hello-server listening on http://localhost:${port}`);
});

setInterval(() => console.log(`still alive, uptime ${Math.round(process.uptime())} s`), 60000);
