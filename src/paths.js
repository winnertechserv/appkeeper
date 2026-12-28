'use strict';
const os = require('os');
const path = require('path');

const isMac = process.platform === 'darwin';

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolvePaths(env = process.env) {
  const home = path.resolve(expandHome(env.APPKEEPER_HOME || path.join(os.homedir(), '.appkeeper')));
  return {
    home,
    config: path.resolve(expandHome(env.APPKEEPER_CONFIG || path.join(home, 'apps.yaml'))),
    settings: path.join(home, 'settings.json'),
    state: path.join(home, 'state.json'),
    events: path.join(home, 'events.jsonl'),
    // Plists for apps that should NOT start at login live here; launchd only
    // auto-loads ~/Library/LaunchAgents at login.
    privateAgents: path.join(home, 'agents'),
    launchAgents: expandHome(env.APPKEEPER_LAUNCH_AGENTS || path.join(os.homedir(), 'Library', 'LaunchAgents')),
    logs: path.resolve(expandHome(env.APPKEEPER_LOGS ||
      (isMac ? path.join(os.homedir(), 'Library', 'Logs', 'AppKeeper') : path.join(home, 'logs')))),
  };
}

module.exports = { isMac, expandHome, resolvePaths };
