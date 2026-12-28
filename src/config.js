'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const yaml = require('./yaml');
const { expandHome } = require('./paths');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const RESTART = ['always', 'on-crash', 'never'];
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROTECTED_DIRS = ['Desktop', 'Documents', 'Downloads'];

function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

// ---------- settings.json (machine-managed) ----------

function defaultSettings(env = process.env) {
  return {
    port: 7777,
    path: env.PATH || '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    lang: env.LANG || 'en_US.UTF-8',
    preventSleep: true,
    healthIntervalSec: 15,
    crashLoop: { count: 5, windowMin: 10 },
    token: crypto.randomBytes(24).toString('hex'),
  };
}

function loadSettings(paths, env = process.env) {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(paths.settings, 'utf8')); } catch { /* first run */ }
  const merged = { ...defaultSettings(env), ...s };
  merged.crashLoop = { ...defaultSettings(env).crashLoop, ...(s.crashLoop || {}) };
  if (env.APPKEEPER_PORT) merged.port = Number(env.APPKEEPER_PORT);
  if (JSON.stringify(merged) !== JSON.stringify(s)) writeAtomic(paths.settings, JSON.stringify(merged, null, 2) + '\n', 0o600);
  return merged;
}

// ---------- apps.yaml ----------

function slugify(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'app';
}

function portFromUrl(u) {
  try {
    const url = new URL(u);
    if (!['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(url.hostname)) return null;
    return Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  } catch { return null; }
}

// Turn one raw entry into a clean app object. Returns { app, errors, warnings }.
function normalizeApp(raw, index) {
  const errors = [];
  const warnings = [];
  const where = raw && raw.id ? `app "${raw.id}"` : `app #${index + 1}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { app: null, errors: [`${where}: must be a block of "key: value" lines`], warnings };
  }
  const known = ['id', 'name', 'dir', 'run', 'link', 'health', 'port', 'restart', 'start_at_login', 'env', 'env_file', 'login_shell', 'health_grace'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) warnings.push(`${where}: unknown setting "${k}" is ignored`);

  const app = {
    id: raw.id == null ? '' : String(raw.id),
    name: raw.name == null ? String(raw.id || '') : String(raw.name),
    dir: raw.dir == null ? '' : expandHome(String(raw.dir)),
    run: raw.run == null ? '' : String(raw.run).trim(),
    link: raw.link ? String(raw.link) : '',
    health: raw.health ? String(raw.health) : '',
    port: raw.port == null || raw.port === '' ? null : Number(raw.port),
    restart: raw.restart == null ? 'always' : String(raw.restart),
    start_at_login: raw.start_at_login == null ? true : raw.start_at_login === true,
    env: {},
    env_file: raw.env_file ? String(raw.env_file) : '',
    login_shell: raw.login_shell === true,
    health_grace: raw.health_grace == null ? 30 : Number(raw.health_grace),
  };

  if (!ID_RE.test(app.id)) errors.push(`${where}: id must be lowercase letters, numbers and dashes (got "${app.id}")`);
  if (!app.run) errors.push(`${where}: "run" (the command to start it) is required`);
  if (!app.dir) errors.push(`${where}: "dir" (the folder to run it in) is required`);
  else if (!path.isAbsolute(app.dir)) errors.push(`${where}: "dir" must be a full path like ~/code/myapp`);
  if (!RESTART.includes(app.restart)) errors.push(`${where}: restart must be one of ${RESTART.join(', ')}`);
  for (const k of ['link', 'health']) {
    if (app[k] && !/^https?:\/\/[^\s]+$/.test(app[k])) errors.push(`${where}: ${k} must start with http:// or https://`);
  }
  if (app.port != null && !(Number.isInteger(app.port) && app.port > 0 && app.port < 65536)) errors.push(`${where}: port must be a number from 1 to 65535`);
  if (!(app.health_grace >= 0 && app.health_grace <= 3600)) errors.push(`${where}: health_grace must be 0 to 3600 seconds`);
  if (raw.start_at_login != null && typeof raw.start_at_login !== 'boolean') errors.push(`${where}: start_at_login must be true or false`);
  if (raw.env != null) {
    if (typeof raw.env !== 'object' || Array.isArray(raw.env)) errors.push(`${where}: env must be a block of NAME: value lines`);
    else for (const [k, v] of Object.entries(raw.env)) {
      if (!ENV_KEY_RE.test(k)) errors.push(`${where}: "${k}" is not a valid environment variable name`);
      else app.env[k] = v == null ? '' : String(v);
    }
  }

  if (app.dir && path.isAbsolute(app.dir)) {
    if (!fs.existsSync(app.dir)) warnings.push(`Folder ${app.dir} does not exist`);
    const rel = path.relative(os.homedir(), app.dir).split(path.sep)[0];
    if (process.platform === 'darwin' && PROTECTED_DIRS.includes(rel)) {
      warnings.push(`macOS blocks background apps from reading ~/${rel}. Move it (for example to ~/code) or give zsh Full Disk Access`);
    }
  }
  app.checkPort = app.port || portFromUrl(app.health) || portFromUrl(app.link) || null;
  return { app: errors.length ? null : app, errors, warnings };
}

function parseApps(text) {
  const doc = yaml.parse(text);
  const list = Array.isArray(doc) ? doc : (doc && doc.apps) || [];
  if (!Array.isArray(list)) throw new Error('apps.yaml must contain "apps:" followed by a list of apps');
  const apps = [];
  const errors = [];
  const warnings = {};
  const seen = new Set();
  list.forEach((raw, i) => {
    const r = normalizeApp(raw, i);
    errors.push(...r.errors);
    if (r.app) {
      if (seen.has(r.app.id)) { errors.push(`app "${r.app.id}": id is used twice`); return; }
      seen.add(r.app.id);
      apps.push(r.app);
      warnings[r.app.id] = r.warnings;
    }
  });
  return { apps, errors, warnings };
}

function loadApps(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { apps: [], errors: [], warnings: {}, text: '' };
    throw e;
  }
  const r = parseApps(text);
  return { ...r, text };
}

// Back to the YAML shape: drop defaults so the file stays short.
function toRaw(app) {
  const o = { id: app.id, name: app.name, dir: app.dir.replace(os.homedir(), '~'), run: app.run };
  if (app.link) o.link = app.link;
  if (app.health) o.health = app.health;
  if (app.port) o.port = app.port;
  o.restart = app.restart;
  o.start_at_login = app.start_at_login;
  if (app.env_file) o.env_file = app.env_file;
  if (app.env && Object.keys(app.env).length) o.env = app.env;
  if (app.login_shell) o.login_shell = true;
  if (app.health_grace != null && app.health_grace !== 30) o.health_grace = app.health_grace;
  return o;
}

const HEADER = `# AppKeeper apps. Edit by hand or from the dashboard (saving from the
# dashboard rewrites this file and drops comments).
# Each app: id, name, dir, run, and optionally link, health (URL) or port,
# restart (always | on-crash | never), start_at_login, env, env_file.
`;

function saveApps(file, apps) {
  const text = HEADER + yaml.stringify({ apps: apps.map(toRaw) });
  writeAtomic(file, text);
  return text;
}

module.exports = { loadSettings, loadApps, parseApps, saveApps, normalizeApp, toRaw, slugify, portFromUrl, writeAtomic, ID_RE };
