# Status dashboard

```bash
cc-router status
```

![CC-Router dashboard](../assets/dashboard.png)

Press `q` to quit. The view refreshes every 2 seconds.

The dashboard is also a control surface. In local mode it controls the local
proxy; in client mode it controls the remote CC-Router configured by
`cc-router client connect`.

## Reading the screen

### Header

`CC-Router · <mode> · up <uptime> · <n> req <n> err · cache <n>% hit (<label>)`

The cache badge is the fleet-wide prompt-cache hit rate: cached input tokens as
a share of all input tokens. It is the single number that tells you whether
session affinity is doing its job:

| Hit rate | Label | Reading |
|---|---|---|
| ≥ 70% | `healthy` | Conversations are staying on their accounts |
| 30–69% | `fair` | Some churn (failover, restarts, or lots of new sessions) |
| < 30% | `poor` | Little cache reuse; see [Session routing](session-routing.md) |

The badge is hidden until the router has seen some token usage.

### OPERATIONS

Base URL, whether proxy auth is set (`auth open` / `auth protected`), per-provider
healthy/total counts, cross-route readiness, and which CLIs are currently pointed
at the router. Grok appears here with its own count because it is tracked but
never routed (see [Grok / xAI](grok.md)).

### REMOTE CONTROL

Only shown while a Claude Code session on this computer is connected to
[Remote Control](remote-control.md). Each session has a row with its name,
folder, state, the last message and how long it has been running. These sessions
bypass the router, so their requests do not appear under TOTALS or RECENT
ACTIVITY.

Press `Tab` to focus the panel and `↑` / `↓` to pick a session. Its details open
below the rows:

| Line | Meaning |
|---|---|
| Last message | When a person last wrote, and from where: `phone/browser` (through Remote Control) or `this computer`. `iPhone/iPad`, `Android`, `browser` or `desktop app` if Claude Code recorded which one. Without a place if it recorded nothing |
| Account | The claude.ai account, if it is the one Claude Code is signed in with |
| Model | Model and size of the conversation as of the last answer |
| Permissions | Permission mode, such as `default` or `auto` |
| Folder | Working directory and git branch |
| Open | Link to the session on claude.ai |

A line is left out while its value is unknown. Claude Code 2.1.355 does not
record which kind of device wrote to a session in a terminal, so expect
`phone/browser` there. It never records the model of the phone, or which devices
are connected right now.

The dashboard reads this from the files Claude Code keeps in `~/.claude`, and it
never shows the text of a message. Their format is undocumented; if it changes,
lines or the whole panel stay hidden. `cc-router status --json` leaves the
sessions out, because its output ends up in bug reports.

### ACCOUNTS

Accounts are grouped by provider. Claude and ChatGPT rows carry routing and usage
data; Grok rows are an overview only.

| Column | Meaning |
|---|---|
| status dot | `●` green healthy · `●` red unhealthy · `◌` yellow busy or in an account-wide cooldown (see below) · `⊘` red rate-limited · `⊘` grey disabled (row dimmed) |
| `req` | Requests served by this account |
| `s·n` | Bound sessions, and (when any are in flight) `sessions·in-flight` |
| `5h` / `7d` | Utilisation of the 5-hour and 7-day windows |
| `note` | Model-scoped allowance state, e.g. `Fable 23%`, plus `extra off` when paid extra exists but cannot be spent |
| `↻5h` / `↻7d` | Time until each window resets |
| `rst` | Banked usage-limit resets (ChatGPT credits, Claude resets; `-` when unknown or ineligible) |

Account IDs are truncated to 22 characters in this column. In a terminal narrower
than 96 columns the `s·n`, `↻7d` and `rst` columns are left out, IDs are cut to
18 characters, and the footer shows a short key list.

With ACCOUNTS focused, the selected account lists its dynamic rows below it:
one per model-scoped allowance (Claude) or named usage bucket (ChatGPT) with its
utilisation and reset time, paid-extra state, whether the usage snapshot is
fresh, stale or unavailable, and any global, requested-model or bucket cooldown
with the time it ends. **A stale row is shown as unknown rather than as
authoritative available capacity.** An account in a global cooldown, which the
router skips for every model, has a yellow `◌` dot, selected or not, and its
`↻5h` cell shows the time left on that cooldown in yellow instead of the 5-hour
reset. A requested-model or bucket cooldown can last days while the account
still serves other models, so it leaves the dot and the 5-hour reset alone and
shows only in the selected account's rows. A group
header that counts accounts with a full 7-day window also says when the first
of them resets, e.g. `2 7d full · next ↻1d4h`.

