# CLI reference

Every command also accepts `--help`, and `cc-router help <command>` does the
same. `cc-router --version` prints the installed version. Commands that take
`--port` default to `3456`, or to `$PORT` when it is set.

```text
cc-router setup              Interactive wizard: extract tokens + configure Claude Code
cc-router setup --add        Add another account to an existing configuration

cc-router start              Start proxy (asks preferences on first run, then remembers)
cc-router start --foreground Run in the foreground (stays in terminal)
cc-router start --autostart  Start now and after every reboot (remembered)
cc-router start --reconfigure  Re-ask run preferences (background/service/server mode)
cc-router start --port 3457  Listen on another port (background and foreground runs)
cc-router start --accounts <path>  Use another accounts.json (default ~/.cc-router/accounts.json)
cc-router start --litellm    Start LiteLLM in Docker and forward through it (localhost:4000)
cc-router start --litellm <url>  Forward through a LiteLLM that is already running at <url>

cc-router stop               Stop proxy (offers to remove auto-start / config)
cc-router stop --keep-config Stop proxy only (keep settings.json)
cc-router stop --full        Stop + remove auto-start + revert Claude Code (no prompts)
cc-router revert             Same as stop --full

cc-router status             Live dashboard (updates every 2s, press q to quit)
cc-router status --json      Print current stats as JSON and exit
cc-router status --port 3457 Connect to a proxy on another port

cc-router usage              Persistent token usage and API-equivalent cost (see below)
cc-router usage subscription set | end | list  Record monthly subscription costs (see below)

cc-router models list        List models discovered live from provider APIs
cc-router models list --json Print discovered models + routing as JSON
cc-router models set --claude-model anthropic/claude-sonnet-4-6
cc-router models set --openai-model openai/gpt-5-codex
                             Change the running router's defaults (saved for the next start if it is down)
cc-router models list --port 3457 / models set --port 3457  Talk to a proxy on another port

cc-router logs               View proxy logs (background mode, ~/.cc-router/cc-router.log)
cc-router logs -f            Follow log output in real time
cc-router logs --lines 100   Show last 100 lines (default 50)

cc-router accounts list      List Claude, ChatGPT and Grok accounts (live stats and metadata when running)
cc-router accounts list --json  Same, as JSON
cc-router accounts login [claude|openai|grok]  Sign in in the browser (Claude: claude auth login, or --long-lived for claude setup-token)
cc-router accounts login claude --email you@example.com --id max-2
cc-router accounts add [claude|openai|grok]    Import credentials that already exist (Keychain, ~/.claude/.credentials.json, pasted tokens, OpenAI tokens, ~/.grok)
cc-router accounts add openai --id openai-2    Store the imported account under this id
cc-router accounts reauth <id>  Sign an existing account in again under the same id, email prefilled
cc-router accounts reauth <id> --email you@example.com  Prefill a different email
cc-router accounts reauth <id> --long-lived  Claude only: sign in again with claude setup-token
cc-router accounts rename <id> <new-id>  Rename an account (its routing state and sticky sessions follow)
cc-router accounts remove <id>  Remove a Claude, OpenAI or Grok account
cc-router accounts remove <id> --provider grok  Pick one when the id exists for more than one provider

cc-router configure          (Re)write ~/.claude/settings.json
cc-router configure --model <model>  Also set Claude Code's default model
cc-router configure --port 3457      Point Claude Code at another port
cc-router configure --show   Show current Claude Code proxy settings, password and auto-update state
cc-router configure --remove Remove cc-router settings from Claude Code (proxy stays up)
cc-router configure codex    (Re)write ~/.codex/config.toml for Codex CLI
cc-router configure codex --model openai/gpt-5-codex
cc-router configure codex --port 3457  Point Codex CLI at another port
cc-router configure codex --remove  Remove the Codex managed block (proxy stays up)
cc-router configure models --claude-model claude-sonnet-4-6 --openai-model gpt-5-codex

cc-router configure --generate-password    Generate a proxy password, print it once, update Claude Code
cc-router configure --set-password <secret>  Use your own proxy password, update Claude Code
cc-router configure --remove-password      Remove the proxy password (open access, localhost binds only)
cc-router configure --enable-auto-update   Let the proxy install minor and patch releases itself
cc-router configure --disable-auto-update  Back to notify-only updates (the default)

cc-router cli                Show whether Claude Code and Codex are routing through the proxy
cc-router cli status --json  Same, as JSON
cc-router cli claude start   Point Claude Code at the running proxy
cc-router cli claude start --port 3457 --model <model>  Another port, and a default model
cc-router cli claude stop    Restore Claude Code to native Anthropic auth (proxy stays up)
cc-router cli claude resume  Same as cli claude start
cc-router cli claude status [--json]  Claude Code's routing state only
cc-router cli codex start    Point Codex CLI at the running proxy (takes --port and --model too)
cc-router cli codex stop     Restore Codex CLI to native OpenAI auth (proxy stays up)
cc-router cli codex resume   Same as cli codex start
cc-router cli codex status [--json]  Codex CLI's routing state only
cc-router claude … / cc-router codex …   Hidden shortcuts for the same commands

cc-router rc [name]          Start one Claude Code session past the router, with Remote Control (/rc) on
cc-router rc --continue      Same, continuing the latest conversation in this folder (-c)
cc-router rc --resume [id]   Same, resuming a conversation (-r)
cc-router rc --model sonnet  Any other option is passed on to Claude Code (except --settings)

cc-router client connect <url>       Connect Claude Code to a remote CC-Router (asks for the URL if omitted)
cc-router client connect <url> --secret <secret>  Pass the remote router's password (-s for short; asked if omitted)
cc-router client connect <url> --model <model>  Also set Claude Code's default model
cc-router client connect --desktop   Also configure Claude Desktop interception
cc-router client connect --codex     Also configure Codex CLI (--codex-model, default openai/default)
cc-router client configure-claude    Rewrite Claude Code's settings from the stored connection (--model)
cc-router client configure-codex     Write the Codex managed block from the stored connection (--model, default openai/default)
cc-router client disconnect          Revert all client configuration
cc-router client status              Show connection + remote server health
cc-router client status --json       Print the remote health JSON
cc-router client start-desktop       Start mitmproxy interceptor for Claude Desktop
cc-router client stop-desktop        Stop mitmproxy interceptor and remove its auto-start
cc-router client stop-desktop --keep-autostart  Stop it but keep auto-start on boot

cc-router update             Install the latest minor or patch release, then restart the proxy yourself
cc-router update --check     Only check whether a newer version exists

cc-router telemetry          Same as telemetry status
cc-router telemetry status   Show whether telemetry is on (on by default for new installs) and what is sent
cc-router telemetry off      Turn telemetry off and remember it
cc-router telemetry on       Turn it back on (restart a running proxy afterwards)

cc-router docker up          Start full Docker stack (cc-router + LiteLLM)
cc-router docker up --build  Rebuild cc-router image before starting
cc-router docker down        Stop Docker containers
cc-router docker down -v     Also remove named volumes (--volumes)
cc-router docker logs        Tail all Docker logs
cc-router docker logs --service litellm  Logs of one service (cc-router or litellm)
cc-router docker ps          Show container status
cc-router docker restart [service]  Restart a service without rebuilding (default cc-router)
```

