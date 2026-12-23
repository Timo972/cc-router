# Troubleshooting

## Claude Code is not connecting to the proxy

**Check if the proxy is configured:**
```bash
cc-router configure --show
```

Expected output:
```
Claude Code is configured to use cc-router:
  ANTHROPIC_BASE_URL  = http://localhost:3456
  ANTHROPIC_AUTH_TOKEN = proxy-managed
```

If it's not configured, run:
```bash
cc-router configure
```

**Check if the proxy is running:**
```bash
cc-router status --json
```

If you get "Cannot connect", start it:
```bash
cc-router start
# or re-answer the run-mode prompts and pick background + start on boot:
cc-router start --reconfigure
```

---

## Port already in use (EADDRINUSE)

`cc-router start --foreground` stops with
`Error: listen EADDRINUSE: address already in use 127.0.0.1:3456`. A background
start reports that the process started but is not responding, and
`cc-router logs` shows the same error.

If the port belongs to a cc-router that is already running (`cc-router status`
connects to it), use that one or stop it with `cc-router stop`. Otherwise find
the process that holds the port:

```bash
# macOS / Linux
lsof -nP -iTCP:3456 -sTCP:LISTEN
# Linux without lsof
ss -ltnp | grep 3456
```

```powershell
# Windows, PowerShell
Get-NetTCPConnection -LocalPort 3456 -State Listen | Select-Object LocalAddress, OwningProcess
Get-Process -Id <OwningProcess>
```

```bat
:: Windows, cmd (the PID is the last column)
netstat -ano | findstr :3456
tasklist /FI "PID eq <pid>"
```

End that process (`kill <pid>`, `Stop-Process -Id <pid>` or
`taskkill /PID <pid>`), or run the router on another port and point your clients
at it:

```bash
cc-router start --port 3457
cc-router configure --port 3457         # Claude Code
cc-router configure codex --port 3457   # Codex CLI, if you use it
cc-router status --port 3457
```