### TOTALS

Request, error and refresh counts, the same cache badge, and a token breakdown:

`input <total> (cached <n> + new <n> + uncached <n>) · output <n> · total <n>`

`cached` is cache reads, `new` is cache *writes* (tokens paid for once to create
the cache entry), and `uncached` never touched the cache. A healthy long session
grows `cached` while `new` stays flat.

### RECENT ACTIVITY

One line per request: time, client (`cli` for Claude Code, `cdx` for Codex),
account, method and path, status, duration, then `↑<n>%` (that request's own
cache hit rate) and `<n>↑ <n>↓` input/output tokens. The trailing word is the
routing decision: `sticky`, `new-session`, `failover`, `unscoped`, or a
`no-eligible:*` local response.

Rows whose path column reads `route` are router events rather than proxied
requests (a cooldown expiring, for example). They carry no client tag, status or
token counts.

## Keybindings

With **ACCOUNTS** focused, the selected account's detail line shows its email,
personal/workspace type, workspace name, and plan when available. Claude accounts
can also show subscription status and a **Since** date. This is the subscription's
creation date, not the start of its current billing period.

Metadata is cached in memory and refreshed in the background. **R** requests an
immediate refresh alongside usage and credentials, for the selected account
alone when ACCOUNTS is focused, for the whole pool otherwise. Failed lookups
retain the last successful data with a stale marker; an initial lookup may show
unavailable.
Billing interval is not supported. Missing renewal dates are not guessed from
token expiry or usage resets. Stored Grok accounts currently supply plan metadata only.

Identity metadata is retrieved through the authenticated account endpoint, never
through health responses or telemetry. It is not written to `accounts.json`.

Focus moves between the panels (logs, Remote Control, accounts and models), and
some keys depend on which has focus.

| Key | Action |
|---|---|
| `Tab` | Cycle focus: logs → Remote Control → accounts → models (skips logs in compact view, and Remote Control without a connected session) |
| `↑` / `↓` | Move the selection within the focused panel |
| `Esc` | Return to logs, or quit if logs already has focus |
| `q` | Quit |
| `z` | Compact view: hides TOTALS and RECENT ACTIVITY so more accounts fit |
| `R` | Reload usage and credentials for the selected account when ACCOUNTS is focused; otherwise reload every account, metadata and models |
| `m` | Load discovered provider models |
| `n` | Add an account (Esc or Ctrl-C at any prompt returns to the dashboard) |
| `c` | Toggle Claude Code routing, or set the Claude default when MODELS is focused |
| `x` | Toggle Codex CLI routing (proxy stays up) |

With **ACCOUNTS** focused:

| Key | Action |
|---|---|
| `e` | Enable/disable the selected account |
| `a` / `o` / `g` | Enable/disable *every* Claude / ChatGPT / Grok account at once; disabling asks for `y`/`n` first |
| `w` / `s` | Set the selected account's 7-day / 5-hour cap |
| `d` | Delete the selected account |
| `l` | Re-authenticate the selected account (Claude or ChatGPT): the dashboard hands over to the sign-in flow and returns afterwards |
| `Ctrl+R` | Redeem one banked usage-limit reset (ChatGPT and Claude accounts) |

With **MODELS** focused:

| Key | Action |
|---|---|
| `r` | Refresh the discovered model list |
| `c` | Set the selected model as the Claude default |
| `o` | Set the selected `openai/*` model as the OpenAI default |

Grok accounts accept none of the account actions. `e`, `w`, `s`, `d` and `l` each
explain why instead of acting: Grok is read-only here, caps do not apply to a
provider that is never routed, and the credentials live in `~/.grok`, so adding
or removing one means `grok login` / `grok logout`. `l` says the same: re-sign in
with `grok login`, then import the result with `cc-router accounts add grok`.

## Redeeming a usage reset

Press `Tab` to focus accounts, select the account with the arrow keys, then press
`Ctrl+R` and confirm with `y` (`n` or `Esc` cancels). The `rst` column shows
banked resets. Accounts with zero or unknown credits cannot start a new
redemption.

> **This spends a real reset credit.** It is not the same as refreshing usage
> with uppercase `R`.

Press **Control + R**, not Command + R or Shift + R. This uses the standard
terminal Ctrl+R sequence and does not require a custom Meta/Option key mapping.

Redemption targets only that account and refreshes its usage afterwards. If the
network outcome is unknown, keep the dashboard open and retry the shortcut: it
reuses the same redemption ID instead of spending another credit. Those retry IDs
are held for the current dashboard session only. After restarting it, inspect
usage before requesting another reset. A successful redemption with a failed
usage refresh is reported separately.

