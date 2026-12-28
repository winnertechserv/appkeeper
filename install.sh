#!/bin/bash
# Installs AppKeeper as a LaunchAgent so the dashboard runs at every login.
# Run it from Terminal (not from an IDE) so it captures your normal PATH.
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname)" != "Darwin" ]]; then
  echo "AppKeeper's installer is for macOS. To try it elsewhere: npm run dev"
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ is needed. Install it with:  brew install node"
  exit 1
fi

chmod +x bin/appkeeper.js
exec node bin/appkeeper.js install
