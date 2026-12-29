# Security

AppKeeper can start commands on your Mac, so please report security problems privately.

**Don't open a public issue.** Use [GitHub's private form](https://github.com/winnertechserv/appkeeper/security/advisories/new)
and say what you did, what happened and what you expected. Remove your own tokens and paths first.

Fixes go into the latest version on `main`. Older versions aren't patched.

## What counts

- Reaching the dashboard or its API from another device or website
- Getting around the token, `Host` or `Origin` checks
- Running a command that isn't in `apps.yaml`
- Leaking the access token or an app's secrets

Someone who can already run commands as you on your Mac can also change `apps.yaml`. That is expected.
