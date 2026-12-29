# AppKeeper

A small always-on dashboard for the apps you want running 24×7 on your Mac: the side
project, the bot, the home server. See every app's status, open its page, and **Start**,
**Stop**, **Restart** or read its **Logs**. If an app crashes or stops answering, it is
started again without you.

**[See AppKeeper in action →](https://iamabhinav.web.app/appkeeper)** Crash a pretend app
in your browser and watch it come back.

![The Apps page: four sample apps running, each with its last 24 hours, CPU and memory](docs/apps.webp)

macOS's own service manager, **launchd**, does the keeping-alive. Every app
becomes its own LaunchAgent, so apps keep running even if AppKeeper itself is
restarting, and they come back when you log in after a restart.

- No dependencies: Node 18+ and the tools that ship with macOS.
- Works with any command: `npm run start`, `python3 app.py`, `./run.sh`…
- Health checks: if an app stops answering its URL or port 3 times, it is restarted.
- Crash-loop protection: 5 crashes in 10 minutes pauses restarts and notifies you.
- Live logs, an event history, CPU / memory / uptime per app.
- A Mac health page: memory, CPU, battery, storage, heat and network, 24 hours of CPU
  and memory history, what is using them, and checks for sleep, login and update settings.

![The Mac health page: memory, CPU and history, with sample figures](docs/mac-health.webp)

## Quick start

You need a Mac and [Node.js](https://nodejs.org) 18 or newer. Check with `node -v`; if it
is missing, install it from nodejs.org or with `brew install node`. There is no
`npm install` step, because AppKeeper has no dependencies.

Run these in Terminal:

```bash
mkdir -p ~/code && cd ~/code
git clone https://github.com/winnertechserv/appkeeper.git
cd appkeeper
./install.sh
```

The dashboard opens at **http://localhost:7777** with one demo app. Press **Add app** to
add your own: give it a name, its folder, and the command you normally type to run it.

Two things to know:

- Keep AppKeeper and your apps out of `~/Desktop`, `~/Documents` and `~/Downloads`. macOS
  blocks background apps from reading those folders, and the installer stops if it is in one.
- Use Terminal, not an IDE. The installer saves your Terminal's `PATH`, so your apps can
  find `npm`, `node`, `python3` and friends the same way you do.

The installer:

1. creates `~/.appkeeper/` with `apps.yaml` (one demo app) and `settings.json`,
2. installs the hub as a LaunchAgent (`~/Library/LaunchAgents/com.appkeeper.hub.plist`)
   that starts at every login and restarts itself if it ever stops,
3. opens the dashboard.

Safari → File → **Add to Dock** turns the dashboard into a Dock app.

### Try it without installing

This runs AppKeeper in the current terminal only, on another port and with its data in a
throwaway folder. Nothing is added to your login items. It also works on Linux, without the
Mac-only features.

```bash
APPKEEPER_HOME=/tmp/appkeeper-try APPKEEPER_LOGS=/tmp/appkeeper-try/logs APPKEEPER_PORT=7778 npm run dev
```

Open http://localhost:7778 and press **Add app**. Press Ctrl+C to stop it and any apps it started.

### Update

```bash
cd ~/code/appkeeper
git pull
./install.sh
```

Your apps and settings are kept, and your running apps are not restarted.

### Uninstall

```bash
cd ~/code/appkeeper
node bin/appkeeper.js uninstall --apps
```

This removes the dashboard and stops the apps it was running. Leave out `--apps` to keep
those apps running under launchd. Your own app folders are never touched. Settings and logs
stay in `~/.appkeeper` and `~/Library/Logs/AppKeeper`; delete those folders if you don't
want them.

### If something goes wrong

| Problem | What to do |
|---|---|
| The dashboard doesn't open | `node bin/appkeeper.js logs hub` shows AppKeeper's own log |
| Port 7777 is taken | Set `"port"` in `~/.appkeeper/settings.json`, then run `./install.sh` again |
| An app says its port is in use | Something else is using it. Stop that, or change the app's port |
| "command not found" in an app's log | Run `./install.sh` again from a Terminal where the command works |
| Apps stop when the Mac sleeps | `node bin/appkeeper.js doctor` shows which settings to change |

### Check launchd on your Mac

To check that launchd behaves as expected on your Mac before or after installing
(about 30 seconds; it uses a throwaway `sleep` job and cleans up after itself):

```bash
npm run test:mac
```

## Add your apps

Use **Add app** in the dashboard, or edit `~/.appkeeper/apps.yaml` (changes are
picked up within a few seconds):

```yaml
apps:
  - id: my-web
    name: My Next.js site
    dir: ~/code/my-web
    run: npm run start
    link: http://localhost:3000
    health: http://localhost:3000   # or: port: 3000
    env_file: .env.local

  - id: tracker
    name: Price tracker
    dir: ~/code/tracker
    run: .venv/bin/python tracker.py
    restart: on-crash
```

| Setting | Meaning | Default |
|---|---|---|
| `id` | lowercase letters, numbers, dashes; names the log file | required |
| `name` | what the dashboard shows | the id |
| `dir` | folder the command runs in | required |
| `run` | the command, as you'd type it in Terminal | required |
| `link` | page to open from the dashboard | none |
| `health` | URL that should answer with a status below 400 | none |
| `port` | port that should accept connections (instead of `health`) | none |
| `restart` | `always`, `on-crash` (only after a non-zero exit) or `never` | `always` |
| `start_at_login` | start when you log in, i.e. after a restart | `true` |
| `env_file` | file loaded by the shell before the command (`set -a; . file`), so quote values with spaces | none |
| `env` | extra variables, one `NAME: value` per line | none |
| `login_shell` | run through `zsh -l` so `~/.zprofile` is loaded | `false` |
| `health_grace` | seconds to wait after a start before health failures count | `30` |

For Python, use the virtualenv's interpreter directly (`.venv/bin/python app.py`).
`PYTHONUNBUFFERED=1` is set for every app so Python logs appear right away.

Put variables under `env`, not in front of the command: `run: PORT=4000 npm start` fails with
"exited with code 127". Use `run: npm start` with this instead:

```yaml
    env:
      PORT: 4000
```

## What the buttons do

| Button | What runs | Result |
|---|---|---|
| Start | `launchctl enable` + `launchctl bootstrap` | Running now, and at every login if "Start at login" is on |
| Stop | `launchctl bootout` + `launchctl disable` | Stops the app and its child processes. Stays stopped after a restart until you press Start |
| Restart | `launchctl kickstart -k` | Kill and relaunch in one step (reloads the plist if settings changed) |
| Logs | reads `~/Library/Logs/AppKeeper/<id>.log` | Last 500 lines, then follows live |

Automatic behaviour:

- **Crash** → launchd relaunches it (at most once every 10 s).
- **Not answering** its health check 3 checks in a row (15 s apart) → AppKeeper restarts it.
- **5 restarts in 10 minutes** → crash loop: restarts pause, you get a macOS notification,
  and **Try again** starts it fresh. A Mac restart also gives it a fresh try.

## Keeping a Mac up 24×7

```bash
sudo pmset -c sleep 0      # never sleep while on the charger
pmset -g                   # check: "sleep 0"
```

- AppKeeper also holds a no-sleep lock (`caffeinate -i -s`) while it runs. Turn this
  off with `"preventSleep": false` in `~/.appkeeper/settings.json`.
- **Automatic login** (System Settings → Users & Groups) makes apps come back after a
  power cut or update restart. macOS doesn't allow it with FileVault on; then apps
  start once you log in.
- Turn off **Install macOS updates** (System Settings → General → Software Update →
  Automatic updates) so the Mac doesn't restart itself at night.
- Laptops: keep the charger connected and the lid open, or closed only with an
  external display attached.
- macOS may show "Background Items Added". Keep the items allowed in System Settings →
  General → Login Items & Extensions.
- Keep app code out of `~/Desktop`, `~/Documents` and `~/Downloads`: macOS blocks
  background processes from reading those folders.

`appkeeper doctor` (or **Mac health** in the dashboard) checks all of this.

CPU and memory are sampled every 10 seconds while AppKeeper runs. One average per minute
is kept for 24 hours in `~/.appkeeper/mac-history.json`; nothing leaves the Mac.

## Command line

```text
node bin/appkeeper.js <command>      (or `npm link` once, then: appkeeper <command>)

  install            Install and start the dashboard (runs at every login)
  uninstall [--apps] Remove the dashboard (--apps also stops and removes your apps)
  open               Open the dashboard
  status             List apps and their state
  start|stop|restart <id>
  logs <id> [-f]     Show an app's log ("hub" for AppKeeper's own log)
  doctor             Check this Mac's 24x7 settings
  run                Run the hub in this terminal (development)
```

## Files

| Path | What |
|---|---|
| `~/.appkeeper/apps.yaml` | your apps |
| `~/.appkeeper/settings.json` | port, saved `PATH`, access token, crash-loop limits |
| `~/.appkeeper/state.json`, `events.jsonl` | what AppKeeper intends for each app, and history |
| `~/.appkeeper/agents/` | plists for apps with "Start at login" off |
| `~/Library/LaunchAgents/com.appkeeper.*.plist` | plists for apps that start at login, and the hub |
| `~/Library/Logs/AppKeeper/` | one log per app plus `hub.log`; rotated at 10 MB, 5 kept |

## Security

The dashboard can start commands, so it is locked down:

- it listens on `127.0.0.1` only, never on your network;
- every API call needs a random token that only the dashboard page receives;
- requests whose `Host` is not `localhost` are refused (blocks DNS-rebinding), and
  cross-site `POST`s are refused by checking `Origin` and requiring JSON;
- only commands from `apps.yaml` are ever run.

Secrets: prefer `env_file` (read by the shell at start) over `env:` entries, which are
written into the app's plist.

## Development

```bash
npm test          # unit + integration tests (launchd is simulated)
npm run dev       # run the hub with the "dev" backend (works on Linux)
npm run test:mac  # real launchd check, macOS only
```

The `dev` backend runs apps as child processes with the same restart rules as
launchd, so the dashboard can be built and tested anywhere. Apps stop when the hub
stops, so it is not for 24×7 use.

Layout: `src/server.js` (HTTP + live updates), `src/hub.js` (status, health checks,
crash loops, actions), `src/backends/launchd.js` (plists and `launchctl`),
`src/backends/dev.js`, `src/config.js` + `src/yaml.js` (apps.yaml), `web/` (the page).

## Contributing

Bug reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and report
security problems privately as [SECURITY.md](SECURITY.md) describes.

## License

[MIT](LICENSE). AppKeeper isn't affiliated with Apple. Mac, macOS and Safari are trademarks of Apple Inc.
