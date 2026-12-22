# Remote Control (`/rc`) alongside CC-Router: design

Status: approved, implemented on `feat/remote-control`
Date: 2026-12-22

## Why

Claude Code turns Remote Control off while it runs through CC-Router. The user
wants to steer local sessions from the phone again without giving up the router
for everything else, and without weakening the setup.

## What blocks it today

Checked with Claude Code 2.1.355 on Windows.

| Blocker | Source | Evidence |
|---|---|---|
| `ANTHROPIC_BASE_URL` points at the router | `writeClaudeSettings()` | `claude doctor`, Remote Control docs |
| `ANTHROPIC_AUTH_TOKEN` replaces the claude.ai login | `writeClaudeSettings()` | with only the URL overridden, `claude auth status` still reports `oauth_token` |
| The claude.ai login has no refresh token left | most likely the router | see below |

`cc-router accounts login claude` signs in with Claude Code's own config
directory and then copies the tokens into `accounts.json`. Both programs now
hold the same refresh token. Refresh tokens rotate, so the first refresh by the
router makes Claude Code's copy worthless. This fits the state on the user's
machine, but it was derived from the code and not reproduced.

## Goals

- One command starts a Remote Control session. All other sessions keep using
  the router.
- `~/.claude/settings.json` is not touched, so a crash leaves nothing to undo.
- Adding or renewing a router account no longer breaks Claude Code's login.
- A conversation can move between a routed and a remote session.

## Non-goals

- Account pooling or failover inside a Remote Control session.
- OpenAI models inside a Remote Control session.
- A web interface of our own.

## Anti-goals

- Hiding the router from Claude Code so that the check passes.
- Opening a port, or handling Remote Control credentials in the router.

## Approaches

| | Trade-off |
|---|---|
| **A. Direct session per command (picked)** | Officially supported. One account per session, no failover. |
| B. Tailscale plus SSH into a routed terminal | Keeps the pool, but it is not `/rc` and has no Claude app. Needs no router change. |
| C. Intercept HTTPS to `api.anthropic.com` | Keeps the pool and `/rc`, but bypasses a deliberate check, exposes login traffic to the router and puts the accounts at risk. Rejected. |

## Design

### 1. New command `cc-router rc`

```text
cc-router rc [name] [--continue | --resume [id]] [<claude arguments>]
```

It starts Claude Code with settings that apply to this process only:

```text
claude --settings {"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com","ANTHROPIC_AUTH_TOKEN":""}}
       --remote-control [name] ...
```

- `--settings` outranks the user settings, so both router values lose. Both
  must be overridden. This was tested with `claude doctor` and
  `claude auth status`, also from a shell that carries the router variables.
- Both variables are also removed from the child environment.
- The terminal is handed over (`stdio: "inherit"`), Ctrl+C belongs to Claude
  Code, and its exit code is passed on.
- If the default model only exists in the router (it contains `/` or starts
  with `gpt-`), the session starts with Claude Code's own default model and
  says so. A model given on the command line wins.
- Unknown options go to Claude Code without `--`, because PowerShell removes a
  bare `--` before a script sees it. A second `--settings` is refused.
- It works without a running proxy and in client mode.
- It never adds a permission bypass.

### 2. Check before the start

Run `claude auth status` with the same override and read the JSON.

| Result | Behaviour |
|---|---|
| claude.ai login | start |
| not logged in | offer `claude auth login --claudeai`, then check again |
| another credential is active, such as `ANTHROPIC_API_KEY` | name it, explain how to remove it, exit 1 |
| output not readable | start anyway, Claude Code reports the reason itself |

The login prompt says to use the same account as in the Claude app on the phone.
Without a terminal the command does not ask, it prints the login command and
exits 1.

### 3. Separate logins for router accounts

`loginWithClaudeCli()` runs `claude auth login` with `CLAUDE_CONFIG_DIR` set to
a fresh private directory below `~/.cc-router/`, reads the tokens from there and
always deletes the directory, including after an error or a cancel. Leftovers
from a crash are removed at the next login.

- Applies to `accounts login claude`, `accounts reauth` and the setup wizard.
- The note "Claude Code on this machine is now logged in as this account" goes.
- **macOS keeps the current behaviour for now.** The Keychain entry depends on
  the config directory and its name has to be confirmed on a Mac first. Until
  then the command prints a warning.
- Importing an existing Claude Code login stays possible, but warns that `/rc`
  will stop working and recommends the browser sign-in.

### 4. Switching a conversation

- Routed to remote: exit, then `cc-router rc --continue` in the same folder.
- Remote to routed: exit, then `claude --continue`.

Both use the same session history because the config directory stays the same.

### 5. Security

- Remote Control only makes outbound HTTPS connections. No port is opened.
- The traffic goes straight to Anthropic. The router sees none of it.
- `cc-router rc` reads the login state, never the tokens.
- The docs recommend **Require trusted devices** in the claude.ai settings and
  advise against combining Remote Control with skipped permission checks.

### 6. Limits to document

- The session uses the limit of one account. If that account is also in the
  router, the regular usage refresh picks the consumption up.
- If the limit is reached, continue through the router with `claude --continue`.

## Files

| File | Change |
|---|---|
| `src/cli/cmd-rc.ts` | new command |
| `src/providers/anthropic/claude-direct.ts` | override, environment and login check, shared by the command and the login |
| `src/cli/index.ts` | registration and help text |
| `src/providers/anthropic/claude-cli.ts` | separate login directory |
| `src/utils/token-extractor.ts` | read credentials from a given directory |
| `src/cli/account-flows.ts` | messages and import warning |
| `docs/remote-control.md` | new page, linked from README and `docs/README.md` |
| `docs/oauth-tokens.md`, `docs/troubleshooting.md`, `docs/cli-reference.md`, `CHANGELOG.md` | updates |

New and changed text contains no em dashes.

## Tests

Automated, with injected `spawn` and `execFile`:

- arguments and environment of the started process, settings file unchanged
- every row of the login check, with and without a terminal
- model fallback, an explicit model wins
- `--continue`, `--resume` and arguments for Claude Code
- login directory is private and deleted after success, failure and cancel
- an existing Claude Code login is unchanged after `accounts login claude`
- macOS path keeps its behaviour and warns

By hand, because it needs a real login and a phone:

1. `cc-router rc`, connect from the phone, send a message, answer a permission prompt.
2. A second terminal with plain `claude` still goes through the router.
3. Switch a conversation in both directions, once after an OpenAI model was used.
4. Renew a router account, wait for a refresh, start `cc-router rc` again.

## Manual test results

Windows 11, Claude Code 2.1.355, 2026-12-22:

- `cc-router rc` connects, a message sent through Remote Control reaches the
  session, and Claude answers. Two sessions can be connected at the same time.
- A plain `claude` in another terminal keeps using the router meanwhile.

Still open: answering a permission prompt from the phone, switching a
conversation in both directions, renewing a router account and waiting for its
refresh, and everything on macOS.