`--port` applies to background and foreground runs; the auto-start service
ignores it. To change the default port of every command, set `PORT` (see
[environment variables](cli-reference.md#environment-variables)).

---

## Refusing to bind without a proxy secret

```
✗ Refusing to bind 0.0.0.0:3456 without a proxy secret.
```

The proxy is set to listen on the network (server mode, or `HOST` set to a
non-loopback address) but has no password, so anyone who can reach the port
could use your accounts. It exits instead of starting. An interactive
`cc-router start` asks for a password when server mode has none, but
`--foreground`, the auto-start service and a `HOST` you set yourself do not ask;
in the background the message ends up in `cc-router logs`.

Set a password and start again:

```bash
cc-router configure --generate-password   # or: --set-password <secret>
cc-router start
```

Or keep the router on localhost: unset `HOST`, or run
`cc-router start --reconfigure` and answer no to server mode. Clients on other
devices need the password; see the next section.

---

## Invalid or missing proxy authentication token

```json
{"type":"error","error":{"type":"authentication_error","message":"Invalid or missing proxy authentication token"}}
```

This 401 comes from the router itself, not from Anthropic or OpenAI: the router
has a password and the client sent none or the wrong one. Every client needs
the current password:

- **Claude Code on this machine:** `cc-router configure` writes it to
  `ANTHROPIC_AUTH_TOKEN` in `~/.claude/settings.json`; `cc-router configure --show`
  shows the current value.
- **Claude Code on another device (client mode):** run
  `cc-router client connect <url> --secret <password>` again.
- **Codex CLI:** set `CC_ROUTER_TOKEN` to the password in the terminal you start
  Codex from; see [Codex CLI & OpenAI](codex.md#when-the-router-has-a-password).
- **Other clients:** send `Authorization: Bearer <password>` or
  `x-api-key: <password>`.

The proxy reads its password only when it starts. After
`cc-router configure --generate-password`, `--set-password` or
`--remove-password`, restart it (`cc-router stop`, then `cc-router start`), then
restart running Claude Code and Codex sessions so they pick up the new value.

---

## 401 Unauthorized errors

Any other 401 comes from the provider: the account's OAuth token is invalid or
expired.

**Check token expiry:**
```bash
cc-router status --json | python3 -m json.tool
# Look at accounts[].expiresInMs
```

**Force a refresh:** restart the proxy. It refreshes all tokens on startup:
```bash
cc-router stop && cc-router start
```

**If the refresh token itself expired**, sign the account in again under the
same id:
```bash
cc-router accounts reauth <id>
```

---

## 429 Rate limit errors

Do not assume every 429 is a short requests-per-minute throttle. Anthropic can
exhaust a model-scoped weekly allowance while the account's overall weekly
utilisation is still below 100%. For example, an account can show 67% overall
weekly use while the requested model family is already at 100%.

Inspect the authenticated dashboard or `cc-router status --json`. In the
dashboard, press `Tab` to focus ACCOUNTS and select the account: the rows under
it show the requested model's capacity, its snapshot freshness, and its reset or
cooldown. The row distinguishes included allowance, paid-extra use, an
applicable requested-model cooldown, and stale or unavailable usage data. An
account in a global cooldown has a yellow `◌` dot, and its `↻5h` cell shows
when that cooldown ends. A requested-model cooldown shows only in the rows
under the selected account, because the account still serves other models.

When Anthropic returns a 429 before any response byte has reached the client,
cc-router puts that account on a cooldown (global, or only for the requested
model when that is unambiguous), drops the session's binding, and retries the
same request on another eligible account, up to 3 upstream attempts in total.
A 5xx is retried as well. The client sees the 429 only when no other
account is eligible or every attempt failed; that last upstream response is
then passed through unchanged. A response that has already started streaming
is never retried. This failover is on by default. With `"autoFailover": false`
in `~/.cc-router/config.json` (and a restart), every 429 passes straight
through and the client owns all retries. See
[session routing](session-routing.md#failure-handling).

When all configured accounts are already hard-blocked, cc-router does not call
Anthropic. It returns a local Anthropic-shaped 429 whenever any account has a
rate-limit or quota blocker. The response includes `Retry-After` only when the
router knows a trustworthy unblock time; without one, it remains a 429 without
that header. A local 503 means the accounts were unavailable entirely for
non-rate-limit reasons, such as all being disabled or unhealthy. Wait for the
reported time when present or make another account with allowance available.
If recent activity shows `no-eligible:rate-limited`, the 429 was generated
locally; an original upstream 429 remains byte-transparent.

If usage is marked stale or unavailable, the internal Anthropic OAuth usage
endpoint could not be refreshed. The router keeps conservative stale exhaustion
evidence until reset and otherwise falls back to global response-header state;
it does not treat stale paid-extra state as spend authorization. Repeated
refresh failures back off automatically.

What you can do: wait for the `Retry-After` time or the reset shown in
`cc-router status`, or add more accounts so failover has somewhere to go:
```bash
cc-router accounts login
```

Configured per-account caps are soft and may be bypassed only when every
otherwise usable account is capped. They do not bypass upstream cooldowns or
effective quota exhaustion. See [session routing](session-routing.md#upstream-allowance-and-cooldowns)
for the complete distinction.

---

## Streaming (SSE) is broken or incomplete

This usually means a body-parsing middleware is interfering with the proxy.

If you're running cc-router behind another proxy (e.g. nginx), make sure:
- `proxy_buffering off` is set in nginx
- `X-Accel-Buffering: no` header is forwarded

cc-router itself does not buffer SSE: `selfHandleResponse` is always `false`.

---

## Response stalled mid-stream

CC-Router keeps passive lifecycle details on recent route entries returned by `cc-router status --json` and the `/cc-router/health` endpoint. Inspect the entry's `streamLifecycle` object:

- `sawMessageStop: true`, `upstreamEnd: true`, and `downstreamFinish: true` indicate a normally completed SSE response.
- `upstreamAborted: true` identifies termination by the upstream response.
- `downstreamClose: true` with `downstreamFinish: false` identifies downstream cancellation, such as a client disconnect.
- A missing `message_stop` is diagnostic evidence only. CC-Router never synthesizes a terminal event or changes the response body based on this flag.

Streaming remains byte-transparent, and these diagnostics never retain response payload content or session IDs. If you changed Claude Code's stream idle watchdog configuration, restart existing Claude Code processes so they inherit the new values. When an outer reverse proxy is present, also check its response-body idle timeout separately from CC-Router's pre-header `proxyRequestTimeoutMs`.

---

## Claude Code ignores the proxy after system restart

The proxy is not set to auto-start. Either:

```bash
# Option A: manual start after reboot
cc-router start

# Option B: start the proxy now and after every reboot
cc-router start --autostart
```

On Windows the entry can also be switched off under Task Manager > Startup apps
("CC-Router"). `cc-router start --autostart` says so if that is the case.

---

## `cc-router setup` doesn't find tokens on macOS

Claude Code must be logged in before running setup:
```bash
claude login          # log in with your Max account
cc-router setup       # now it can read from Keychain
```

If the Keychain entry is locked, the `security` command will prompt for your macOS password.

---

## Reporting a setup or runtime failure

Unexpected failures print a random diagnostic ID beside the local error. The
same ID travels with the sanitized remote exception, so quoting it in an issue
lets a maintainer find the safe record while your reviewed local log excerpt
supplies the details telemetry deliberately omits. The ID is not the
installation pseudonym and is never reused.

Attach only the relevant local log lines after removing tokens, account
details, paths, and prompts. Never post `accounts.json`, OAuth responses, or a
full unreviewed log.

Check the effective telemetry state with `cc-router telemetry status`.
`cc-router telemetry off`, `DO_NOT_TRACK=1`, or `CC_ROUTER_TELEMETRY=0` disables
it; see [telemetry.md](telemetry.md) for the complete inventory.

---

## Docker: cc-router container exits immediately

Check logs:
```bash
cc-router docker logs --service cc-router
# or: docker compose logs cc-router
```

Most likely cause: `accounts.json` is not mounted or is empty. Verify:
```bash
ls -la ~/.cc-router/accounts.json
cat ~/.cc-router/accounts.json
```

---

## Docker: LiteLLM fails to start

Check logs:
```bash
cc-router docker logs --service litellm
```

Common causes:
- `LITELLM_MASTER_KEY` not set in `.env`
- Port 4000 already in use (`lsof -i:4000`)
- Image pull failed (no internet, or image tag changed)

To use a specific LiteLLM version, edit `docker-compose.yml`:
```yaml
image: ghcr.io/berriai/litellm:v1.72.0  # pin a specific version
```

---

## `/rc` (Remote Control) is not available

Claude Code turns Remote Control off while it runs through a proxy. Start the
session you want on your phone with:

```bash
cc-router rc
```

See [Remote Control](remote-control.md) for moving a conversation over, limits
and sign-in problems.

---

## How do I go back to using Claude Code normally?

```bash
cc-router revert
```

This stops the proxy and removes cc-router's settings from `~/.claude/settings.json`. Claude Code will use its normal authentication on the next launch.