## Signing in

`cc-router accounts login` runs the provider's sign-in for you. For Claude it
hands the terminal to `claude auth login --claudeai`, which opens the browser
itself (`--long-lived` runs `claude setup-token` instead, for a one-year token
without a refresh token). For OpenAI and Grok it runs the device-code flow and
opens the verification page, with the one-time code already filled in for
OpenAI, plus the email on a re-auth. `cc-router accounts add` never opens
anything; it only imports credentials that already exist on the machine or that
you paste in.

On Windows and Linux the Claude sign-in uses a temporary config directory, so
Claude Code's own login stays as it is. On macOS it replaces that login, see
[OAuth tokens](oauth-tokens.md#signing-in-from-cc-router).

`cc-router accounts reauth <id>` signs an existing account in again under the
same id, looking up its provider and cached email. The dashboard does the same
on `l` with an account selected (see [Status dashboard](dashboard.md)).

## Proxy password

A password (the proxy secret) is optional while the router listens on localhost
only, and required as soon as it listens on the network (server mode, or a
non-loopback `HOST`): without one the proxy refuses to start there. Clients send
it as `Authorization: Bearer <password>` or `x-api-key: <password>`.
`/cc-router/health` answers without it, but then returns only the status.

```bash
cc-router configure --generate-password      # prints the new password once
cc-router configure --set-password <secret>  # use your own
cc-router configure --remove-password
cc-router configure --show                   # "Password protected: yes | no"
```

These store the password in `~/.cc-router/config.json` (`proxySecret`) and
rewrite `ANTHROPIC_AUTH_TOKEN` in this machine's `~/.claude/settings.json`. The
proxy reads the password only when it starts, so restart it afterwards
(`cc-router stop`, then `cc-router start`) and restart running Claude Code
sessions. Every other client needs the new password too: run
`cc-router client connect <url> --secret <password>` again on a client machine,
and update `CC_ROUTER_TOKEN` for Codex CLI
([Codex CLI & OpenAI](codex.md#when-the-router-has-a-password)).

## Updates

Every command checks npm for a newer version in the background (at most once
every 6 hours) and prints a notice when it exits. An interactive
`cc-router start` offers to install a minor or patch release before it starts.
`cc-router update` installs the latest minor or patch release right away, and
`cc-router update --check` only reports it. A major release is never installed
for you: both print the command to install it yourself. Restart the proxy after
an update.

A running proxy only checks and prints a notice by default. After
`cc-router configure --enable-auto-update` (or with `CC_ROUTER_AUTO_UPDATE=1`)
it checks every 6 hours, installs minor and patch releases itself and restarts.
`cc-router configure --disable-auto-update` or `CC_ROUTER_NO_AUTO_UPDATE=1`
turns that off again. Restart the proxy after changing the setting.

## Environment variables

| Variable | Effect |
|---|---|
| `PORT` | Default port for `start` and for every command that takes `--port` (`3456` when unset). The auto-start service is launched by the OS, not from your shell, so a `PORT` set only in your shell does not reach it |
| `HOST` | Address the proxy binds to. Unset, it listens on `127.0.0.1` and `::1` (localhost only); server mode sets `0.0.0.0`. Any non-loopback address needs a [proxy password](#proxy-password) |
| `ACCOUNTS_PATH` | Path of `accounts.json` (default `~/.cc-router/accounts.json`); `start --accounts <path>` overrides it for one run. Usage history then defaults to a `usage/` directory next to it |
| `CONFIG_PATH` | Path of `config.json` (default `~/.cc-router/config.json`): proxy password, run preferences, model routing, `autoUpdate`, `autoFailover`, client mode |
| `TELEMETRY_PATH` | Path of the telemetry state file (default `~/.cc-router/telemetry.json`) |
| `USAGE_DIR` | Directory of the usage history (see [storage](#pricing-overrides-and-storage)) |
| `LITELLM_URL` | Forward to the LiteLLM instance at this URL instead of straight to Anthropic, like `start --litellm <url>` (the flag wins). The Docker stack sets it |
| `GROK_HOME` | Grok CLI home directory read by `accounts add grok` and the Grok overview (default `~/.grok`) |
| `CC_ROUTER_AUTO_UPDATE=1` | Let the proxy install minor and patch releases itself, like `configure --enable-auto-update` |
| `CC_ROUTER_NO_AUTO_UPDATE=1` | Never auto-update, even when the config enables it |
| `NO_UPDATE_NOTIFIER=1` | Skip the background update check and notice of CLI commands. Any non-empty `CI` does the same |
| `CC_ROUTER_NO_BROWSER=1` | Do not open a browser for the OpenAI and Grok device-code sign-ins. The verification URL and code are still printed, so you can open them yourself (useful over SSH or on a headless box). It does not reach `claude auth login`, which opens its own browser |
| `CC_ROUTER_TELEMETRY=0` | Turn telemetry off for every process that sees the variable (`DO_NOT_TRACK=1` does the same). Telemetry is on by default; see [Telemetry](telemetry.md) |
| `CC_ROUTER_TOKEN` | Read by Codex CLI, not by cc-router: the router's password, needed when the router has one (client mode with a secret, or a local proxy password). The managed block in `~/.codex/config.toml` then names it in `env_key`; see [Codex CLI & OpenAI](codex.md#when-the-router-has-a-password) |

cc-router sets `CC_ROUTER_DAEMON`, `CC_ROUTER_SERVICE`, `CC_ROUTER_UPDATED`,
`CC_ROUTER_TARGET` and `CC_ROUTER_SECRET` for the processes it starts itself;
do not set them yourself.

## Toggling a CLI while the proxy stays up

`cc-router start` / `stop` control the proxy process. To send only one CLI back
to native auth (or point it at the proxy again) without tearing the router
down:

```bash
cc-router cli                 # Claude Code + Codex routing state
cc-router cli claude stop     # Claude Code → native Anthropic auth
cc-router cli claude resume   # Claude Code → running proxy (alias of start)
cc-router cli codex start     # Codex CLI → running proxy
cc-router cli codex stop      # Codex CLI → native OpenAI auth
```

`cc-router claude …` and `cc-router codex …` are shortcuts for the same commands.
`cli` is the grouping, not `provider`, which already means the Anthropic/OpenAI
account pool. `cc-router client` is remote client mode (connecting this machine
to another CC-Router), see [Client mode](client-mode.md).

These rewrite `~/.claude/settings.json` or the managed block in
`~/.codex/config.toml`. The proxy keeps listening. Restart any already-running
Claude Code or Codex process so it picks up the new config. From
`cc-router status`, `[c]` / `[x]` do the same toggles.

To bypass the router for a single session only, for example for `/rc`, use
`cc-router rc`. It rewrites nothing. See [Remote Control](remote-control.md).

## Persistent token usage and savings

```bash
cc-router usage
cc-router usage --period day --date 2026-09-01
cc-router usage --period week --provider claude --provider openai
cc-router usage --period year --json

cc-router usage subscription set personal --monthly-usd 100 --from 2026-09-01
cc-router usage subscription set personal --monthly-usd 200 --from 2026-10-01
cc-router usage subscription end personal --on 2026-11-01
cc-router usage subscription list --json
```

`--period` accepts `day`, `week`, `month` (default), or `year`. `--date` selects
its containing period. Dates and boundaries are UTC; weeks begin on Monday.
Provider selectors accept `claude`/`anthropic`, `openai`, `grok`/`xai`, or the
full provider identifiers. Repeat `--provider` to select more than one.
`--port` selects the local service port. In client mode, all operations use the
configured remote server and its authentication; remote failures never fall
back to this machine's history. An older server must be upgraded first.

`--json` prints the full report and exits without starting Ink. Redirected
non-JSON output is a plain-text summary. When the local service is stopped,
reports can read local history; local subscription updates take an exclusive
writer lock. Authentication failures do not trigger an offline fallback.

### Dashboard controls

`Tab` cycles the period, `←`/`→` move through periods and `t` returns to the
current one. `1`/`2`/`3` toggle Claude, OpenAI and Grok. `m` stacks bars by
model instead of provider, and `l` lists each model's input, output, cache and
spend for the period. `s` switches the bar chart and daily grid between tokens
and frozen-rate API spend; `i` narrows either view to input only, output only,
or everything. `g` focuses the daily grid for arrow-key inspection. `?` shows
this list in the terminal. `Esc` closes the help or model view and otherwise
quits, like `q`. The chart shares the daily grid's width so the two line up.

### Subscription costs

Enter your own **monthly USD cost**, not a plan name. An annual subscription
can be entered as its monthly equivalent. Setting a later effective date closes
the preceding open interval. Dates are inclusive at the start and exclusive
at the end. Historical overlaps are rejected. Use the opaque account key from
`subscription list --json` to disambiguate retired accounts whose names were
reused. Removing an account does not cancel its subscription cost: end the
cost interval explicitly when payment ends.

Costs are prorated across each actual UTC calendar month, including inactive
days, and stop at the current time for an ongoing period. Provider filters
apply to both usage and costs. Model differentiation is visual only; it does
not allocate a subscription's cost between models.

### How the API-equivalent cost is estimated

The report prices every recorded token at the standard API rate frozen when it
was observed. Cached input and cache-write durations use their own rates.
These are token-cost estimates, not invoices: tool charges, taxes, negotiated
discounts, regional processing and fast-mode surcharges are not included.

Subscription costs and **net savings (API-equivalent cost − configured
subscription cost)** are still computed and returned in `--json` output
(`costs.subscriptionUsd`, `costs.savingsUsd`), but the dashboard and the
plain-text summary show only the API-equivalent value for now.

Missing model rates or subscription costs are marked partial/unconfigured, not
silently priced at zero. Incomplete tracking suppresses an authoritative net
savings figure while preserving priced subtotals. History starts when tracking
is installed; past activity cannot be recovered from the short status log.
Grok is currently an account overview, not routed token usage.

### Pricing overrides and storage

History lives in `~/.cc-router/usage/` (`USAGE_DIR` overrides the directory).
With a custom accounts file, the default is a sibling `usage/` directory.
Set the same `ACCOUNTS_PATH` or `USAGE_DIR` when reading that history offline.
Keep this directory on a persistent volume when using a container. API rates
are snapshotted with usage, so later rate changes do not rewrite old estimates.
To price an unsupported model, create `pricing.json` in that directory, then
restart the service:

```json
{
  "version": 1,
  "models": [{
    "provider": "openai_subscription",
    "model": "your-exact-model-id",
    "input": 2,
    "output": 8,
    "cacheRead": 0.2,
    "source": "user-configured",
    "effectiveDate": "2026-09-01"
  }]
}
```

The amounts above are **illustrative**, in USD per million tokens, not prices
for a real model. Optional `cacheWrite5m` and `cacheWrite1h` rates price the
corresponding duration subsets. `cacheWrite` prices only cache creation whose
duration is unknown. Unspecified categories with positive token counts remain
unpriced. Overrides use exact provider/model IDs and do not reprice history.

The usage journal is independent of telemetry consent. It does not store
prompts, response bodies, credentials, emails, or provider profile objects.
Usage is attributed to the UTC start time of each upstream attempt.
Graceful shutdown closes the writer. Abrupt termination can lose observations
that have not reached the journal; recovery and storage errors are surfaced
rather than presented as complete usage. A pending account-identity transition
requires recovery before read-only offline reports are available; restart the
router to recover it.
