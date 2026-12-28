# Changelog

All notable changes to this project are documented here.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### ⚠️ Breaking

- Without a proxy secret, CC-Router now answers only requests that name
  `localhost`, `127.0.0.1` or `[::1]` in their `Host` header; anything else gets
  `403`. This stops web pages that rebind their hostname to 127.0.0.1. If you
  reach a passwordless proxy under another name (Caddy, `tailscale serve`,
  `host.docker.internal`, a `*.local` name), add that name to the new
  `allowedHosts` setting in `~/.cc-router/config.json`, for example
  `{ "allowedHosts": ["host.docker.internal"] }`, and restart CC-Router, or
  configure a proxy secret, which turns this check off. See
  [security](docs/security.md#browser-and-dns-rebinding-protection).
- Without a proxy secret, `/v1/*` refuses web pages on other sites (a foreign
  `Origin`, preflight included), which could run inference on your accounts.
  Claude Code, Codex, SDKs outside a browser and web UIs on a local port are not
  affected. Browser extensions and desktop apps with their own origin need an
  `allowedHosts` entry or a proxy secret.
- `/cc-router/*` refuses cross-site browser requests, with or without a proxy
  secret.

### Security

- The proxy secret no longer reaches api.anthropic.com or LiteLLM. Requests
  outside `/v1` were forwarded with the client's `Authorization` and `x-api-key`.
  Requests sent with `Expect: 100-continue`, which curl adds to large bodies,
  leaked it on `/v1/messages/count_tokens`, `/v1/files` and other `/v1` paths too,
  and arrived there without the account token. If you use a proxy secret, consider
  changing it.
- The Claude Desktop interceptor's auto-start entry (LaunchAgent, systemd unit,
  Windows `Run` value) no longer contains the proxy secret, and `addon.py`, which
  does, is readable by its owner only. **Entries installed by 0.13.1 or older are
  not rewritten by the update: run `cc-router client start-desktop` once.**
  `cc-router client status` tells you when that is still needed.
- On Windows the mitmproxy CA is trusted for the current user only, without admin
  rights. `cc-router client disconnect` also removes the machine-wide copy that
  older versions installed.

### Changed

- In the dashboard, `a`, `o` and `g` ask for `y`/`n` before they disable every
  account of a provider. Enabling still acts at once.
- Below 96 columns the dashboard leaves out the `s·n`, `↻7d` and `rst` columns
  and shortens account IDs to 18 characters, so each account stays on one line.
- `busy` of a Claude account in `/cc-router/health`, `/cc-router/accounts` and
  `status --json` is now true only for an account-wide cooldown, as it already
  was for ChatGPT accounts. A cooldown for one model stays in `modelCooldowns`:
  the account still serves every other model.

### Fixed

- After a proxy password change the interceptor no longer keeps using the old
  secret from its auto-start entry.
- The interceptor's auto-start entry works again on Windows with Python 3.12 and
  newer, and with spaces, `&`, `<` or `%` in paths on macOS and Linux. A proxy
  secret containing `$&` or `$$` no longer breaks the addon.
- `cc-router client stop-desktop` no longer stops an unrelated program that got
  the interceptor's old process ID.
- Unknown paths under `/cc-router/` answer `404` instead of being forwarded
  upstream.
- A slow or incomplete answer from Anthropic's token endpoint no longer logs
  an account out. The refresh token rotates before the answer arrives, so a
  refresh now runs for up to 2 minutes and a late answer is still saved, while
  requests stop waiting for it after 15 seconds.
- A Claude account stays in rotation after a temporary refresh failure while
  its access token still works, and requests wait for a refresh only when
  their token cannot be sent as it is.
- Repeated 401 responses, or a token granted without a usable lifetime or for
  only a few minutes, no longer refresh the token on every request.
- A failed save of refreshed Claude credentials no longer fails requests. It
  is retried in the background, and the health view marks the account.
