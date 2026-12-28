(() => {
  'use strict';
  const TOKEN = document.querySelector('meta[name="appkeeper-token"]').content;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const LABEL = { running: 'Running', starting: 'Starting…', stopping: 'Stopping…', restarting: 'Restarting…', waiting: 'Restarting…', unhealthy: 'Not responding', crash: 'Crash loop', stopped: 'Stopped', exited: 'Exited' };
  const CLS = { running: 'ok', starting: 'info', stopping: 'info', restarting: 'info', waiting: 'info', unhealthy: 'warn', crash: 'bad', stopped: 'off' };
  const LIVE = ['running', 'starting', 'unhealthy', 'waiting'];
  const FILTERS = [
    ['all', 'All apps', () => true],
    ['running', 'Running', (a) => a.state === 'running'],
    ['attn', 'Needs attention', (a) => ['unhealthy', 'crash', 'waiting'].includes(a.state) || (a.state === 'exited' && a.lastExit !== 0) || a.warnings.length > 0],
    ['stopped', 'Stopped', (a) => a.state === 'stopped' || a.state === 'exited'],
  ];

  // A web app gets a blue globe, a background job a plum terminal.
  const ICON = {
    page: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.4 2.3 3.5 5 3.5 8s-1.1 5.7-3.5 8c-2.4-2.3-3.5-5-3.5-8S9.6 6.3 12 4z"/>',
    job: '<rect x="4" y="5" width="16" height="14" rx="3"/><path d="M8 10l2.5 2L8 14M13 14.5h3"/>',
  };
  // Each state has its own shape, so colour is never the only signal.
  const MARK = {
    ok: '<circle cx="8" cy="8" r="7" class="f"/><path d="M5 8.2l2.1 2.1L11 6.2" class="k"/>',
    warn: '<path d="M8 1.5l7 12.5H1z" class="f"/><path d="M8 6v3.4M8 11.6v.1" class="k"/>',
    bad: '<rect x="1" y="1" width="14" height="14" rx="4" class="f"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" class="k"/>',
    info: '<circle cx="8" cy="8" r="6" class="o" stroke-dasharray="4 3"/>',
    note: '<circle cx="8" cy="8" r="6.5" class="o"/><path d="M8 7.5v3.6M8 4.8v.1" class="o"/>',
    off: '<circle cx="8" cy="8" r="6" class="o"/><path d="M5.5 8h5" class="o"/>',
  };
  const mark = (cls) => `<svg class="mark ${cls}" viewBox="0 0 16 16" aria-hidden="true">${MARK[cls]}</svg>`;
  const DAY = 24 * 3600 * 1000;
  const past = {}; // app id -> its events, for the 24 hour strip

  let S = null;
  let seen = '';
  let view = 'apps';
  let filter = 'all';
  let q = '';
  let sel = null;
  let confirmKey = null;
  let confirmTimer = null;
  let errOnly = false;
  let follow = true;
  let online = false;
  let editing = null;
  const log = { id: null, offset: null, lines: [] };

  // ---------- helpers ----------

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { 'x-appkeeper-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `${res.status} ${res.statusText}`);
      err.details = data && data.details;
      throw err;
    }
    return data;
  }

  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
  }

  function fmtUp(s) {
    if (s == null) return '—';
    s = Math.max(0, Math.floor(s));
    if (s < 10) return 'just now';
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${Math.floor(s / 60)} m`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m`;
    return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
  }
  const fmtMem = (m) => (m >= 1024 ? `${(m / 1024).toFixed(1)} GB` : `${m} MB`);
  function fmtTime(t) {
    const d = new Date(t);
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toTimeString().slice(0, 8) : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  const host = (u) => u.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const shortPath = (p) => (S && S.home && p.startsWith(S.home) ? '~' + p.slice(S.home.length) : p);

  function askConfirm(key) {
    if (confirmKey === key) { confirmKey = null; clearTimeout(confirmTimer); return true; }
    confirmKey = key;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => { confirmKey = null; render(); }, 3500);
    render();
    return false;
  }

  // ---------- the last 24 hours, from each app's own events ----------

  // Returns [from, to, state] parts. Time with no record stays out, so it is drawn empty.
  function dayParts(a, now) {
    const from = now - DAY;
    const live = a.uptime != null && a.pid;
    const runStart = live ? now - a.uptime * 1000 : now;
    const parts = [];
    let state = null;
    let since = from;
    const close = (t) => { if (state && t > since) parts.push([since, t, state]); since = Math.max(from, t); };
    for (const e of past[a.id] || []) {
      if (e.t >= runStart) break;
      const next = e.kind === 'ok' ? 'up' : e.kind === 'info' ? (/start|relaunch/i.test(e.text) ? 'up' : state) : { bad: 'down', off: 'off', warn: 'warn' }[e.kind] || state;
      if (next === state) continue;
      if (e.t > from) close(e.t);
      state = next;
    }
    close(runStart);
    if (live) {
      const bad = a.state === 'unhealthy' && (past[a.id] || []).filter((e) => e.kind === 'warn').pop();
      const turn = bad ? Math.max(bad.t, runStart, from) : now;
      if (turn > runStart) parts.push([Math.max(from, runStart), turn, 'up']);
      if (turn < now) parts.push([turn, now, 'warn']);
    }
    return parts;
  }

  function strip(a) {
    const now = S.at;
    const parts = dayParts(a, now);
    const evs = (past[a.id] || []).filter((e) => e.t > now - DAY);
    const crashes = evs.filter((e) => e.kind === 'bad' && /crash/i.test(e.text));
    const starts = evs.filter((e) => e.kind === 'info' && /restart|relaunch/i.test(e.text) && !/settings changed/i.test(e.text));
    const up = parts.filter((p) => p[2] === 'up').reduce((n, p) => n + p[1] - p[0], 0);
    const known = parts.reduce((n, p) => n + p[1] - p[0], 0);
    const x = (t) => ((t - (now - DAY)) / DAY) * 100;
    const TOP = { up: 0, warn: 6, down: 12, off: 18 };
    let text = !known ? 'No record for the last 24 hours' : up >= DAY - 60000 ? 'Running for all of the last 24 hours' : up ? `Running ${fmtUp(up / 1000)} of the last 24 hours` : 'Not running in the last 24 hours';
    if (starts.length) text += `, restarted ${starts.length === 1 ? 'once' : `${starts.length} times`}`;
    if (crashes.length) text += `, ${crashes.length} ${crashes.length === 1 ? 'crash' : 'crashes'}`;
    return `<svg class="strip" role="img" aria-label="${text}" data-tip="${text}"><rect class="s-none" y="18" width="100%" height="2"/>` +
      parts.map(([f, t, k]) => `<rect class="s-${k}" x="${x(f).toFixed(2)}%" width="${(x(t) - x(f)).toFixed(2)}%" y="${TOP[k]}" height="${20 - TOP[k]}"/>`).join('') +
      starts.map((e) => `<rect class="s-cut" x="${x(e.t).toFixed(2)}%" width="2" height="20"/>`).join('') +
      crashes.map((e) => `<rect class="s-down" x="${x(e.t).toFixed(2)}%" width="3" height="20"/>`).join('') + '</svg>';
  }

  async function pollHistory() {
    if (!S || view !== 'apps') return;
    await Promise.all(S.apps.map(async (a) => {
      try { past[a.id] = await api('GET', `/api/apps/${a.id}/events`); } catch { /* next poll retries */ }
    }));
    render();
  }

  // ---------- rendering ----------

  // When the port is held by another app in this list, name it instead of quoting a process number.
  function plainWarning(w) {
    const m = /^Port (\d+) is already used by .*\(PID (\d+)\)/.exec(w);
    const owner = m && S.apps.find((a) => a.pid === Number(m[2]));
    return owner ? `Port ${m[1]} is in use by ${owner.name}. Stop that app first, or change the port here.` : w;
  }

  function row(a) {
    const live = LIVE.includes(a.state);
    const cls = a.state === 'exited' ? (a.lastExit === 0 ? 'off' : 'bad') : CLS[a.state];
    const label = a.state === 'exited' && a.lastExit !== 0 ? 'Failed' : LABEL[a.state];
    let act = '';
    if (a.busy) act = '<button class="btn btn-small" disabled>Restart</button><button class="btn btn-small" disabled>Stop</button>';
    else if (live) {
      act = confirmKey === `stop:${a.id}`
        ? `<button class="btn btn-small dng wide" data-act="stop" data-id="${a.id}">Confirm stop</button>`
        : `<button class="btn btn-small" data-act="restart" data-id="${a.id}">Restart</button><button class="btn btn-small" data-act="stop" data-id="${a.id}">Stop</button>`;
    } else {
      act = `<button class="btn btn-small pri wide" data-act="start" data-id="${a.id}">${a.state === 'crash' ? 'Try again' : 'Start'}</button>`;
    }
    act += `<button class="btn btn-small${sel === a.id ? ' sel' : ''}" data-act="logs" data-id="${a.id}" aria-label="Logs for ${esc(a.name)}">Logs</button>`;
    const why = [];
    for (const w of a.warnings) why.push(`<span class="warn">${esc(plainWarning(w))}</span>`);
    if (a.msg) why.push(`<span class="${cls}">${esc(a.msg)}</span>`);
    const stats = live && a.pid;
    return `<div class="row${sel === a.id ? ' on' : ''}${why.length ? ' has-why' : ''}">` +
      `<div class="app"><span class="tile ${a.link ? 'is-web' : 'is-job'}"><svg class="ic" viewBox="0 0 24 24" role="img" aria-label="${a.link ? 'Web app' : 'Background job'}">${a.link ? ICON.page : ICON.job}</svg></span>` +
      `<div class="who"><b title="${esc(a.name)}">${esc(a.name)}</b><span class="sub">${a.link ? `<a href="${esc(a.link)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(a.link)}">${esc(host(a.link))}</a>` : ''}<span class="cmd mono" title="${esc(a.run)}">${esc(a.run)}</span></span></div></div>` +
      `<div class="st"><span class="state ${cls}">${mark(cls)}${esc(label)}</span>${stats ? `<span class="up">Up <span data-up="${a.id}">${fmtUp(a.uptime)}</span></span>` : ''}</div>` +
      `<div class="day">${strip(a)}</div>` +
      `<div class="meta"><span class="cpu" data-l="CPU">${stats ? a.cpu.toFixed(1) + '%' : '—'}</span>` +
      `<span class="mem" data-l="Memory">${stats ? fmtMem(a.memMb) : '—'}</span>` +
      `<span class="rs${a.restarts24h > 3 ? ' hot' : ''}" data-l="Restarts">${a.restarts24h}</span></div>` +
      `<div class="act">${act}</div>${why.length ? `<div class="why">${why.join('')}</div>` : ''}</div>`;
  }

  function renderHeader() {
    const h = S.hub;
    const running = S.apps.filter((a) => a.state === 'running').length;
    const attn = S.apps.filter(FILTERS[2][2]).length;
    const total = S.apps.length;
    $('headline').textContent = !total ? 'No apps yet' : running === total ? (total === 1 ? 'Your app is running' : `All ${total} apps are running`) : `${running} of ${total} apps are running`;
    $('host').innerHTML = (attn ? `<button type="button" class="attn-link" data-f="attn">${mark('warn')}${attn} ${attn === 1 ? 'needs' : 'need'} attention</button>` : '') +
      `<span>${esc(h.name)}, up ${fmtUp(h.macUptime)}</span>`;

    const m = S.mac;
    const sys = S.system;
    const live = S.apps.filter((a) => LIVE.includes(a.state) && a.pid);
    const vital = (name, value, unit, share, word) => `<div class="vital"><div class="vital-top"><span>${name}</span>${word ? `<span class="flag">${mark('warn')}${word}</span>` : ''}</div><p><b>${value}</b> ${unit}</p>` +
      (share == null ? '' : `<svg class="bar" aria-hidden="true"><rect class="bar-track" width="100%" height="100%" rx="4"/><rect class="bar-fill" width="${Math.max(0, Math.min(100, share)).toFixed(1)}%" height="100%" rx="4"/></svg>`) + '</div>';
    $('vitals').innerHTML = sys
      ? vital('Memory', (sys.memUsed / 1024 ** 3).toFixed(1), `of ${Math.round(sys.memTotal / 1024 ** 3)} GB in use`, (sys.memUsed / sys.memTotal) * 100, sys.pressure > 1 ? 'Getting tight' : '') +
        vital('CPU', `${Math.round(sys.cpu)}%`, 'busy', sys.cpu, '')
      : vital('App memory', fmtMem(live.reduce((n, a) => n + (a.memMb || 0), 0)), 'used by your apps') +
        vital('App CPU', `${live.reduce((n, a) => n + (a.cpu || 0), 0).toFixed(1)}%`, 'used by your apps');
    const facts = [];
    const fact = (name, value, warn) => facts.push(`<div><dt>${name}</dt><dd>${warn ? mark('warn') : ''}${esc(value)}</dd></div>`);
    if (h.platform !== 'darwin') fact('Backend', `${h.backend} (testing only)`, true);
    if (m) {
      if (m.freeGb != null) fact('Free space', `${m.freeGb} GB`, m.freeGb < 10);
      if (h.platform === 'darwin') fact('Sleep', m.acSleep === 0 ? 'Never' : m.awakeHeld ? 'Kept awake' : 'Mac can sleep', !(m.acSleep === 0 || m.awakeHeld));
      if (m.ac != null) fact('Power', m.ac ? 'Adapter' : `Battery ${m.percent}%`, !m.ac);
    }
    $('figs').innerHTML = facts.join('');
  }

  function renderBanner() {
    const b = $('banner');
    let text = '';
    let warn = false;
    if (!online) { text = 'Can’t reach the AppKeeper hub. Retrying… (your apps keep running)'; warn = true; }
    else if (S.configError) text = `apps.yaml has a problem, so changes in it are not applied yet:\n${S.configError}`;
    else if (S.backendError) text = `Could not read app status: ${S.backendError}`;
    b.hidden = !text;
    b.textContent = text;
    b.classList.toggle('warn', warn);
  }

  function render() {
    renderBanner();
    if (!S) return;
    renderHeader();
    const apps = S.apps;
    for (const [k, , match] of FILTERS) {
      const n = apps.filter(match).length;
      document.querySelector(`[data-f="${k}"]`).setAttribute('aria-pressed', view === 'apps' && filter === k);
      const c = document.querySelector(`[data-count="${k}"]`);
      c.textContent = n;
    }
    const fn = FILTERS.find((f) => f[0] === filter)[2];
    const list = apps.filter((a) => fn(a) && (a.name.toLowerCase().includes(q) || a.id.includes(q)));
    // The list is redrawn on every update: keep keyboard focus where it was.
    const at = document.activeElement && $('rows').contains(document.activeElement) ? document.activeElement.dataset : null;
    if (!apps.length) {
      $('rows').innerHTML = '<div class="empty"><b>Start with one app</b>Add a command you want running 24×7, like <code>npm run start</code> or <code>python3 app.py</code>.<br><button class="btn pri" type="button" data-add="1">Add your first app</button></div>';
    } else if (!list.length) {
      $('rows').innerHTML = `<div class="empty">${q ? 'No apps match your search.' : filter === 'attn' ? 'Nothing needs attention.' : `No ${filter} apps.`}</div>`;
    } else {
      $('rows').innerHTML = list.map(row).join('');
    }
    if (at && at.id) {
      const again = $('rows').querySelector(`[data-id="${at.id}"][data-act="${at.act}"]`) || $('rows').querySelector(`[data-id="${at.id}"]`);
      if (again) again.focus({ preventScroll: true });
    }
    const ra = $('restartall');
    const anyLive = apps.some((a) => LIVE.includes(a.state) && !a.busy);
    ra.disabled = !anyLive;
    ra.textContent = confirmKey === 'all' ? 'Confirm restart all' : 'Restart all';
    ra.classList.toggle('dng', confirmKey === 'all');
    $('foot').innerHTML = `<span>AppKeeper ${esc(S.hub.version)}</span><span>${esc(S.hub.backend)} backend</span><span>Config: <span class="mono">${esc(S.configPath)}</span></span><span>Hub up ${fmtUp((Date.now() - S.hub.startedAt) / 1000)}</span>`;
    renderDrawer();
  }

  function renderDrawer() {
    const d = $('drawer');
    const a = S && sel ? S.apps.find((x) => x.id === sel) : null;
    if (!a) { d.hidden = true; return; }
    d.hidden = false;
    $('lt').textContent = `Logs for ${a.name}`;
    $('lc').textContent = a.run;
    $('lp').textContent = shortPath(a.log);
  }

  const ERR_RE = /\b(error|exception|traceback|fatal|failed|panic|unhandled|ERR!|refused|denied|not found)\b|^\s+at\s/i;
  function renderLog() {
    const el = $('log');
    const lines = errOnly ? log.lines.filter((l) => ERR_RE.test(l)) : log.lines;
    if (!lines.length) { el.innerHTML = `<span class="m">${errOnly ? 'No error lines in view.' : 'No output yet.'}</span>`; return; }
    el.innerHTML = lines.map((l) => {
      const c = /^\[appkeeper /.test(l) ? 's' : ERR_RE.test(l) ? 'e' : '';
      return c ? `<span class="${c}">${esc(l)}</span>` : esc(l);
    }).join('\n');
    if (follow) el.scrollTop = el.scrollHeight;
  }

  async function pollLog() {
    if (!sel || document.hidden) return;
    const id = sel;
    try {
      const off = log.id === id && log.offset != null ? `&offset=${log.offset}` : '';
      const r = await api('GET', `/api/apps/${id}/logs?lines=500${off}`);
      if (sel !== id) return;
      if (log.id !== id || r.reset) { log.id = id; log.lines = []; }
      log.offset = r.offset;
      if (r.text) {
        const parts = r.text.split('\n');
        if (parts[parts.length - 1] === '') parts.pop();
        log.lines.push(...parts);
        if (log.lines.length > 3000) log.lines.splice(0, log.lines.length - 3000);
        renderLog();
      } else if (r.reset) renderLog();
    } catch (e) { /* hub restarting; next poll retries */ }
  }

  async function pollEvents() {
    if (!sel || document.hidden) return;
    const id = sel;
    try {
      const evs = await api('GET', `/api/apps/${id}/events`);
      if (sel !== id) return;
      $('ev').innerHTML = evs.length
        ? evs.slice().reverse().map((e) => `<li><time>${esc(fmtTime(e.t))}</time><span class="${esc(e.kind)}">${esc(e.text)}</span></li>`).join('')
        : '<li><span class="muted">No events yet.</span></li>';
    } catch { /* retry later */ }
  }

  function openLogs(id) {
    if (sel === id) { sel = null; render(); return; }
    sel = id;
    log.id = null; log.offset = null; log.lines = [];
    $('log').innerHTML = '<span class="m">Loading…</span>';
    $('ev').innerHTML = '';
    render();
    pollLog();
    pollEvents();
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    $('drawer').scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: window.matchMedia('(max-width: 1100px)').matches ? 'start' : 'nearest' });
  }

  // ---------- actions ----------

  async function doAction(id, kind) {
    if (kind === 'logs') return openLogs(id);
    if (kind === 'stop' && !askConfirm(`stop:${id}`)) return;
    try { await api('POST', `/api/apps/${id}/${kind}`, {}); } catch (e) { toast(e.message); }
    setTimeout(pollEvents, 600);
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act) doAction(b.dataset.id, b.dataset.act);
    else if (b.dataset.f) { filter = b.dataset.f; show('apps'); }
    else if (b.dataset.add) openForm(null);
  });
  $('q').addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase(); render(); });
  $('add').addEventListener('click', () => openForm(null));
  $('restartall').addEventListener('click', async () => {
    if (!askConfirm('all')) return;
    render();
    try { await api('POST', '/api/restart-all', {}); } catch (e) { toast(e.message); }
  });
  $('eo').addEventListener('click', () => { errOnly = !errOnly; $('eo').setAttribute('aria-pressed', errOnly); $('eo').classList.toggle('sel', errOnly); renderLog(); });
  $('follow').addEventListener('click', () => { follow = !follow; $('follow').setAttribute('aria-pressed', follow); $('follow').classList.toggle('sel', follow); renderLog(); });
  $('close').addEventListener('click', () => { sel = null; render(); });
  $('edit').addEventListener('click', () => { if (sel) openForm(sel); });
  $('log').addEventListener('scroll', () => {
    const el = $('log');
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
    if (follow !== atBottom) { follow = atBottom; $('follow').setAttribute('aria-pressed', follow); $('follow').classList.toggle('sel', follow); }
  });

  // ---------- add / edit form ----------

  const dlg = $('appdlg');
  function setForm(a) {
    $('f-name').value = a.name || '';
    $('f-dir').value = a.dir ? shortPath(a.dir) : '';
    $('f-run').value = a.run || '';
    $('f-link').value = a.link || '';
    const kind = a.health ? 'url' : a.port ? 'port' : 'none';
    $('f-hkind').value = kind;
    $('f-hval').value = a.health || (a.port ? String(a.port) : '');
    syncHealth();
    for (const r of document.querySelectorAll('input[name="restart"]')) r.checked = r.value === (a.restart || 'always');
    $('f-login').checked = a.start_at_login !== false;
    $('f-envfile').value = a.env_file || '';
    $('f-env').value = Object.entries(a.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
    $('f-login-shell').checked = !!a.login_shell;
  }
  function syncHealth() {
    const k = $('f-hkind').value;
    const v = $('f-hval');
    v.hidden = k === 'none';
    v.placeholder = k === 'url' ? 'http://localhost:3000/health' : '3000';
    v.inputMode = k === 'port' ? 'numeric' : 'url';
  }
  $('f-hkind').addEventListener('change', () => {
    if ($('f-hkind').value === 'url' && !$('f-hval').value && $('f-link').value) $('f-hval').value = $('f-link').value;
    syncHealth();
  });

  async function openForm(id) {
    editing = id;
    $('formerr').hidden = true;
    $('formtitle').textContent = id ? 'Edit app' : 'Add app';
    $('f-delete').hidden = !id;
    $('f-delete').textContent = 'Delete app';
    $('f-saveonly').hidden = !!id;
    $('f-save').textContent = id ? 'Save' : 'Save and start';
    if (id) {
      try { setForm(await api('GET', `/api/apps/${id}`)); } catch (e) { toast(e.message); return; }
      const a = S.apps.find((x) => x.id === id);
      if (a && LIVE.includes(a.state)) $('f-save').textContent = 'Save and restart';
    } else setForm({});
    dlg.showModal();
    $('f-name').focus();
  }

  function readForm() {
    const env = {};
    const bad = [];
    for (const line of $('f-env').value.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 1) { bad.push(t); continue; }
      env[t.slice(0, i).trim()] = t.slice(i + 1);
    }
    if (bad.length) throw new Error(`Environment variables must look like NAME=value (check: ${bad[0]})`);
    const kind = $('f-hkind').value;
    const hv = $('f-hval').value.trim();
    if (kind !== 'none' && !hv) throw new Error(kind === 'url' ? 'Enter the health check URL, or choose None' : 'Enter the port number, or choose None');
    return {
      name: $('f-name').value.trim(),
      dir: $('f-dir').value.trim(),
      run: $('f-run').value.trim(),
      link: $('f-link').value.trim(),
      health: kind === 'url' ? hv : '',
      port: kind === 'port' ? hv : '',
      restart: document.querySelector('input[name="restart"]:checked').value,
      start_at_login: $('f-login').checked,
      env_file: $('f-envfile').value.trim(),
      env,
      login_shell: $('f-login-shell').checked,
    };
  }

  async function save(start) {
    const err = $('formerr');
    err.hidden = true;
    let body;
    try {
      body = readForm();
      if (!body.name) throw new Error('Give the app a name');
      if (!body.dir) throw new Error('Enter the folder to run it in');
      if (!body.run) throw new Error('Enter the command that starts it');
    } catch (e) { err.textContent = e.message; err.hidden = false; return; }
    const btns = dlg.querySelectorAll('.formbtns .btn');
    btns.forEach((b) => { b.disabled = true; });
    try {
      if (editing) await api('PUT', `/api/apps/${editing}`, body);
      else {
        const r = await api('POST', '/api/apps', { ...body, start });
        sel = r.id; log.id = null; log.offset = null; log.lines = [];
      }
      dlg.close();
      setTimeout(() => { pollLog(); pollEvents(); }, 500);
    } catch (e) {
      err.textContent = e.message + (e.details ? `\n${e.details}` : '');
      err.hidden = false;
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  }
  $('appform').addEventListener('submit', (e) => { e.preventDefault(); save(true); });
  $('f-saveonly').addEventListener('click', () => save(false));
  $('f-cancel').addEventListener('click', () => dlg.close());
  $('f-delete').addEventListener('click', async () => {
    const b = $('f-delete');
    if (b.textContent !== 'Click again to delete') {
      b.textContent = 'Click again to delete';
      setTimeout(() => { b.textContent = 'Delete app'; }, 3500);
      return;
    }
    try {
      await api('DELETE', `/api/apps/${editing}`);
      if (sel === editing) sel = null;
      dlg.close();
    } catch (e) { $('formerr').textContent = e.message; $('formerr').hidden = false; }
  });

  // ---------- Mac health ----------

  // #mac in the address keeps the page open across reloads and makes Back work.
  const macPage = window.MacPage({ api, esc, fmtUp, mark, $ });
  function show(next) {
    const changed = view !== next;
    view = next;
    $('view-apps').hidden = view !== 'apps';
    $('view-mac').hidden = view !== 'mac';
    $('macnav').setAttribute('aria-pressed', view === 'mac');
    $('appsnav').setAttribute('aria-pressed', view === 'apps');
    if (view === 'mac') macPage.open(S && S.hub); else macPage.close();
    if (changed) {
      window.scrollTo(0, 0);
      const want = view === 'mac' ? '#mac' : '';
      if (location.hash !== want) history.pushState(null, '', want || location.pathname);
      if (view === 'apps') pollHistory();
    }
    render();
  }
  const fromAddress = () => show(location.hash === '#mac' ? 'mac' : 'apps');
  $('macbtn').addEventListener('click', () => show('mac'));
  $('appsnav').addEventListener('click', () => show('apps'));
  $('macnav').addEventListener('click', () => show('mac'));
  window.addEventListener('popstate', fromAddress);

  // ---------- theme ----------

  const themeBtn = $('theme-btn');
  const isDark = () => document.documentElement.dataset.theme === 'dark';
  const themeLabel = () => { themeBtn.title = `Switch to ${isDark() ? 'light' : 'dark'} mode`; themeBtn.setAttribute('aria-label', themeBtn.title); };
  themeBtn.addEventListener('click', () => window.setTheme(isDark() ? 'light' : 'dark'));
  new MutationObserver(themeLabel).observe(document.documentElement, { attributeFilter: ['data-theme'] });
  themeLabel();

  // ---------- live updates ----------

  function setOnline(v) { if (online !== v) { online = v; renderBanner(); } }
  function connect() {
    const es = new EventSource(`/api/stream?token=${encodeURIComponent(TOKEN)}`);
    es.addEventListener('state', (e) => {
      S = JSON.parse(e.data);
      S.recvAt = Date.now();
      macPage.setHub(S.hub);
      if (sel && !S.apps.some((a) => a.id === sel)) sel = null;
      setOnline(true);
      render();
      // Fetch the 24 hour strips again only when some app changed state.
      const now = S.apps.map((a) => `${a.id}:${a.state}:${a.pid}`).join();
      if (now !== seen) { seen = now; pollHistory(); }
    });
    es.addEventListener('error', () => setOnline(false));
  }

  // Tick uptimes between updates.
  setInterval(() => {
    if (!S) return;
    const dt = (Date.now() - S.recvAt) / 1000;
    for (const a of S.apps) {
      if (a.uptime == null || !a.pid) continue;
      const el = document.querySelector(`[data-up="${a.id}"]`);
      if (el && el.textContent !== '—') el.textContent = fmtUp(a.uptime + dt);
    }
  }, 1000);
  setInterval(() => { if (!document.hidden) pollHistory(); }, 60000);
  $('rows').addEventListener('pointerover', (e) => {
    const s = e.target.closest('.strip');
    const t = $('tip');
    t.hidden = !s;
    if (!s) return;
    const b = s.getBoundingClientRect();
    t.textContent = s.dataset.tip;
    t.style.left = `${Math.max(8, Math.min(b.left, window.innerWidth - t.offsetWidth - 8))}px`;
    t.style.top = `${b.bottom + 8}px`;
  });
  $('rows').addEventListener('pointerleave', () => { $('tip').hidden = true; });
  setInterval(pollLog, 1500);
  setInterval(pollEvents, 4000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { pollHistory(); pollLog(); pollEvents(); } });

  fromAddress();
  connect();
})();
