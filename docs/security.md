# Security

## Token storage

OAuth tokens are stored in `~/.cc-router/accounts.json` on your local machine — **never in the repository**.

The file contains:
```json
[
  {
    "id": "max-account-1",
    "accessToken": "sk-ant-oat01-...",
    "refreshToken": "sk-ant-ort01-...",
    "expiresAt": 1748658860000,
    "scopes": ["user:inference", "user:profile"]
  }
]
```

OpenAI subscription records use the same file but are tagged with a provider:

```json
{
  "id": "openai-primary",
  "provider": "openai_subscription",
  "accessToken": "eyJ...",
  "refreshToken": "...",
  "expiresAt": 1999999999000,
  "scopes": ["openid", "profile", "email", "offline_access"]
}
```

**Protect this file:** anyone with access to it can make API requests on behalf of your Claude Max or OpenAI ChatGPT/Codex subscription accounts.

### File permissions

`~/.cc-router/` is created as `0700` and `accounts.json` / `config.json` are
written `0600` (owner read/write only) on both Linux and macOS — the atomic
temp file is created `0600` and `chmod`ed defensively before the rename. On
Windows the POSIX mode is not enforced by the filesystem; the files live under
your user profile and are protected by the profile ACL.

### Never commit tokens

`accounts.json` is in `.gitignore`. Double-check before any commit:
```bash
git status  # accounts.json should not appear
```

---

## Atomic writes

When tokens are refreshed, cc-router writes to a temporary file first and then renames it to `accounts.json`. This prevents file corruption if the process is killed mid-write — a corrupted `accounts.json` would lock you out of all accounts permanently.

---

## System call security

When extracting tokens on macOS, cc-router calls:
```
security find-generic-password -s "Claude Code-credentials" -w
```

This uses `execFile` (not `exec` or `execSync`), passing arguments as a fixed array — **no shell interpolation, no injection risk**. The command only reads from the Keychain; it does not modify anything.

---

## Network

cc-router only makes outbound connections to:

| Host | Purpose |
|------|---------|
| `api.anthropic.com` | Forwarding Claude Code requests (standalone mode) |
| `claude.ai` | Anthropic OAuth token refresh |
| `chatgpt.com` | OpenAI Codex subscription Responses route |
| `auth.openai.com` | OpenAI subscription OAuth token refresh |
| `localhost:4000` | LiteLLM (full mode only) |
| `registry.npmjs.org` | Update **check** (version lookup only; installs are manual by default) |
| `eu.i.posthog.com` | Telemetry when enabled: analytics and sanitized exceptions (`/batch/`), OTLP traces and logs (`/i/v1/traces`, `/i/v1/logs`) |

## Telemetry

Telemetry is **on by default for fresh installations**; an existing persisted
opt-out stays off after upgrade. Disable it persistently with
`cc-router telemetry off`, or for one process with `DO_NOT_TRACK=1` or
`CC_ROUTER_TELEMETRY=0`. Environment variables can only turn it off. Turning it
off stops new capture immediately and discards queued records; a request already
in flight cannot be recalled. The endpoint is hardcoded and cannot be
redirected.

**What is sent:** closed-schema records rebuilt from an allowlist immediately
before export — sampled proxy spans, setup/runtime diagnostics, a few lifecycle
events, and sanitized exceptions whose message is a fixed reason code. A random
installation UUID is the only stable identifier; it is not derived from any
user, account, host, or machine identity. No PostHog Person profile is created
and GeoIP enrichment is disabled. Your IP is visible to the endpoint at the
network layer, as with any HTTPS request, but is not part of the payload.

**What is never sent:** prompts, request/response bodies, headers, URLs, OAuth
tokens, account or session identifiers, email addresses, hostnames, absolute
paths, raw error messages. Console output and local logs are not forwarded.
See [telemetry.md](telemetry.md) for the exhaustive inventory.

---

## Transport security (TLS)

CC-Router listens over **plain HTTP** and binds to `127.0.0.1` by default, which
is safe for a single machine. It does **not** terminate TLS itself.

If you serve other devices (server mode / client mode), the proxy secret is sent
as `Authorization: Bearer <secret>` and **all prompts and responses travel in
cleartext** on the hop between client and CC-Router (the upstream hop to
Anthropic/OpenAI is always HTTPS). Anyone on the network path — same LAN, a VPS
neighbour, or an on-path attacker — can read the secret and the traffic, and
replay the secret.

**Requirement for non-loopback use:** put CC-Router behind a TLS-terminating
reverse proxy and give clients the `https://` URL. Minimal Caddy example:

```
proxy.example.com {
    reverse_proxy 127.0.0.1:3456
}
```

Then bind CC-Router to localhost (default) and let Caddy/nginx/Cloudflare Tunnel
handle TLS. Server mode also **requires** a proxy secret — CC-Router refuses to
bind a non-loopback interface without one.

A reverse proxy forwards the public name (`proxy.example.com`) in the `Host`
header. With a proxy secret that works as is. Without one, CC-Router answers
only to loopback names (see below), so give it a secret.

---

## Browser and DNS-rebinding protection

Binding to loopback keeps other machines out, but not the web pages open in
your own browser. Three checks run before any route:

**Host check (only when no proxy secret is configured).** Every request must
name `localhost`, `127.0.0.1` or `[::1]` in its `Host` header (any port, any
letter case). Anything else gets `403`. This stops DNS rebinding, where a page
points its own hostname at 127.0.0.1 to talk to the proxy as if it were
same-origin: the browser still sends the page's hostname in `Host`. If you
reach the local proxy under another name that resolves to this machine, for
example `host.docker.internal` from a dev container, add it to
`~/.cc-router/config.json`:

```json
{ "allowedHosts": ["host.docker.internal"] }
```

A proxy behind Caddy or `tailscale serve`, or one reached by a `*.local` name,
needs its name there too. Entries are hostnames; a port or IPv6 brackets are
ignored. The file is read at startup, so restart CC-Router after changing it.
With a proxy secret configured the Host check is off: LAN clients use LAN names,
and the secret protects them.

**Origin check on `/v1/*` (only when no proxy secret is configured).** Inference
runs on your accounts, so without a secret a web page on another site must not
reach it. A request whose `Origin` hostname is neither loopback nor in
`allowedHosts` gets `403`, its CORS preflight included, and so does one without
an `Origin` that the browser marks `Sec-Fetch-Site: cross-site`. A web UI on
another local port (`http://localhost:5173`) keeps working. For a browser
extension or a desktop app with its own origin, add the part after `://` to
`allowedHosts` (`chrome-extension://<id>` becomes `<id>`), or configure a proxy
secret, which turns this check off. `Origin: null` (a page opened from disk)
cannot be allowed and needs the secret.

Claude Desktop requests can carry browser headers of their own. The
[interceptor](claude-desktop.md) vouches for the ones it redirects with an
`x-cc-router-interceptor` header, which CC-Router removes before forwarding. A
web page cannot send that header: it would need a CORS preflight, and that is
refused.

**Cross-site check on `/cc-router/*` (always).** The management routes
(accounts, refresh, usage reset, models, usage, health) refuse requests that a
browser marks as coming from another site: `Sec-Fetch-Site` other than
`same-origin` or `none`, or an `Origin` whose hostname is not loopback or in
`allowedHosts` (`Origin: null` included). Without it, any page could fire a
body-less `fetch(..., { method: "POST", mode: "no-cors" })` at
`http://localhost:3456/cc-router/refresh`.

The terminal dashboard, the CLI, Claude Code, Codex, the SDKs outside a browser
and tools like curl send neither header and are not affected by either check.

Refused requests get `403` with an Anthropic-style error body on `/v1/*` and
`{"error": "..."}` elsewhere.

## Forwarded requests

Requests under `/v1` are forwarded with the token of the account CC-Router
picked. Requests it does not handle itself (paths outside `/v1` and
`/cc-router`, for example the LiteLLM UI) are forwarded to `api.anthropic.com`
or LiteLLM as they are. Before forwarding either kind, CC-Router removes
`Authorization` and `x-api-key` when they carry the proxy secret, so the secret
never reaches a third party. Other credentials, such as a LiteLLM key, are
forwarded as before.

---

## Claude Desktop interceptor

The mitmproxy addon that redirects Claude Desktop (see
[claude-desktop.md](claude-desktop.md)) has to present the proxy secret, so it
is written to `~/.cc-router/interceptor/addon.py` with the secret embedded and
mode `0600` (directory `0700`). The auto-start definitions (the macOS
LaunchAgent plist, the systemd user unit, the Windows `Run` value) only carry
the target URL, never the secret.

Versions up to 0.13.1 also wrote the secret into those definitions, and updating
the package does not touch installed ones. `cc-router client start-desktop`
rewrites such an entry, and `cc-router client status` points it out until then.
The values in `addon.py` win over the environment, so an old entry cannot bring
back a secret that has changed since.

`cc-router client stop-desktop` and `disconnect` stop the process named in
`mitmdump.pid` only after checking that it still is mitmdump (`tasklist` on
Windows, `ps` on macOS/Linux); a PID reused by another program after a reboot
is left alone and the stale file removed.

Trusting the mitmproxy root CA lets mitmproxy read Claude Desktop's TLS
traffic, and its private key sits in `~/.mitmproxy`. Where it is trusted:

| Platform | Trust store | Privileges |
|---|---|---|
| Windows | Current user's Root store (`certutil -user`) | None; Windows asks you to confirm |
| macOS | System keychain (machine-wide) | `sudo` |
| Linux | `/usr/local/share/ca-certificates` (machine-wide) | `sudo` |

`cc-router client disconnect` offers to remove it (on Windows from the user
store and, for installs made by older versions, the machine store).

---

## Docker

In Docker mode, `accounts.json` is mounted from the host into the container. The container runs as the `node` user (non-root). The Dockerfile uses a minimal `node:22-alpine` image.

**Do not push a custom Docker image containing accounts.json** — the `.dockerignore` excludes it, but verify before any custom builds.

---

## Threat model

| Threat | Mitigation |
|--------|-----------|
| accounts.json leaked | `.gitignore`, `0600` permissions, stored outside repo |
| Process killed mid-refresh | Atomic write (tmp + rename) |
| Concurrent refresh calls | Per-account lock (`Map<id, Promise>`) |
| Shell injection in Keychain read | `execFile` with fixed arg array |
| Malicious body parsing | No `express.json()` on proxy routes |
| OpenAI and Anthropic tokens mixed | Provider-tagged records; OpenAI accounts are loaded outside the Anthropic pool |
| OpenAI refresh token rotation loss | Refreshes persist the rotated token immediately while preserving other providers |
| DNS rebinding from a web page | Without a proxy secret only loopback `Host` names (plus `allowedHosts`) are served |
| Cross-site requests from a web page | `/cc-router/*` refuses `Sec-Fetch-Site: cross-site`/`same-site` and a foreign `Origin` |
| Inference started by a web page | Without a proxy secret `/v1/*` refuses a foreign `Origin` |
| Proxy secret forwarded upstream | `Authorization`/`x-api-key` carrying the secret are removed before any request is proxied |
| Proxy secret in world-readable service files | Only the `0600` interceptor addon holds it |
| Stale `mitmdump.pid` naming another process | Process identity checked before it is signalled |