- A Claude account that is limited (`rejected`) no longer reads as allowed.
- A `/v1/messages` request routed to an OpenAI model no longer ends the daemon
  when it contains images, documents, thinking blocks or an empty tool result.
  Images and text documents are forwarded, a PDF becomes a placeholder, and a
  failed tool result is prefixed with `Error: `. See
  [cross-routing from Claude Code](docs/codex.md#cross-routing-from-claude-code).
- Streams translated from an OpenAI model name their events, so the Anthropic
  SDK no longer skips them, and report upstream failures as an `error` event.
- Translated responses report input and cache tokens the way Anthropic counts
  them. Streams used to report 0 input tokens, so a client could not tell how
  full its context was.
- `/v1/messages` accepts request bodies of up to 32 MB, like the Anthropic API.
- Invalid JSON, oversized bodies and internal errors are answered as JSON in the
  format of the API that was called, not as an HTML page with a stack trace.
  A response that breaks off midway closes the connection instead of looking
  complete.
- An unhandled promise rejection in a request no longer ends a running proxy: it
  is logged and the other requests go on. A start that fails, for example on a
  port that is already in use, and a shutdown that cannot save the accounts
  still exit with a non-zero code.
- Dashboard actions stay on the account they were started for. Rows re-sort when
  an account reaches its limit, and a delete confirmation, cap edit or toggle
  could then hit a different account. Nothing is highlighted while the selected
  account is missing from the list, and a finished delete no longer moves a
  selection you changed in the meantime.
- The dashboard shows cooldowns again: a yellow dot and the remaining time for an
  account-wide cooldown, and the model allowances and cooldowns of the selected
  account below its row.
- A failed poll keeps the dashboard on its last data, with a line that says how
  old it is, instead of closing the view with its open prompt.
- When the router rejects the secret, the dashboard and `status --json` say so
  instead of reporting that the router is not running. In client mode they point
  at the remote router and `client.remoteSecret`, also behind a `localhost`
  tunnel.
- A malformed entry in the model list no longer crashes the dashboard.

---

## [0.13.1] — 2026-11-06

### Added

- `POST /cc-router/sessions/resolve` returns the account that currently owns a
  caller-known session (`{"provider":"anthropic"|"openai","sessionId":…}`),
  with its provider and `lastSeenAt`, or `404` for an unknown or expired
  binding. It looks up exactly one session: it does not list the affinity
  table, echo the session ID or refresh the binding TTL, and it uses the
  router's normal authentication. See
  [session routing](docs/session-routing.md#resolving-a-caller-known-session-binding).

### Fixed

- The background daemon and the OS service no longer die on startup when npm
  has a newer version. They run `start --foreground` with stdin ignored, so
  the "Update now?" prompt could not be answered and the process exited before
  it bound the port. Only an interactive terminal start offers the update now.
- The proxy now binds both the IPv4 (`127.0.0.1`) and IPv6 (`::1`) loopback
  addresses by default, instead of IPv4 only. On Windows `localhost` usually
  resolves to `::1` first, so a client (Claude Code, the CLI, the mitmproxy
  addon) reaching the IPv6 loopback while the server listened only on IPv4
  got no response and every API/chat request hung until it timed out. The
  second bind never blocks startup: hosts without an IPv6 stack skip it, and
  a busy `[::1]:<port>` (for example a stale process) is retried every 2s
  until it binds, instead of leaving `localhost` clients hanging for the
  life of the process. An explicit `HOST`, including `HOST=127.0.0.1`, is
  honoured verbatim, so the refusal message for a non-loopback `HOST` without
  a proxy secret now says to unset `HOST`.
- The Windows login service now sets its environment without trailing
  spaces. `set VAR=value && …` stored `"1 "` and `"0.0.0.0 "`, so the service
  was never recognised as the service (no PID file, wrong runtime mode in
  telemetry), and in server mode it failed to bind (`ENOTFOUND`). The next
  `cc-router start` rewrites the registry entry.

---

## [0.13.0] — 2026-10-18

### ⚠️ Breaking

- `cc-router accounts add-openai`, `login-openai`, `add-grok` and `login-grok`
  are gone. Use `accounts login openai`, `accounts add openai`,
  `accounts login grok` and `accounts add grok`. `accounts add` now takes the
  provider as its first argument (`accounts add claude` for the old behaviour)
  and only imports existing credentials; browser sign-in is `accounts login`.
- The dashboard's `onIntent` callback receives an object (`{ kind: "quit" }`,
  `{ kind: "addAccount" }`, `{ kind: "reauth", ... }`) instead of a string.

### Added

- `cc-router usage` records token usage persistently, across restarts, and
  shows it per provider and model as stacked bars and a daily activity grid
  for a day, week, month or year. Charts and grid switch between tokens and
  estimated API-equivalent spend (`s`) and narrow to input or output (`i`);
  the model view (`l`) lists input, output, cache and spend per model. Spend
  uses frozen per-category API rates, and missing prices are marked
  incomplete. The view fills the terminal and quits on `Esc`. `--json` prints
  the report without the terminal UI, and `usage subscription set|end|list`
  records effective-dated monthly subscription costs, which appear in the
  `--json` report. See the
  [usage reference](docs/cli-reference.md#persistent-token-usage-and-savings).
- `cc-router accounts login claude` drives `claude auth login --claudeai`
  (with `--email` prefill) and imports the new credentials; `--long-lived`
  drives `claude setup-token` for a one-year, refresh-less token.
- `cc-router accounts reauth <id>` re-signs an account in under the same id,
  looking up its provider and cached email. The dashboard does the same on
  `l` with an account selected.
- Device-code sign-ins (OpenAI, Grok) open the verification page in the
  browser; the OpenAI page receives the code and, on re-auth, the email.
  `CC_ROUTER_NO_BROWSER=1` keeps the browser closed and prints the URL only.
- Claude accounts without a refresh token (`claude setup-token`) are
  accepted, never refreshed, skipped by the usage and identity fetchers, and
  marked `token-only`; they flip to `re-auth required` when they expire.
- `POST /cc-router/accounts/:id/refresh` refreshes one account. The
  dashboard's `R` uses it when an account is selected and reloads the whole
  pool otherwise.
- Dashboard `rst` column and `Ctrl+R` now cover Claude accounts: banked
  usage-limit resets (e.g. the Opus 5.5 launch reset) are shown and can be
  redeemed after confirmation. Claude usage polls now identify as Claude Code,
  which Anthropic requires before offering resets. The redemption endpoint is
  undocumented and may change.

### Fixed

- Escape or Ctrl-C at any prompt of the dashboard's `n` / `l` flows returns
  to the dashboard with a quiet "Cancelled." instead of a red failure line.
- Pressing `n` (and now `l`) in the dashboard no longer kills the process
  before the sign-in prompt can take input. Ink unrefs stdin when it
  unmounts and nothing ref'd it again, so with no other work pending the
  process exited while inquirer was still waiting — reported as
  `User force closed the prompt with 0 null`. The dashboard now refs stdin
  for the duration of the interactive flow.
- Re-authenticating an account replaces its credentials only. Previously the
  replacement was built from the freshly collected record, so a disabled
  account came back enabled and custom session/weekly caps reset to 100 —
  both on the live pool and in `accounts.json`.

---

## [0.12.4] — 2026-09-18

### Added

- Accounts whose refresh token the provider rejected permanently are now
  reported as `re-auth required` in `cc-router accounts list` — in both the
  live and the stored view — and named once with the command that recovers
  them. Previously they were indistinguishable from an account holding a
  merely stale access token, which the next refresh tick replaces on its own.
  `authExpired` is exposed through the health endpoint and in
  `cc-router accounts list --json` — with and without a running proxy — for
  the same reason: both states otherwise read as nothing but a past
  `expiresAt`.

### Changed

- A permanently rejected OpenAI account is no longer retried on the same
  credentials. `authExpired` now persists for OpenAI as it already did for
  Claude, so the rejection survives a restart, and such an account loads
  quarantined rather than being handed live traffic. Recovery is by
  re-authentication rather than by a retry that can only fail again.

### Fixed

- Re-authenticating an existing account id while the proxy is running no
  longer discards the new credentials. `cc-router accounts add` already
  replaced by id on disk, but the live pool refused the id and the CLI
  aborted before writing anything — so the OAuth login that had just
  completed, and the refresh token it minted, were lost. This was the
  documented recovery for an account needing re-authentication.
  `POST /cc-router/accounts` accepts an opt-in `replace` flag; without it the
  endpoint still answers 409, and replacement is refused across providers.
- A dead OpenAI refresh token no longer generates an OAuth request every five
  minutes indefinitely. One account produced 1754 identical 401 diagnostics
  over four days and dominated the proxy log.
- `cc-router start --accounts <path>` now writes Claude accounts back to that
  file. Every Anthropic write — token rotation, re-authentication, add, patch,
  rename, delete, and the shutdown save — targeted the default
  `~/.cc-router/accounts.json` regardless of the file the pool was loaded from.
  Rotated refresh tokens therefore never reached the selected file and were
  lost on the next restart, while the default file was overwritten with a pool
  it does not describe. OpenAI accounts were already persisted correctly.

---

## [0.12.3] — 2026-09-17

### Added

- Account identity and plan details in the dashboard's selected-account line and
  in `cc-router accounts list` while the proxy is running: email, personal or
  workspace type, workspace name, and plan for Claude and ChatGPT accounts,
  Claude subscription status and start date, and plans for stored Grok accounts.
  Claude's start date is when the subscription was created, not the start of the
  current billing period; billing interval is not supported, and renewal dates
  are left unknown rather than guessed from token expiry or usage resets.
- `GET /cc-router/accounts` returns an optional `accountInfo` object per account,
  with a `fetchStatus` of `fresh`, `stale`, or `unavailable`. Metadata is cached
  in memory for five minutes, refreshed in the background with one-minute retries
  after a failure, and refreshed on demand by `POST /cc-router/refresh` or the
  dashboard's **R**. Listings never block on a provider request; a failed lookup
  keeps the last successful data and marks it stale.

### Changed

- `cc-router accounts list` reads live stats from the authenticated
  `/cc-router/accounts` endpoint instead of `/cc-router/health`, sending the
  configured proxy secret.

### Security

- Identity metadata is memory-only: it is never written to `accounts.json`,
  never included in health responses — including authenticated health — and
  never sent to telemetry. Provider responses are rebuilt field by field from an
  allowlist with bounded, control-character-free strings and strict timestamps,
  metadata requests refuse redirects so credentials cannot follow one, and
  decoded token claims are used for display only, never to authorize a request.

---

## [0.12.2] — 2026-09-16

### Added

- Privacy-bounded OpenTelemetry and PostHog EU telemetry: 10%-sampled proxy
  traces, closed-schema setup and runtime diagnostics, lifecycle events, and
  sanitized exceptions with diagnostic IDs. Every outbound record is rebuilt
  from an allowlist immediately before export; prompts, bodies, headers,
  URLs, account identifiers, tokens, and raw error messages are never sent.
  Fresh installations default on; `cc-router telemetry off`, `DO_NOT_TRACK=1`,
  and `CC_ROUTER_TELEMETRY=0` disable every signal, and a running daemon stops
  exporting as soon as it observes an explicit opt-out. See
  [docs/telemetry.md](docs/telemetry.md) for the complete inventory.

### Changed

- Aptabase telemetry has been removed. An existing persisted opt-out remains
  off after upgrade; no PostHog Person profiles are created and GeoIP
  enrichment is disabled.
- `cc-router telemetry status` now explains the effective consent state,
  signal inventory, installation pseudonym, and network privacy boundary.
  Re-enabling telemetry requires restarting a daemon that started disabled.
- Expanded the telemetry and security guides, added diagnostic-ID guidance for
  reporting setup and runtime failures, and included the telemetry inventory
  in the published package.

### Fixed

- Sanitized exceptions retain validated error names and stack function names
  for more useful error grouping and diagnosis, while omitting raw messages
  and removing machine-specific paths.
- Builds clean stale compiled output before compiling, preventing removed
  modules from remaining in release artifacts.

---

## [0.12.1] — 2026-09-14

### Added

- Dashboard `Ctrl+R` confirms redemption of one banked usage-limit reset for
  the focused ChatGPT account, with duplicate-submission protection and stable
  retry IDs for uncertain outcomes. No custom Meta key mapping is needed.
  Account usage is refreshed after redemption.
- Dashboard `[R]` reloads account usage and due tokens without restarting the
  router or dropping active requests and sticky sessions. It also refreshes
  Grok snapshots, CLI routing state, and an already-loaded model list, with
  progress and partial-failure summaries.
- `POST /cc-router/refresh` runs a shared Claude/OpenAI refresh pass, sweeps
  expired cooldowns, and returns per-provider results. Concurrent reloads
  join the same pass instead of starting duplicate work.
- OpenAI transport diagnostics include correlation IDs and refresh, response
  header, and first-byte timings. Failure logs use bounded diagnostic fields
  rather than raw upstream error messages.

### Changed

- Streamlined the README and split detailed setup and reference material into
  dedicated guides, including the full dashboard UI and keybindings, first-class
  Codex CLI setup, and Grok/xAI account monitoring (overview-only, not proxied).
  Updated the dashboard screenshot with anonymized account names.
- The configured proxy request timeout now bounds Codex response headers and
  upstream stream inactivity on both `/v1/responses` and OpenAI-routed
  `/v1/messages`, including failover attempts. Progressing streams can outlive
  that interval; time spent waiting for a slow client does not count as
  upstream inactivity.
- Permanently rejected OpenAI refresh credentials are quarantined from
  inference routing without changing the account's saved `enabled` setting.
  Health reports expose the authentication state and failure category.
  Successful refresh or credential replacement restores eligibility;
  quarantine is runtime-only and does not survive a router restart.

### Fixed

- OpenAI OAuth refresh sends the required public `client_id` and has a
  15-second deadline covering response headers and JSON body parsing, so a
  stalled refresh cannot retain its lock indefinitely.
- Refresh deduplication is scoped to the account object, preventing a deleted
  and re-added account from sharing an old account's in-flight refresh.
- OpenAI usage authentication failures remain advisory rather than disabling
  an account or overriding permanent credential quarantine. Background and
  manual token refreshes continue to check quarantined accounts for recovery.
- OpenAI response relays honor downstream backpressure and cancel upstream
  reads when the client disconnects. Failed partial streams close the
  connection instead of appearing complete, and router-side stream failures
  are no longer misclassified as client cancellations.
- Codex header timeouts return a safe HTTP 504 response, including after
  account failover, while preserving the existing retry budget and shared
  request correlation.

---

## [0.12.0] — 2026-09-11

### Added

- `cc-router cli claude` and `cc-router cli codex` toggle Claude Code / Codex
  CLI routing without stopping the proxy: `start`, `stop`, `resume` (same as
  start), and `status`. `cc-router cli` shows both. Short aliases
  `cc-router claude` / `cc-router codex` still work. `configure --remove` now
  also works with `configure codex --remove`. `stop --full` / `revert` and
  `client disconnect` strip the Codex managed block as well as Claude Code
  settings.
- Dashboard `[c]` / `[x]` toggle Claude Code / Codex CLI routing without
  stopping the proxy (`[c]` still sets the Claude model default while MODELS
  is focused).
- Status dashboard `rst` column shows Codex banked usage-limit reset count
  (`0` = none available); Claude cells are `—`.
- Grok subscriptions are first-class accounts: device login and token import,
  persisted account records, live plan/usage refresh, CLI account management,
  allowance reporting, and grouped dashboard rows with credits and reset data.

### Changed

- Codex configuration rewrites now use TOML-aware parsing and validation rather
  than line-oriented edits, including safe CLI start/stop toggles for the
  managed block.
- The status dashboard has been redesigned with a more compact layout,
  allowing even more accounts to be displayed at once. Compact provider
  groups keep account headers visible in short terminals, and the dashboard
  exposes the fleet-wide weekly-full count.

### Fixed

- OpenAI Responses function calls and their outputs remain top-level input
  items across the Anthropic Messages bridge. JSON and SSE responses now
  preserve call IDs, streamed or atomic arguments, refusal text, and
  `tool_use` stop reasons. Invalid metadata, malformed arguments, and tool
  streams that end before completion fail closed instead of fabricating a
  successful assistant turn.
- `/v1/models` reports real context windows and includes bare `gpt-*` slugs used
  by the Codex CLI.
- Codex routing accepts both dashed session-header spellings, logs route
  reasons, and includes calendar dates in proxy log timestamps.
- Grok overview fixtures resolve portably across local and CI working
  directories.

---

## [0.11.0] — 2026-08-30

### Added

- Automatic upstream failover and retry on both providers. A 429 or 5xx
  received before any response byte is relayed no longer passes straight
  through to the client: the router applies the existing cooldown/affinity
  bookkeeping and retries the request itself, up to 3 upstream attempts
  per request. A 429 (or an overload the provider cools down: Anthropic
  529; Codex 503/529) always fails over to a *different* account; any
  other 5xx keeps a session-bound request on its own account, retrying
  after a short pause, while a session-less request re-routes the way a
  fresh request would.
  Covers Claude `/v1/messages`, Codex `/v1/responses`, and cross-routed
  `/v1/messages`. When nothing is eligible or the budget is exhausted, the
  last failed upstream response is relayed unchanged, exactly as before;
  401s still pass through with a background token refresh, and the router
  still never retries after response bytes have started. Failed attempts
  show up in the activity log with a `:will-retry` suffix. On by
  default — set `"autoFailover": false` in `~/.cc-router/config.json`
  (restart required) to opt out and restore pure pass-through behavior.
  Note that current Claude Code builds no longer retry 429s themselves,
  so with failover off a rate limit surfaces directly in the session.

### Changed

- Claude-bound POST `/v1/messages` moved from the generic proxy middleware
  to a dedicated transport (same byte-transparent relay contract: verbatim
  status/headers, raw body bytes, no synthesized events) so the router can
  decide to retry at upstream response headers. Every other `/v1` endpoint
  stays on the generic proxy. Claude activity rows now record the requested
  model and the full `/v1/messages` path.

### Fixed

- An account whose quota refills early — upgrading a Claude plan being the
  common case — is returned to rotation as soon as the usage endpoint says
  so, instead of staying benched for the rest of the pre-upgrade window. A
  429 records a cooldown whose expiry comes from the reset timestamps on
  that response, and both that cooldown and the header-derived
  `rate_limited` flag were released only by the wall clock. Nothing
  reconnected them to the usage refresher, so a plan upgrade produced an
  account reporting `0%` on every window, `usage fresh`, and `busy` with a
  multi-hour cooldown — and because it was benched, no new response could
  ever arrive to correct it. In the reported case one stale cooldown on the
  only account with capacity left the whole pool answering
  `429 no-eligible`.

  A usage snapshot now supersedes both blockers, under two conditions that
  keep it from unbenching an account that is still limited.

  The refresh must have been *initiated* after the block was recorded.
  `fetchedAt` cannot answer that — it is stamped after the response body is
  parsed, so a refresh already on the wire when a 429 lands completes
  afterwards while describing the account as it was before. Neither can
  wall-clock milliseconds: the 429, the headers taken from it, and the
  refresh the router starts in response all happen in one event-loop turn
  and read the same millisecond (measured at 199 ties in 200 runs), which
  would have made that immediate refresh useless. Ordering now runs on a
  process-wide monotonic sequence, with tokens on the usage snapshot, the
  header snapshot, and each cooldown entry.

  And the snapshot must report on the scope that caused the block: only the
  claimed window releases a global cooldown, and only the matching family
  releases a model cooldown. Blocks for limits no snapshot describes — an
  upstream 529 overload, the `seven_day_oauth_apps` quota, an unattributed
  claim — stay purely time-based. Cooldowns are grouped by scope — global by
  limiting window, model by family — and within each scope every expiry keeps
  the sequence of the event that produced it, so overlapping blocks neither
  merge nor cancel each other: releasing a quota cooldown leaves a concurrent
  overload running, a brief overload does not make a multi-hour cooldown
  permanent, and a later shorter 429 cannot revive an expiry a refresh had
  already retired.

  Relatedly, a usage window with no usable figure — `five_hour: {}`, a
  non-numeric utilization — no longer parses as `0`. It now arrives with the
  figure absent, so missing data can never read as proof of capacity and
  retire a live cooldown. Rolling a spent window over past its reset likewise
  clears the reading instead of writing a `0` nobody reported. Blocking
  decisions still treat both as `0`, and the dashboard still displays `0`,
  exactly as before.

  Which of the response headers and the usage snapshot describes an account's
  current capacity is now decided on the same event order, rather than on
  `fetchedAt` against `lastUpdated`. A refresh that starts before a response
  and finishes after it holds the older picture despite the later clock
  reading, and preferring it hid a fresher exhaustion signal behind a snapshot
  that never saw it — while cooldown release, already running on the event
  order, disagreed about which source was current. Snapshots predating the
  ordering tokens still fall back to the timestamp comparison.

  Within scope, releasing opens no hole: the same snapshot feeds the
  exhausted-window check, so an account with no real capacity stays blocked
  on its own merits.

- The activity log's "cooldown expired — rate limit cleared" entry now marks
  the moment an account is actually routable again. It hung off the
  header `rate_limited` flag alone, which both over- and under-reports as soon
  as anything else can block the account: a 429 overlapping a 529 announced
  recovery while the overload cooldown still kept the account out of rotation,
  and because that flag only flips once, the moment it genuinely came back
  passed unannounced. The entry is now emitted when the last account-wide
  blocker clears — header status, global cooldown, or a spent account-wide
  window — whichever that turns out to be, including a cooldown that lapses
  during an idle stretch with nothing routing or polling in the meantime. A
  model-scoped limit never emits one, since the account kept serving every
  other family and so never left the rotation to rejoin.
- Codex cache accounting separates cached and uncached input before updating
  shared activity and aggregate totals, preventing cached tokens from being
  counted twice in cache-hit percentages and token totals.
- `/v1/responses` accepts JSON request bodies up to 32 MiB, so long-running
  Codex sessions with large retained tool outputs are not rejected locally by
  Express's former 10 MiB parser limit.

---

## [0.10.1] — 2026-08-20

### Fixed

- A passed-through upstream 5xx on the Anthropic path is logged and counted.
  The proxy is byte-transparent and only special-cased 401/429/529, so a
  plain upstream 500 left no trace: an overnight Anthropic 500 stopped an
  unattended Claude session while the daemon log showed nothing and the
  stats reported a clean night. It now produces an `[ERROR]` line, an
  activity entry (`upstream-error`), and error counts — with no cooldown,
  since a plain 5xx says nothing about the account's capacity and can even
  be request-specific.
- A client-cancelled stream abort is no longer logged as an error on the
  OpenAI path. The Codex CLI aborts streams routinely, and each abort
  rejects the relay's body read — the log printed an `[ERROR] ... relay
  failed` line for every one (eight hours of them in one overnight
  session) while the stats correctly classified them as cancellations. The
  log line now waits for the cancellation check, so it fires only for real
  relay failures.

---

## [0.10.0] — 2026-08-19

### Added

- OpenAI/Codex account usage is fetched proactively, so `cc-router status`
  shows the 5h/weekly bars immediately after a restart — matching how
  Anthropic accounts already behaved. Codex usage previously arrived only on
  `x-codex-*` response headers, so a freshly restarted daemon rendered empty
  OpenAI bars until the first request happened to route there. The daemon now
  polls the usage endpoint the Codex CLI itself reads
  (`GET chatgpt.com/backend-api/wham/usage`) on the same bounded scheduler the
  Anthropic usage refresher uses (staggered startup, 5-minute cadence, failure
  backoff, identity-owned application), feeding the JSON — the payload twin of
  the response headers, parsed under the same trust rules — through the exact
  merge the headers go through. A failed poll keeps whatever the account
  already knew; an expired access token is refreshed before the first fetch
  rather than 401-ing until traffic happens to fix it.
- `cc-router accounts rename <id> <new-id>`. An account's id is the key its
  routing state hangs off — in-flight counters and sticky session bindings are
  both id-keyed — so on a running proxy the rename runs as a transaction
  (`PATCH /cc-router/accounts/:id` with `{"id": ...}`): pool, session router,
  and accounts.json move together, and are rolled back together if persistence
  fails. Sticky sessions keep their prompt-cache affinity through the rename.
  With no proxy running the record is renamed on disk. A proxy from before
  this feature answers the PATCH with 200 having silently ignored the field —
  that is detected and reported as an error rather than falling back to a disk
  write its refresh loop would overwrite. The id namespace is shared across
  both providers, so a rename onto any existing account name is refused (409).

- The health endpoint reports the daemon's version, and the dashboard shows a
  version-mismatch banner when the daemon runs a different build than the CLI
  rendering it. A service manager can keep an old build alive long after an
  upgrade — launchd pins the versioned pnpm store path in its plist, so the
  daemon silently stays on the old version across upgrades and even reboots —
  and every log row and account view on the dashboard comes from that build.
  Until now nothing surfaced this: a fix could ship, the package could update,
  and the dashboard would still render the old daemon's output as if the new
  version were broken. A daemon that reports no version at all predates the
  field, which is itself proof it is outdated, and banners the same way.
- The activity list scrolls to follow its selection. The dashboard renders the
  newest 20 of up to 50 entries, but the arrow keys would walk the selection
  through all 50 — past row 20 the highlight left the screen while the detail
  panel kept updating for rows that were not visible. The window now shifts by
  one row when the selection steps past its bottom or top edge, stays put while
  the selection moves inside it, and re-clamps when new entries push the
  selected row (which is timestamp-anchored) out of the stored window.
- OpenAI/Codex sticky session routing: sessions pin to one account for prompt-cache
  locality (`session_id` → `x-claude-code-session-id` → `prompt_cache_key`), with
  load- and headroom-aware selection for new sessions.
- Codex usage tracking from `x-codex-*` response headers: default 5h/weekly windows
  plus dynamically discovered model-scoped metered buckets, credits, and plan.
- Scoped cooldowns on upstream failures: bucket-scoped via `x-codex-active-limit`,
  account-global otherwise; local 429/503 responses when no account is eligible.
- Dashboard: OpenAI accounts now show 5h/weekly bars, per-bucket rows, credits,
  plan, request/error/in-flight/session counts, and cooldown state.
- Unprefixed `gpt-*` models route to OpenAI. The Codex CLI writes the bare slug
  from its own registry — `model = "gpt-5.6-sol"` in `config.toml`, or whatever
  its `/model` picker selects — and an unprefixed name went to the Claude path,
  where `/v1/responses` answers `501 Not Implemented`. No configuration could
  redirect it, because `openAIAliases` is only consulted for names that are
  already prefixed; those aliases now apply to the bare form as well. Every
  other unprefixed model still routes to Claude.

### Changed

- OpenAI account records persist `scopes`, `sessionLimitPercent`, and
  `weeklyLimitPercent`.
- The stateless OpenAI round-robin picker was removed in favor of
  `OpenAITokenPool`.

### Fixed

- The dashboard fits the terminal. The frame had a fixed shape — 20 activity
  rows, a detail panel, and every account expanded — which with a real fleet
  of accounts rendered ~70 lines. Ink can only erase as many lines as the
  viewport holds, so on any shorter terminal every 2-second poll re-appended
  the frame and scrolled the header and OPERATIONS panel permanently out of
  view (the "jumps back down" effect, especially in split panes). The layout
  is now height-aware: the activity list absorbs the deficit first (down to 3
  rows), and if the chrome alone still exceeds the viewport the frame is
  clipped at the bottom — the header always wins over the detail panel. The
  fit tracks terminal resizes.

- Anthropic activity rows show their cache rate and token counts. The proxy
  captures usage by passively parsing the response body, but skipped any
  compressed response — and since the proxy is byte-transparent, the client's
  own `accept-encoding` makes upstream compress essentially every response, so
  no `/messages` row ever carried token fields while Codex rows (whose relay
  decompresses anyway) did. The capture now decompresses its own copy of the
  stream (gzip/brotli/deflate) purely for parsing, stops paying for the
  stream once both usage events have been seen, and remains strictly
  best-effort: a corrupt or unsupported coding ends the capture, never the
  response.
- `cc-router stop` no longer terminates itself — or your editor sessions —
  when it falls back to killing by port. The fallback listed every process
  with a socket on the proxy port (`lsof -ti :port` reports both ends of
  every connection), which included the stop CLI itself (its health-check
  fetch leaves a keep-alive socket open) and any live Claude Code or Codex
  session talking to the proxy. All of them received SIGTERM alongside the
  daemon; the shell reported the stop command as `zsh: terminated`. The
  listing now selects only the process LISTENING on the port, and killing by
  port additionally never targets the process doing the killing.
- Service-mode `cc-router start` no longer reports "nothing is answering" for
  a service that comes up moments later. The post-bootstrap health wait was
  10 seconds, but a stop→start restart re-bootstraps a label whose process
  exited moments earlier, and launchd throttles that spawn by up to ~10s
  (default ThrottleInterval) before the daemon even begins booting — so the
  window regularly closed right as throttled spawns landed, and the very
  next `cc-router status` connected fine. The wait now outlasts the throttle
  (30s), says what it is waiting for, and a genuine timeout points to
  `cc-router status` before suggesting the logs.
- OpenAI activity rows carry the same columns as Claude ones. The OpenAI ingress
  recorded a path but no method and no client, and the dashboard needs both
  `method` and `path` to render the request — so those rows fell back to the
  bare entry type and read `route` under a blank client column, beside
  `POST /messages` and `cli` on the Claude rows. Codex CLI traffic now reports
  a `codex` source of its own rather than borrowing `cli`, which the detail
  panel spells out as "Claude Code"; a `/v1/messages` request that cross-routes
  to an OpenAI backend is still classified by the client that sent it.
- An OpenAI account's usage bars are labelled from each window's own duration
  instead of by position. Codex reports its weekly window in the `primary` slot
  and leaves `secondary` empty, but the bars assumed primary meant 5h and
  secondary meant weekly — so an account at 100% of its weekly quota displayed
  as `5h 100%` next to a `weekly 0%` bar that was really the empty slot. The
  countdown gave it away: a 5h window cannot reset five days out.
- A named Codex bucket no longer renders twice. Codex sends an absent window as
  an all-zero placeholder rather than omitting it, so the empty `secondary` was
  treated as real and emitted a second row — carrying the same label as the
  first, because a zero-length window falls through to a guessed one.
- An account id exactly as long as its column no longer runs into the status
  next to it (`plus-developer-droidLIMITED`).
- The status dashboard can enable, disable, and remove OpenAI accounts. Three
  guards still sent the operator to the CLI for operations the management
  endpoints had already gained: `e` answered "OpenAI accounts are managed from
  the CLI", and delete refused both at the keypress and again inside the
  confirmation, so the second gate would have caught anyone who got past the
  first. The cap keys (`w`/`s`) never had such a check, which is what made the
  inconsistency visible.
- `cc-router start` no longer has to be run twice. In service mode it wrote the
  LaunchAgent plist and immediately bootstrapped it, but `launchctl bootout`
  returns as soon as launchd accepts the request — not once the job is gone.
  Bootstrapping the same label during that window fails with
  `Bootstrap failed: 5: Input/output error`, and the legacy `launchctl load`
  fallback fails identically, so the command printed a warning and exited
  successfully with nothing running. It now waits for launchd to release the
  label before loading, and retries the bootstrap until a deadline.
- A failed start is no longer reported as a success. Service mode installed the
  service and returned without checking that anything was listening — the
  background path already health-checked, the service path did not. It now
  polls the health endpoint and exits non-zero with the log location if the
  proxy never answers.
- `cc-router stop` waits for the proxy to actually exit before reporting
  success. With no PID file the stop fell through to killing by port, which
  returned as soon as SIGTERM was sent; a `start` issued straight afterwards
  then raced the still-running process. The port path now waits for the
  process to die and escalates to SIGKILL, matching the PID path.
- A service-managed proxy writes a PID file. `writePid`/`removePid` were gated
  on `CC_ROUTER_DAEMON`, which the LaunchAgent and systemd unit never set —
  they set `CC_ROUTER_SERVICE` — so every service-managed instance left no PID
  behind and took the weaker port-based stop path.
- A refresh token the OAuth server rejects as terminally expired
  (`400 invalid_grant`) is no longer retried forever. Every rejection was
  treated as transient, so the five-minute refresh loop kept re-POSTing a token
  that could never succeed — one account issued roughly 2000 futile requests
  over three weeks on the shared Claude Code `client_id`, and nothing marked it
  as needing re-authentication. Such an account is now flagged, dropped from the
  refresh loop, and reported once to the operator; the flag is persisted, so a
  restart neither resumes the futile traffic nor returns the dead account to the
  routing pool, where it would have answered every request with a `401`. Any
  other rejection — a different 400, 401, 429, 5xx, a network error — is still
  retried. Thanks to @ethanhawkes-gif.
- `accounts list` no longer prints a count that contradicts the rows beneath it.
  The proxy reads `accounts.json` once at startup and holds that snapshot, so
  the two sources diverge the moment anything rewrites the file underneath it;
  the count came from disk while the rows came from the live pool, and a real
  drift surfaced only as "Accounts (4 configured)" above six rows. An account
  could be routing live while its refresh token existed nowhere on disk — one
  restart from needing re-authentication — with nothing to indicate it. The
  count now describes the rows it sits above, and both directions of drift are
  named: accounts missing from disk (a credential-loss risk, with the recovery)
  and accounts on disk the proxy has not loaded (merely stale).
- `accounts remove` accepts an account that exists only in the running proxy.
  The guard validated the id against disk while the removal it guards prefers
  the live pool — the same pool `list` displays — so an account you could see
  and the code could remove was rejected as "not found". The inventory is now
  the union of both sources.
- An unexpected failure partway through an OpenAI request — an upstream
  connection error, a rejected token refresh, a mid-stream abort — no longer
  takes down the proxy. Both `/v1/responses` and the `/v1/messages` OpenAI
  branch awaited the upstream call without catching a rejection, so a single
  network blip could kill the daemon and lose every account's routing state.
- `/v1/messages` no longer reports an upstream OpenAI failure as a success. A
  stream ending in `response.failed`, an `error` event, a JSON error body, or
  no completion event at all — a stream that stopped mid-flight, or an
  event-stream response with no body — was translated into an empty Anthropic
  message with HTTP 200; each now surfaces as an error response, so a rate
  limit reads as a rate limit instead of an empty assistant turn. A non-2xx
  upstream response (401, 429, 5xx) is now relayed with its real status, error
  message, and safe headers — `Retry-After` included, so a client can honor the
  backoff the server asked for — instead of being parsed as an event stream and
  reported as a success or a generic failure; non-2xx Codex responses also keep
  their real content type instead of being rewritten to `text/event-stream`.
- A terminal event that carries no response object is no longer treated as a
  successful result. `{"type":"response.completed","response":null}` — or any
  other non-object payload — satisfied the completion check, so a
  non-streaming request got HTTP 200 with a `null` body, and `/v1/messages` got
  a fabricated empty assistant turn; a streamed `/v1/messages` turn was closed
  with `message_stop` and `end_turn`, telling the client a truncated answer had
  finished normally. The collected paths now report the `502` that a stream
  ending without a terminal event already did, and the streamed path ends
  without `message_stop`, which is what clients already surface as a
  truncation.
- A client that disconnects mid-response no longer leaves the upstream Codex
  request running. Nothing propagated the disconnect, so the relay drained the
  whole upstream body into a closed socket and held that connection open for a
  response nobody would receive; the request is now cancelled as soon as the
  client goes away.
- A single malformed SSE frame no longer truncates a `/v1/messages` stream.
  Parsing a chunk was all-or-nothing, so one bad frame discarded the valid
  events beside it and ended the response as a clean `200` the client could
  not tell apart from a complete answer.
- OpenAI credentials are written back to the accounts file the proxy was
  started with. Under `--accounts <path>` accounts were read from that file
  but every refresh, add, delete, and update wrote the default
  `accounts.json` — discarding the change and copying OAuth tokens into an
  unrelated file.
- OpenAI token refresh survives a malformed token response. A payload missing
  `expires_in` produced a `NaN` expiry that read as "never needs refreshing",
  so the account kept presenting a stale token indefinitely — as did a lifetime
  large enough to overflow into an infinite expiry, while a zero or negative
  one reported success on a token that was already due for another refresh.
  Each is now treated as the failed refresh it is; a failure to
  persist rotated credentials no longer fails the request that triggered the
  refresh, and the write is now retried on subsequent requests (and the
  background refresh loop) until it succeeds, so a rotated refresh token
  still reaches disk.
- `PATCH /cc-router/accounts/:id` works for OpenAI accounts instead of
  returning `404`, so a single OpenAI account can be enabled, disabled, or
  capped without toggling the whole provider. `POST /cc-router/accounts` now
  rejects an out-of-range percentage cap the same way `PATCH` does, rather
  than silently coercing it.
- A Codex response that ends as `response.incomplete` — e.g. hitting the
  output-token ceiling — is now delivered with its partial content and token
  usage instead of being discarded. `/v1/responses` treated only
  `response.completed` as a terminal event, so `response.incomplete` looked
  identical to a stream that stopped mid-flight and turned a usable partial
  answer into a `502 upstream_error`. A streamed `/v1/messages` turn that ends
  incomplete now closes properly too — the Anthropic translation emitted no
  `message_stop` for it, leaving the client waiting on a turn that was already
  over. Both `/v1/messages` paths, streamed or collected, now report
  `max_tokens` as the stop reason when the output-token ceiling was the cause,
  instead of an `end_turn` that made a truncated answer look deliberate.

---

## [0.9.0] — 2026-08-04

### Added

- **Non-streaming `/v1/responses` requests are served correctly.** A caller that
  posts `stream: false` — the public Responses API default — now receives a
  single JSON Responses object. The Codex backend is SSE-only, so the router
  reconciles the forced event stream into one body instead of returning raw SSE
  bytes the client cannot parse. Streaming callers (the Codex CLI) are
  unaffected.
- A distinct `warn` activity type with its own `logWarn` console channel,
  rendered as its own row style on the status dashboard so advisories are
  visually separate from routing errors.

### Changed

- `/v1/responses` rejects an explicit `store: true` with a `400`
  `invalid_request_error` instead of silently rewriting it to `false`. The Codex
  subscription backend is stateless and cannot offer server-side response
  retrieval by id. An omitted `store` is still normalized to `false` silently.
- An explicit `max_output_tokens` is still dropped — the backend does not
  support it — but each drop now surfaces as a warning in both the console log
  and the dashboard activity feed, so the ignored cap is observable.

### Fixed

- Malformed upstream data from the Codex backend (a bad JSON body or a malformed
  SSE stream) maps to a `502 upstream_error` instead of throwing out of the
  async Express handler, which left the client connection hanging indefinitely.
- Non-2xx Codex passthrough preserves the upstream content-type instead of
  hardcoding `text/plain`, which broke SDK clients that parse errors by
  content-type.

---

## [0.8.3] — 2026-08-04

### Fixed

- Accounts added while the proxy is running (`accounts add`, `add-openai`,
  `login-openai`) are now loaded into the live pool immediately — routable and
  visible in `accounts list` without a restart. Previously only removals were
  applied at runtime; adds required restarting the proxy. When no proxy is
  running the add still falls back to a plain disk write.

---

## [0.8.2] — 2026-08-03

### Fixed

- The interactive status dashboard no longer crashes when model-scoped usage
  reports an unknown reset timestamp as zero.

### Internal

- GitHub Actions bumped to v7.
- The Codex config-path test uses the platform-native location instead of a
  hardcoded POSIX path.

---

## [0.8.1] — 2026-08-03

### Fixed

- Anthropic model-scoped usage rows using the current nested `scope.model`
  shape are parsed correctly, so exhausting Fable capacity no longer creates
  an account-global cooldown that also blocks Opus routing.

### Changed

- Hosting guidance about sharing accounts across a team was removed from the
  docs.

### Internal

- CI installs with pnpm and runs the suite across the supported Node versions.

---

## [0.8.0] — 2026-08-01

### Added

- **Model-aware Anthropic allowance routing.** Requested Messages models now
  participate in account eligibility and headroom ranking through dynamic
  model-scoped weekly limits. Account-based session affinity is retained while
  the bound account can serve the requested model.
- Authenticated dashboard, health, and accounts views now show safe global and
  model-scoped capacity, usage freshness, paid-extra state, and global or
  requested-model cooldown summaries.

### Changed

- Anthropic cooldowns, upstream quota exhaustion, disabled or unhealthy state,
  and invalid authentication are hard routing exclusions. The only fallback is
  an explicit bypass of configured per-account percentage caps when every
  otherwise eligible account is capped.
- Usage snapshots refresh in memory from Anthropic's internal OAuth usage
  endpoint with bounded concurrency, timeout, and backoff, while response
  headers remain the graceful-degradation source when that endpoint is
  unavailable.
- The README leads with the fork's positioning, and the account-sharing use
  case was dropped.

### Fixed

- When all accounts are hard-blocked, the router now returns a local
  Anthropic-shaped 429 when any blocker is rate-limit or quota related, adding
  the earliest trustworthy `Retry-After` only when known. A 503 is used only
  for entirely non-rate-limit unavailability. These local errors make no
  Anthropic Messages request, and fallback no longer sends requests to cooling
  or upstream-rate-limited accounts.
- `accounts remove` now removes the account from the running proxy instead of
  only rewriting `accounts.json`, so a removed account stops being routed
  without a restart.
- A per-account cap of 100% is no longer treated as over-cap at full
  utilization, so sessions on accounts running on paid extra usage stay sticky
  on their bound account.

### Internal

- Package management switched from npm to pnpm (`pnpm-lock.yaml`,
  `pnpm-workspace.yaml`).

---

## [0.7.0] — 2026-07-26

First release of `@timo972/cc-router`, an independently maintained fork of
[VictorMinemu/CC-Router](https://github.com/VictorMinemu/CC-Router). Adds
cache-aware session routing and a round of security hardening.

### ⚠️ Breaking

- **The package moved to `@timo972/cc-router`.** The old package name is no
  longer used by this project. Reinstall rather than upgrade in place:

  ```bash
  npm uninstall -g ai-cc-router
  npm install -g @timo972/cc-router
  ```

  Update checks and the CLI's install hints now resolve against the new name.
  Existing `~/.cc-router` configuration and accounts are unaffected.

- **Auto-update is off by default.** New releases are announced but not
  installed. Opt back in with `autoUpdate: true` in `~/.cc-router/config.json`
  or `CC_ROUTER_AUTO_UPDATE=1`.

- **Server mode now requires a proxy secret.** The "skip — no password" option
  is gone, and the router refuses to bind a non-loopback interface without a
  secret. Loopback-only setups are unchanged.

- **Telemetry is opt-in.** Nothing is sent unless you run
  `cc-router telemetry on`.

### Added

- **Cache-aware session routing.** Requests from one Claude Code session stay on
  one account, preserving prompt-cache locality instead of scattering a
  conversation's shared prefix across per-account caches. New sessions are
  placed by fewest in-flight requests, then fewest bound sessions, then most
  rate-limit headroom, with a rotating round-robin tie-break.
- **Load-aware account leases** with ownership-checked acquisition and release,
  so concurrent streams cannot corrupt each other's account state.
- **Passive stream lifecycle diagnostics** on `cc-router status --json` and
  `/cc-router/health`, for diagnosing stalled streams without buffering or
  altering response bytes.
- **[docs/session-routing.md](docs/session-routing.md)** — operational guide for
  running the router across a team.

### Changed

- Streaming stays byte-transparent: no synthetic `message_stop`, and no retry
  once response bytes have started. `proxyRequestTimeoutMs` now covers only the
  pre-header phase and is disarmed once a response begins, so long thinking
  pauses are no longer cut off.
- `cc-router configure` manages Claude Code's event- and byte-level stream idle
  watchdogs at 30 minutes. Restart running Claude Code processes to pick them up.
- Unauthenticated `/cc-router/health` returns only `{status}`; the account
  inventory and recent logs require the proxy secret.
- `~/.cc-router` is created `0700`; `accounts.json` and `config.json` are written
  `0600`, so other local users can no longer read OAuth tokens or the secret.

### Fixed

- Concurrent SSE streams are routed per Claude session rather than sharing state.
- Token refresh serializes account ownership and joins an in-flight refresh
  during request preparation, instead of racing a second refresh.
- Refresh ownership is reserved across account deletion.
- Claude config mutations are guarded and schema-validated, and watchdog backups
  survive the config lifecycle.
- Idle session counts expire on read rather than accumulating.
- SSE lifecycle line retention is bounded.
- Deflaked the started-stream timeout assertion, which allowed only 50 ms for the
  upstream response and failed under parallel CI load.

### Security

- Strict semver validation on registry responses before the version reaches a
  child process, and `shell:true` dropped from the update spawn — closes a
  Windows command-injection path.
- Release pipeline publishes with `--provenance` under least-privilege
  permissions, with actions pinned by commit SHA.
- mitmproxy root CA can now be removed at teardown (`cc-router client disconnect`)
  instead of leaving a trusted root installed permanently.
- Docker runs as non-root with digest-pinned images, `cap_drop: ALL`,
  `no-new-privileges`, loopback-bound ports, and a required `LITELLM_MASTER_KEY`.
  `--detailed_debug` was dropped — it logged the injected OAuth bearer.
- `docs/security.md` corrected on telemetry, file permissions, and TLS.
- `http-proxy-middleware` 3.0.5 → 3.0.7 for GHSA-gcq2-9pq2-cxqm (high). The
  affected APIs are not used here.

[Unreleased]: https://github.com/Timo972/cc-router/compare/v0.13.1...HEAD
[0.13.1]: https://github.com/Timo972/cc-router/releases/tag/v0.13.1
[0.13.0]: https://github.com/Timo972/cc-router/releases/tag/v0.13.0
[0.12.4]: https://github.com/Timo972/cc-router/releases/tag/v0.12.4
[0.12.3]: https://github.com/Timo972/cc-router/releases/tag/v0.12.3
[0.12.2]: https://github.com/Timo972/cc-router/releases/tag/v0.12.2
[0.12.1]: https://github.com/Timo972/cc-router/releases/tag/v0.12.1
[0.12.0]: https://github.com/Timo972/cc-router/releases/tag/v0.12.0
[0.11.0]: https://github.com/Timo972/cc-router/releases/tag/v0.11.0
[0.9.0]: https://github.com/Timo972/cc-router/releases/tag/v0.9.0
[0.8.3]: https://github.com/Timo972/cc-router/releases/tag/v0.8.3
[0.8.2]: https://github.com/Timo972/cc-router/releases/tag/v0.8.2
[0.8.1]: https://github.com/Timo972/cc-router/releases/tag/v0.8.1
[0.8.0]: https://github.com/Timo972/cc-router/releases/tag/v0.8.0
[0.7.0]: https://github.com/Timo972/cc-router/releases/tag/v0.7.0
