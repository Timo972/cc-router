# OAuth Tokens — How they work

## API keys vs OAuth tokens

Claude Code supports two types of credentials:

| Type | Prefix | Set via | Sent as |
|------|--------|---------|---------|
| API key | `sk-ant-api03-` | `ANTHROPIC_API_KEY` | `X-Api-Key` header |
| OAuth token | `sk-ant-oat01-` | `ANTHROPIC_AUTH_TOKEN` or login | `Authorization: Bearer` header |

**Claude Max subscriptions use OAuth tokens**, not API keys. When you run `claude login`, Claude Code performs an OAuth PKCE flow and stores the resulting access and refresh tokens.

## Token lifetime

| Token | Lifetime | What happens when it expires |
|-------|----------|------------------------------|
| Access token | ~8 hours | Must be refreshed using the refresh token |
| Refresh token | Weeks/months | Requires a full re-login (`cc-router accounts reauth <id>`) |

**Critical:** refresh tokens **rotate** on every use. Each time cc-router refreshes an access token, the old refresh token is invalidated and replaced with a new one. If the new refresh token is not saved immediately, you lose access permanently.

cc-router handles this automatically with atomic file writes.

## Where Claude Code stores tokens

### macOS
Tokens are stored in the encrypted macOS Keychain:
```bash
security find-generic-password -s 'Claude Code-credentials' -w
```

Output (JSON):
```json
{
  "accessToken": "sk-ant-oat01-...",
  "refreshToken": "sk-ant-ort01-...",
  "expiresAt": "2026-04-04T06:23:45.000Z",
  "scopes": ["user:inference", "user:profile"]
}
```

### Linux / Windows
Tokens are stored in `~/.claude/.credentials.json`:
```bash
cat ~/.claude/.credentials.json | python3 -m json.tool
```

Output:
```json
{
  "claudeAiOauth": {
    "accessToken": "sk-ant-oat01-...",
    "refreshToken": "sk-ant-ort01-...",
    "expiresAt": 1748658860000,
    "scopes": ["user:inference", "user:profile"]
  }
}
```

## Adding multiple accounts

To add a second Claude Max account, sign it in from cc-router:

```bash
cc-router accounts login claude --id max-2
```

cc-router drives the sign-in, reads the resulting credentials out of the
Keychain (macOS) or `~/.claude/.credentials.json` (Linux/Windows) and stores
them under the id you gave. Repeat it per account; there is no need to log out
and back in between them. If you already hold credentials elsewhere — a running
Claude Code login, or tokens you can paste — `cc-router accounts add claude`
imports those instead of starting a new sign-in.

## Signing in from cc-router

`cc-router accounts login claude` runs `claude auth login --claudeai` for you and
imports the result. Claude Code on this machine ends up logged in as the last
account you signed in; Claude Code routed through cc-router does not use that
login, so nothing breaks, but `claude` run directly will act as that account.

`cc-router accounts login claude --long-lived` runs `claude setup-token` instead.
The resulting token is valid for one year, has no refresh token and carries the
`user:inference` scope only. Such an account routes normally, shows as
`token-only`, gets no usage snapshot or identity metadata (rate limiting falls
back to response headers), and needs a new sign-in when it expires — cc-router
marks it `re-auth required` at that point.

`cc-router accounts reauth <id>` looks up the account's provider and cached
email and runs the matching sign-in with the email prefilled. In the dashboard,
select the account and press `l`.

## Token scopes

cc-router requires these scopes:
- `user:inference` — make API requests
- `user:profile` — identify the account

If a refresh returns a token without `user:inference`, requests will fail with `403 Forbidden`.

## How cc-router refreshes tokens

cc-router uses the official Claude Code OAuth client ID to refresh tokens:

```
POST https://console.anthropic.com/api/oauth/token
Content-Type: application/json

{
  "grant_type": "refresh_token",
  "refresh_token": "sk-ant-ort01-...",
  "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
}
```

The refresh loop runs every 5 minutes and refreshes any token expiring within 10 minutes. New tokens are written atomically (write to `.tmp`, rename) to prevent file corruption.

A request waits for a refresh only when its token cannot be sent as it is (expired, in its last minute, or answered with 401), and never past 15 seconds after that refresh started. The refresh itself keeps running for up to 2 minutes, because the old refresh token may already be invalid by then: a late answer is still saved. Until it arrives, an account without a usable token is out of rotation.

After a successful refresh, the same account is not refreshed again for 4 minutes. A token that cannot be sent as it is, and a refresh you start yourself (dashboard or API), are exempt.

## OpenAI ChatGPT/Codex subscription tokens

Codex subscription auth is a separate provider path from Claude auth. OpenAI subscription records in CC-Router are tagged with:

```json
{
  "provider": "openai_subscription"
}
```

These records are not loaded into the Anthropic token pool. They are used by the OpenAI Responses-compatible `/v1/responses` route and by `/v1/messages` requests that explicitly select an `openai/*` model.

Recommended login:

```bash
cc-router accounts login openai
```

This uses the Codex device-code flow documented by OpenAI's Codex app-server auth surface: CC-Router requests a one-time code from `https://auth.openai.com/api/accounts/deviceauth/usercode`, polls for authorization, exchanges the authorization code at `https://auth.openai.com/oauth/token`, and saves the resulting OpenAI subscription tokens.

To add one manually for debugging:

```bash
cc-router accounts add openai
```

The command validates the record shape and appends or replaces only the matching OpenAI account. Anthropic token refreshes preserve OpenAI records in `accounts.json`.

OpenAI subscription refreshes use:

```http
POST https://auth.openai.com/oauth/token
Content-Type: application/x-www-form-urlencoded
```

with `grant_type=refresh_token`. Refreshes are also deduplicated per account so two simultaneous requests cannot spend the same rotating refresh token at the same time.

The proxy refreshes OpenAI subscription tokens in two places:

- before forwarding a request when the access token expires within 10 minutes
- in a background loop every 5 minutes while the proxy is running

Successful refreshes are persisted atomically and preserve Claude account records in the same `accounts.json` file.

Treat OpenAI Codex refresh tokens as account credentials. Do not copy `~/.codex/auth.json` into bug reports, commits, logs, screenshots, or shared chat threads.

## OpenAI subscription recovery

OpenAI subscription credentials are kept separate from routing state. A documented
permanent refresh rejection (such as `invalid_grant`) quarantines the in-memory
account without changing its user-owned `enabled` setting. It remains out of
rotation even after ordinary cooldowns expire, and becomes routable again only
after a successful credential refresh or replacement. Transient transport,
usage-endpoint, and single upstream-request failures do not permanently disable
an account.

Quarantine is runtime-only: restarting the router reloads credentials without
the previous quarantine state. Replace rejected credentials before restarting
if the account should stay usable. Health reports `authState: "quarantined"`
and a safe `authFailure` category; usage authentication failures are advisory
and do not override the account's enabled setting.

The existing proxy request timeout also bounds Codex response headers and
each pending upstream body read. Progressing streams can run longer than that
interval, and time waiting for downstream drain does not count as upstream
inactivity. OAuth refresh has a separate 15-second deadline covering headers
and the JSON response body. A failed partial stream closes the connection so
clients can detect truncation.

Deleting and re-adding an account with valid credentials also clears its runtime
quarantine without restarting the router. Quarantined accounts are still checked
by the existing background refresh loop, allowing a successful refresh to recover
them; repeated permanent rejections remain excluded from inference routing.
