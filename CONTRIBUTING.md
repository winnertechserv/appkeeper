# Contributing to AppKeeper

Bug reports, fixes and ideas are welcome. For anything large, open an issue first so we can agree
on the approach before you spend time on it.

## Get set up

You need Node.js 18.17 or newer. There is nothing to install.

```bash
git clone https://github.com/<your-username>/appkeeper.git   # your fork
cd appkeeper
npm test
```

Run a separate copy that leaves your real AppKeeper and login items alone:

```bash
APPKEEPER_HOME=/tmp/appkeeper-try APPKEEPER_LOGS=/tmp/appkeeper-try/logs APPKEEPER_PORT=7778 npm run dev
```

Then open http://localhost:7778. The README's Development section explains how the code is laid out.

## Ground rules

- **No dependencies.** Use Node's standard library and the tools that ship with macOS.
- **Keep the dashboard locked down.** It can start commands, so it must stay on `127.0.0.1` and keep
  its token, `Host` and `Origin` checks. Changes to these need a test.
- **Nothing leaves the Mac.** No telemetry and no outside scripts or fonts.
- **Nothing personal in the repository:** no real app lists, logs, tokens or home folder paths.

## Send a pull request

1. Make a branch in your fork and keep the change to one topic.
2. Add a test when behaviour changes. Tests are in `test/` and use `node:test`.
3. Run `npm test`. If you changed `src/backends/launchd.js`, also run `npm run test:mac` on a Mac.
4. Open the pull request and say what changed, why, and how you checked it.

By contributing, you agree that your work is released under this project's [MIT License](LICENSE), and
you confirm that you have the right to submit it. If you include someone else's code, say where it is
from and keep its license notice.

Please follow the [code of conduct](CODE_OF_CONDUCT.md). Report security problems
[privately](SECURITY.md), not in an issue.