Confirmed resets plus fresh usage clear only superseded quota cooldowns. Overload
holds, unreported or exhausted limits, and newer quota signals are preserved.

Claude Pro, Max and Team accounts can hold resets granted by Anthropic (for
example the Opus 5.5 launch reset). A reset refills the windows it names (the
confirmation lists them, with the count left and the use-by date) and does not
move your weekly reset day. Some resets can be used at any time; others only
while the account is at a limit, and the dashboard says so instead of sending the
request. Status comes from the same usage poll as the `5h`/`7d` columns: a new
redemption needs a fresh poll, so if `Ctrl+R` says the status is out of date,
press `R` first. The router spends only the offer you confirmed: if the reset
changed in between, it sends nothing and asks you to confirm again. A reset
that refills limits cc-router cannot name is shown as "+ other limits"; one
that refills none it can name is not offered until cc-router is updated. If `rst` shows `-` and `Ctrl+R` reports an old Claude Code
version, update cc-router.

A Claude retry after an unknown outcome is matched to the exact reset it first
targeted. While such an attempt is unresolved, the router will not start a new
one on that account. Even after a rename or a dashboard restart, `Ctrl+R`
retries the unresolved attempt instead. The router remembers that only while
it runs: if it restarted in
between, the retry is refused without sending anything. Check `rst` (after
`R`) to see whether the first attempt used the reset before redeeming again.

> **⚠️ This uses the same undocumented endpoint as Claude Code's `/limit-reset`,
> and may stop working if Anthropic changes it.**

## JSON output

```bash
cc-router status --json
```

Prints current stats and exits. The JSON includes an `operational` block with
capabilities, endpoints, provider readiness, auth status and model routing.
Secrets and account tokens are never included.

## Managing models

List and change models without waiting for a package update:

```bash
cc-router models list
cc-router models set --claude-model anthropic/claude-sonnet-4-6
cc-router models set --openai-model openai/gpt-5-codex
```

When the proxy is running, `models set` updates the live router and persists the
new defaults. If the proxy is offline, it writes the configuration for the next
start.

## Usage dashboard

`cc-router usage` opens a separate history view. Unlike the status dashboard's
process-local counters, its journal survives service restarts.

- **Day / Week / Month / Year tabs:** hourly bars for a day, daily bars for a
  week/month, and monthly bars for a year. The default is the current month.
- **Stacked bars:** provider-colored token totals. Model mode splits those
  stacks by served model; excess legend entries are combined as Other. Patterns
  distinguish segments even without color. Press `l` to inspect full model names.
- **Daily grid:** Monday-first week columns with brighter active days. Muted
  zero days differ from untracked question marks and future dots; partial days use a patterned
  marker. The grid shows the selected calendar year and narrows around the
  focused day on smaller terminals.
- **Token summary:** the grand total, then input, output and cache read/write
  tokens, each in its own colour. Cache reads usually dominate, which is why
  the input figure alone looks small next to the total; the four categories
  add up to it.
- **Cost summary:** the standard API-equivalent value of those tokens, split
  into input, output and cache in the same colours. Missing prices are
  explicitly partial. Configured subscription costs and net savings are
  recorded and returned in `--json` but not displayed for now.

| Key | Action |
|---|---|
| `Tab` / `Shift+Tab` | Next / previous period tab |
| `←` / `→` | Previous / next calendar period |
| `t` | Return to the current date |
| `1` / `2` / `3` | Toggle Claude / OpenAI / Grok |
| `m` | Toggle provider/model stacks |
| `s` | Switch the bar chart and daily grid between tokens and API-equivalent spend |
| `i` | Cycle all / input only / output only |
| `l` | Show each model's full name with its input, output, cache and spend for the period; up/down browses, `l` returns |
| `g` | Toggle day-grid focus; on short terminals switch chart/grid |
| Arrow keys in day-grid focus | Move a day vertically or a week horizontally |
| `?` | Show all keyboard controls, including in narrow terminals; `?` again returns |
| `Esc` | Close the help or model list; otherwise quit |
| `q` / `Ctrl+C` | Quit and restore terminal input |

All filters update the same report, including costs. The view polls every five
seconds without overlapping requests. Small terminals show a compact summary
and keep quit/navigation controls visible. Use `--json` for full numerical
precision and all report warnings, or redirect output for a plain-text summary.

See [usage commands and cost configuration](cli-reference.md#persistent-token-usage-and-savings).
