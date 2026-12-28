'use strict';

// Single-quote a string for zsh/sh.
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The shell line each app runs:  cd <dir> && [load env file] && exec <run>
// `exec` replaces the shell so signals reach the real process, but only when
// the command is a single command (no && ; | etc).
function buildScript(app) {
  const parts = [`cd ${shq(app.dir)}`];
  if (app.env_file) parts.push(`set -a`, `. ${shq(app.env_file.startsWith('/') ? app.env_file : './' + app.env_file)}`, `set +a`);
  const simple = !/[;&|\n]/.test(app.run);
  parts.push(simple ? `exec ${app.run}` : app.run);
  return parts.join(' && ');
}

function buildEnv(app, settings) {
  return {
    PATH: settings.path,
    LANG: settings.lang || 'en_US.UTF-8',
    // Python block-buffers output to files; without this logs show up late.
    PYTHONUNBUFFERED: '1',
    APPKEEPER_APP_ID: app.id,
    ...app.env,
  };
}

module.exports = { shq, buildScript, buildEnv };
