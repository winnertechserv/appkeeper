/* The Mac health page. app.js starts and stops it; it asks the hub for fresh numbers every 3 seconds while open. */
'use strict';
window.MacPage = ({ api, esc, fmtUp, mark, $ }) => {
  let timer = null;
  let data = null;
  let checks = null;
  let checksAt = 0;
  let hours = 1;
  let sort = 'mem';
  let hovering = false;
  let hub = null;

  const gib = (b) => `${(b / 1024 ** 3).toFixed(b < 100 * 1024 ** 3 ? 1 : 0)} GB`;
  const ram = (b) => (b >= 1024 ** 3 ? gib(b) : `${Math.round(b / 1024 ** 2)} MB`);
  const disk = (b) => (b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : `${Math.round(b / 1e9)} GB`);
  const rate = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB/s` : `${Math.round(b / 1000)} KB/s`);
  const pct = (n) => `${Math.round(n)}%`;
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const row = ([k, v, warn]) => `<div><dt>${esc(k)}</dt><dd>${warn ? mark('warn') : ''}${esc(v)}</dd></div>`;
  const state = (id, text, cls) => { $(id).innerHTML = mark(cls) + esc(text); $(id).className = `state ${cls}`; };
  // Inline style attributes are blocked by the page's CSP, so bars are SVG with plain width attributes.
  const bar = (value, cls = '') => `<svg class="bar ${cls}" aria-hidden="true"><rect class="bar-track" width="100%" height="100%" rx="4"/><rect class="bar-fill" width="${Math.max(0, Math.min(100, value))}%" height="100%" rx="4"/></svg>`;

  // ---------- sections ----------

  function memory(m) {
    $('m-mem').innerHTML = `<b>${gib(m.used)}</b> of ${Math.round(m.total / 1024 ** 3)} GB in use, ${pct((m.used / m.total) * 100)}`;
    const p = { 1: ['No pressure', 'ok'], 2: ['Getting tight', 'warn'], 4: ['Critically low', 'warn'] }[m.pressure];
    $('m-press').hidden = !p;
    if (p) state('m-press', p[0], p[1]);
    if (m.app == null) { $('m-split').innerHTML = ''; return; }
    const parts = [['app', 'Apps', m.app], ['wired', 'System', m.wired], ['comp', 'Compressed', m.compressed], ['cache', 'Cached files', m.cached], ['free', 'Free', m.free]];
    let x = 0;
    const rects = parts.map(([k, , v]) => { const w = (v / m.total) * 100; const r = `<rect class="seg-${k}" x="${x}%" width="${w}%" height="100%"/>`; x += w; return r; }).join('');
    $('m-split').innerHTML = `<svg class="split" aria-hidden="true">${rects}</svg><ul class="split-key">${parts.map(([k, n, v]) => `<li><svg class="key" viewBox="0 0 11 11" aria-hidden="true"><rect class="seg-${k}" width="11" height="11" rx="3"/></svg><span>${n}</span><b>${ram(v)}</b></li>`).join('')}</ul>` +
      `<p class="note">${m.swapUsed == null ? '' : `${ram(m.swapUsed)} of memory is parked on disk (swap). `}Cached files are given back when apps need room, so go by the pressure label, not the free number.</p>`;
  }

  function cpu(c, about) {
    $('m-cpu').innerHTML = `<b>${pct(c.pct)}</b> busy across ${about.cores} cores`;
    $('m-cores').classList.toggle('many', c.cores.length > 12); // no room for a number under each bar
    $('m-cores').innerHTML = c.cores.map((v, i) => `<li title="Core ${i + 1}: ${v}% busy"><span class="vbar"><svg aria-hidden="true"><rect class="bar-track" width="100%" height="100%" rx="4"/><rect class="bar-fill" y="${100 - v}%" width="100%" height="${v}%" rx="4"/></svg></span><b>${v}</b><span class="vh">% busy, core ${i + 1}</span></li>`).join('');
    $('m-load').innerHTML = `Load over 1, 5 and 15 minutes: <b>${c.load.map((n) => n.toFixed(1)).join(' / ')}</b>. Above ${about.cores} means work is waiting`;
  }

  function battery(b) {
    $('m-condition').hidden = !b || !b.condition;
    if (!b) { $('m-batt').innerHTML = 'This Mac has no battery'; $('m-battfigs').innerHTML = ''; return; }
    if (b.condition) state('m-condition', b.condition, /^(good|normal)$/i.test(b.condition) ? 'ok' : 'warn');
    $('m-batt').innerHTML = `<b>${b.maxCapacity == null ? '—' : pct(b.maxCapacity)}</b> of its original capacity`;
    const time = b.minutesLeft ? `${Math.floor(b.minutesLeft / 60)} h ${b.minutesLeft % 60} m ${b.state === 'Charging' ? 'to full' : 'left'}` : null;
    const facts = [['Charge now', b.percent == null ? '—' : pct(b.percent)], ['Status', b.state, b.ac === false], ['Charge cycles', b.cycles == null ? '—' : b.cycles]];
    if (time) facts.push(['Time', time]);
    else if (b.ac && b.chargerWatts) facts.push(['Charger', `${b.chargerWatts} W`]);
    $('m-battfigs').innerHTML = facts.map(row).join('');
  }

  function rest(d) {
    if (d.disk) {
      const used = (d.disk.used / d.disk.total) * 100;
      $('m-disk').innerHTML = `<div class="disk-line"><p class="figure"><b>${disk(d.disk.free)}</b> free</p><span>${disk(d.disk.used)} of ${disk(d.disk.total)} used</span></div>${bar(used)}`;
    } else $('m-disk').innerHTML = '<p class="muted">Disk space unknown.</p>';
    const facts = [];
    if (d.smart) facts.push(['Disk health check', /^verified$/i.test(d.smart) ? 'Passed' : d.smart, !/^(verified|not supported)$/i.test(d.smart)]);
    if (d.heat) facts.push(['Heat', d.heat.hot ? (d.heat.speedLimit ? `Hot, CPU held to ${d.heat.speedLimit}%` : 'Hot') : 'No warnings', d.heat.hot]);
    facts.push(['Downloading', d.net ? rate(d.net.down) : 'Measuring…'], ['Uploading', d.net ? rate(d.net.up) : 'Measuring…']);
    $('m-facts').innerHTML = facts.map(row).join('');
  }

  function top(d) {
    const list = d.top[sort];
    const max = Math.max(...list.map((a) => a[sort]), 1);
    $('m-top').innerHTML = list.map((a) => `<tr><th scope="row"><span class="t-name" title="${esc(a.name)}">${esc(a.name)}</span><small>${a.count === 1 ? '1 process' : `${a.count} processes`}</small></th><td class="t-bar">${bar((a[sort] / max) * 100)}</td><td>${ram(a.mem)}</td><td>${a.cpu.toFixed(1)}%</td></tr>`).join('');
    for (const b of document.querySelectorAll('[data-sort]')) b.setAttribute('aria-pressed', b.dataset.sort === sort);
  }

  // ---------- history ----------

  function points() {
    const from = Date.now() - hours * 3600000;
    const list = data.history.filter((p) => p[0] >= from);
    if (hours === 1) return list;
    const by = new Map(); // a day is drawn in 5-minute steps
    for (const p of list) { const t = Math.floor(p[0] / 300000) * 300000; const g = by.get(t) || [t, 0, 0, 0]; g[1] += p[1]; g[2] += p[2]; g[3]++; by.set(t, g); }
    return [...by.values()].map((g) => [g[0], g[1] / g[3], g[2] / g[3]]);
  }

  function chart(id, k, name) {
    const box = $(id);
    const W = Math.max(240, box.clientWidth); const H = 170; const L = 42; const R = 12; const T = 12; const B = 24;
    const end = Date.now(); const start = end - hours * 3600000;
    const x = (t) => L + ((Math.max(t, start) - start) / (end - start)) * (W - L - R);
    const y = (v) => T + (1 - v / 100) * (H - T - B);
    const pts = points();
    const step = hours === 1 ? 60000 : 300000;
    const runs = []; // a gap means AppKeeper wasn't running or the Mac slept
    pts.forEach((p, i) => { if (!i || p[0] - pts[i - 1][0] > step * 2.5) runs.push([]); runs[runs.length - 1].push(p); });
    const path = (r) => r.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)} ${y(p[k]).toFixed(1)}`).join('');
    const ticks = [0, 1, 2, 3, 4].map((i) => start + ((end - start) * i) / 4);
    const last = pts[pts.length - 1];
    box.innerHTML = `<svg class="chart" width="${W}" height="${H}" role="img" aria-label="${name}, last ${hours === 1 ? 'hour' : '24 hours'}${last ? `, now ${pct(last[k])}` : ''}">` +
      [0, 50, 100].map((v) => `<line class="${v ? 'grid' : 'axis'}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`).join('') +
      ticks.map((t, i) => (W < 380 && i % 2 ? '' : `<text class="tick" x="${x(t)}" y="${H - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${i === 4 ? 'Now' : clock(t)}</text>`)).join('') +
      runs.map((r) => (r.length > 1 ? `<path class="wash" d="${path(r)}L${x(r[r.length - 1][0])} ${y(0)}L${x(r[0][0])} ${y(0)}Z"/><path class="line" d="${path(r)}"/>` : '')).join('') +
      (last ? `<circle class="dot-end" cx="${x(last[0])}" cy="${y(last[k])}" r="4.5"/>` : '') +
      `<g class="cross" visibility="hidden"><line class="crosshair" y1="${T}" y2="${H - B}"/><circle class="dot-end" r="4.5"/></g></svg>`;
    const g = box.querySelector('.cross');
    box.onpointermove = (e) => {
      if (!pts.length) return;
      hovering = true;
      const px = e.clientX - box.getBoundingClientRect().left;
      const p = pts.reduce((a, b) => (Math.abs(x(b[0]) - px) < Math.abs(x(a[0]) - px) ? b : a));
      g.setAttribute('visibility', 'visible');
      g.firstChild.setAttribute('x1', x(p[0])); g.firstChild.setAttribute('x2', x(p[0]));
      g.lastChild.setAttribute('cx', x(p[0])); g.lastChild.setAttribute('cy', y(p[k]));
      const tip = $('tip');
      tip.innerHTML = `<b>${pct(p[k])}</b> ${name[0] === 'C' ? name : name.toLowerCase()}<br>${clock(p[0])}`;
      tip.hidden = false;
      const at = box.getBoundingClientRect();
      tip.style.left = `${Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, at.left + x(p[0]) - tip.offsetWidth / 2))}px`;
      tip.style.top = `${Math.max(8, at.top + y(p[k]) - tip.offsetHeight - 12)}px`;
    };
    box.onpointerleave = () => { hovering = false; g.setAttribute('visibility', 'hidden'); $('tip').hidden = true; };
  }

  function history() {
    if (hovering) return; // don't pull the chart out from under the pointer
    chart('m-hcpu', 1, 'CPU busy');
    chart('m-hmem', 2, 'Memory in use');
    const pts = points();
    $('m-hnote').hidden = data.history.length >= 10;
    const every = hours === 1 ? 5 : 60;
    const rows = new Map();
    for (const p of pts) { const t = Math.floor(p[0] / (every * 60000)) * every * 60000; const r = rows.get(t) || [0, 0, 0]; r[0] += p[1]; r[1] += p[2]; r[2]++; rows.set(t, r); }
    $('m-htable').innerHTML = [...rows].reverse().map(([t, r]) => `<tr><th scope="row">${clock(t)}</th><td>${pct(r[0] / r[2])}</td><td>${pct(r[1] / r[2])}</td></tr>`).join('');
    for (const b of document.querySelectorAll('[data-hours]')) b.setAttribute('aria-pressed', Number(b.dataset.hours) === hours);
  }

  // ---------- page ----------

  function render() {
    const tips = checks ? checks.filter((c) => c.level === 'warn' && !['disk', 'power'].includes(c.key)).length : 0;
    if (hub) {
      $('m-host').innerHTML = (tips ? `<button type="button" class="attn-link" data-tips="1">${mark('warn')}${tips} ${tips === 1 ? 'tip' : 'tips'} for staying up 24×7</button>` : '') +
        [`${hub.name}, up ${fmtUp(hub.macUptime)}`, data && data.about.chip, data && data.about.coreKinds, data && data.about.os].filter(Boolean).map((t) => `<span>${esc(t)}</span>`).join('');
    }
    if (!data) return;
    const n = data.issues.length;
    $('m-headline').textContent = !n ? 'Your Mac is healthy' : n === 1 ? 'One thing needs a look' : `${n} things need a look`;
    $('m-issues').innerHTML = data.issues.map((i) => `<li class="${i.level}">${mark(i.level)}<div><b>${esc(i.title)}</b><br><span>${esc(i.detail)}</span></div></li>`).join('');
    $('m-issues').hidden = !n;
    memory(data.mem); cpu(data.cpu, data.about); battery(data.battery); rest(data); top(data); history();
    $('m-body').hidden = false;
  }

  function renderChecks() {
    const word = { ok: 'OK', warn: 'Tip', bad: 'Problem', note: 'Note' };
    $('macitems').innerHTML = checks.map((it) => {
      const k = word[it.level] ? it.level : 'note';
      return `<div class="mi"><span class="${k === 'note' ? 'off' : k}">${mark(k)}<span class="vh">${word[k]}</span></span><div><b>${esc(it.title)}</b>${it.detail ? `<small>${esc(it.detail)}</small>` : ''}${it.fix ? `<code>${esc(it.fix)}</code>` : ''}</div></div>`;
    }).join('');
  }

  async function poll() {
    if (document.hidden) return;
    if (Date.now() - checksAt > 60000) {
      checksAt = Date.now();
      api('GET', '/api/mac?refresh=1').then((r) => { checks = r.items; renderChecks(); render(); }, () => { checksAt = 0; });
    }
    try {
      data = await api('GET', '/api/system');
      $('m-error').hidden = true;
      if (timer) render();
    } catch (e) {
      $('m-error').textContent = /not found/i.test(e.message) ? 'AppKeeper needs one restart before it can show live Mac numbers. Your apps keep running while it restarts.' : `Could not read the Mac’s numbers: ${e.message}`;
      $('m-error').hidden = false;
      $('m-headline').textContent = 'Mac health';
    }
  }

  $('view-mac').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !data) return;
    if (b.dataset.tips) { $('mh7').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); return; }
    if (b.dataset.hours) { hours = Number(b.dataset.hours); history(); }
    if (b.dataset.sort) { sort = b.dataset.sort; top(data); }
  });
  addEventListener('resize', () => { if (timer && data) history(); });
  document.addEventListener('visibilitychange', () => { if (timer) poll(); });

  return {
    open(h) { hub = h; if (timer) return; timer = setInterval(poll, 3000); render(); poll(); },
    close() { clearInterval(timer); timer = null; hovering = false; $('tip').hidden = true; },
    setHub(h) { hub = h; },
  };
};
