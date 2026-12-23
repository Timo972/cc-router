import type { Account, OAuthTokens, RefreshResponse } from "./types.js";
import { isTokenOnly } from "./types.js";
import { writeAnthropicAccountsPreservingOtherProviders, serialize } from "../config/manager.js";
import { logRefresh } from "./logger.js";
import { stats } from "./stats.js";
import { createHeaderDeadline } from "./transport-timing.js";
import { RETRY_REFRESH_TIMEOUT_MS } from "./upstream-retry.js";
import {
  classifyExpectedRuntimeFailure,
  httpOutcome,
  recordRuntimeError,
  recordUpstreamStatus,
  withTelemetrySpan,
  type ActiveTelemetrySpan,
} from "../telemetry/facade.js";

/**
 * Official Claude Code CLI client_id for the OAuth PKCE flow.
 * Source: extracted from Claude Code auth flow.
 * Update this if Anthropic changes it in a future Claude Code version.
 */
const CLAUDE_CODE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/**
 * Primary OAuth token endpoint.
 * Alternative: https://claude.ai/v1/oauth/token
 */
const TOKEN_ENDPOINT = "https://claude.ai/v1/oauth/token";

/** Refresh 10 minutes before expiry */
const REFRESH_BUFFER_MS = 10 * 60 * 1000;

/** Check every 5 minutes */
const CHECK_INTERVAL_MS = 5 * 60 * 1000;

/** A token this close to expiry could lapse before the request reaches Anthropic. */
const ACCESS_TOKEN_EXPIRY_SKEW_MS = 60_000;

/**
 * The provisional lifetime of a token granted without a usable `expires_in`:
 * inside the refresh window, so the next check renews it, and still longer
 * than one check interval before requests would have to wait for it.
 */
const UNKNOWN_LIFETIME_MS = REFRESH_BUFFER_MS - ACCESS_TOKEN_EXPIRY_SKEW_MS;

/**
 * An upstream 401 this soon after a successful refresh is not taken as proof
 * that the new token is bad: the request may have carried the previous token,
 * or the 401 has another cause. Rotating again would not help.
 */
export const MIN_UPSTREAM_401_REFRESH_INTERVAL_MS = 60_000;

/**
 * A token inside the refresh window is not refreshed again this soon after a
 * successful refresh. A token granted for less than the window (or without a
 * usable `expires_in`) is due from the start, so every request used to rotate
 * it. One minute shorter than the loop's interval, so the next check still
 * renews it.
 */
const MIN_REFRESH_INTERVAL_MS = CHECK_INTERVAL_MS - 60_000;

/**
 * When the refresh fetch is given up, response headers and body together.
 * Generous on purpose: the server rotates the refresh token before it
 * answers, so an answer given up on costs the account its sign-in. No caller
 * waits this long (see OwnedRefresh); the deadline only frees the refresh
 * lock of a dead connection, and does so before the loop's next check.
 */
export const ANTHROPIC_REFRESH_TIMEOUT_MS = 120_000;

/** First pause after a transient refresh failure; it doubles with each further failure. */
const REFRESH_RETRY_BASE_MS = 30_000;

/** Longest pause: one refresh-loop tick. */
const REFRESH_RETRY_MAX_MS = CHECK_INTERVAL_MS;

interface RefreshBackoff {
  failures: number;
  until: number;
}

/**
 * While the access token still works, a transient refresh failure pauses
 * further attempts, so a failing token endpoint is not posted to on every
 * request. Cleared by the next successful refresh.
 */
const refreshBackoff = new WeakMap<Account, RefreshBackoff>();

/** The access token Anthropic last answered with 401, per account; moot once replaced. */
const rejectedAccessTokens = new WeakMap<Account, string>();

/** Exact-object locks prevent stale account incarnations from sharing work. */
const rawRefreshLocks = new Map<Account, Promise<boolean>>();
const ownedRefreshes = new Map<Account, OwnedRefresh>();

/**
 * A running refresh including its persistence. `answer`, which every caller
 * gets, settles with it, or with false once it has been running for
 * RETRY_REFRESH_TIMEOUT_MS (`overdue`). That limit counts from the start of
 * the refresh, not of the wait: a caller that joins a slow refresh late, or
 * after the limit, must not be held for another full period.
 */
interface OwnedRefresh {
  answer: Promise<boolean>;
  overdue: boolean;
}

/** A count is required because concurrent deletion attempts may reserve the same object. */
const deletionReservations = new Map<Account, number>();

/** First retry of a failed save; the delay doubles with each further failure. */
const PERSIST_RETRY_BASE_MS = 1_000;

/** Longest pause between save retries. */
const PERSIST_RETRY_MAX_MS = 5 * 60 * 1000;

interface PendingWrite {
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Accounts whose rotated credentials, or newly terminal rejection, are live in
 * memory but not yet on disk. Keyed by object identity so a deleted and
 * re-added account never inherits another object's state.
 */
const pendingWrites = new Map<Account, PendingWrite>();

function isReservedForDeletion(account: Account): boolean {
  return (deletionReservations.get(account) ?? 0) > 0;
}

/** True while `account` holds credentials that a failed save has not yet put on disk. */
export function hasPendingAnthropicCredentialWrite(account: Account): boolean {
  return pendingWrites.has(account);
}

/**
 * Record that every account in `accounts` has reached disk. Any write of the
 * pool counts, not only a refresh: adding, patching or deleting an account
 * rewrites the file from the same live objects, so it saves a rotation whose
 * own save failed earlier. Call it only after the write returned.
 */
export function markAnthropicCredentialsPersisted(accounts: readonly Account[]): void {
  for (const account of accounts) {
    const pending = pendingWrites.get(account);
    if (!pending) continue;
    if (pending.timer) clearTimeout(pending.timer);
    pendingWrites.delete(account);
    console.log(`  Account ${account.id}: refreshed credentials saved after ${pending.failures} failed attempt(s).`);
  }
}

/**
 * Write the pool after a refresh. Never throws: the new tokens are already
 * live in memory, and failing the request over a save error broke every
 * request routed to the account until restart. A failed save is logged once
 * and retried in the background with a growing, capped delay.
 *
 * Residual risk: a crash before any retry lands leaves the old refresh token
 * on disk. Anthropic has already invalidated it, so the account then needs a
 * new sign-in. The retries bound that window; they cannot close it.
 */
function persistCredentials(
  account: Account,
  pool: AccountOwnershipView,
  persist: (accounts: Account[]) => void,
): boolean {
  const accounts = pool.getAll();
  try {
    persist(accounts);
  } catch (error) {
    recordFailedWrite(account, pool, persist, error);
    return false;
  }
  markAnthropicCredentialsPersisted(accounts);
  return true;
}

function recordFailedWrite(
  account: Account,
  pool: AccountOwnershipView,
  persist: (accounts: Account[]) => void,
  error: unknown,
): void {
  const pending = pendingWrites.get(account) ?? { failures: 0 };
  pending.failures++;
  pendingWrites.set(account, pending);
  if (pending.failures === 1) {
    console.error(
      `  Account ${account.id}: refreshed credentials are in use but could not be saved; retrying in the background. Until a save lands, a restart needs a new sign-in.`,
      error,
    );
  }
  scheduleWriteRetry(account, pool, persist, pending);
}

function scheduleWriteRetry(
  account: Account,
  pool: AccountOwnershipView,
  persist: (accounts: Account[]) => void,
  pending: PendingWrite,
): void {
  if (pending.timer) clearTimeout(pending.timer);
  const delay = Math.min(PERSIST_RETRY_BASE_MS * 2 ** (pending.failures - 1), PERSIST_RETRY_MAX_MS);
  const timer = setTimeout(() => {
    pending.timer = undefined;
    // Another write of the pool saved it meanwhile.
    if (pendingWrites.get(account) !== pending) return;
    // Whatever removed the account rewrote the file without it.
    if (pool.findById(account.id) !== account) {
      pendingWrites.delete(account);
      return;
    }
    // A deletion in progress writes the pool itself; look again afterwards.
    if (isReservedForDeletion(account)) {
      scheduleWriteRetry(account, pool, persist, pending);
      return;
    }
    persistCredentials(account, pool, persist);
  }, delay);
  // A pending retry must never keep a CLI or test process alive on its own.
  timer.unref?.();
  pending.timer = timer;
}

/**
 * A refresh rejection is terminal when the OAuth server reports `invalid_grant`
 * (HTTP 400, "refresh token expired"). Such a token can never be refreshed
 * again, so it must not be retried. Every other rejection (a different 400
 * error code, 401, 429, 5xx, a network error) is treated as transient and
 * remains eligible for retry.
 *
 * The structured `error` field is checked first so a different 400 (e.g.
 * `invalid_request`) is not misread as terminal; a non-JSON body falls back to
 * a substring check for older/plain-text responses.
 */
function isTerminalAuthFailure(status: number, body: string): boolean {
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed?.error === "string") return parsed.error === "invalid_grant";
  } catch {
    // Not JSON: fall through to the plain-text check below.
  }
  return /invalid_grant/i.test(body);
}

/**
 * Book a failed refresh. Only a terminal rejection, or a failure while the
 * access token cannot serve requests (expired, or answered with 401), takes
 * the account out of rotation. The loop retries an unhealthy account on every
 * tick, and a successful refresh puts it back.
 *
 * Any failure used to. Because `needsRefresh` stays false until the refresh
 * window, the loop then skipped the account and the pool refused it, so a
 * token with hours left sat unused for up to its whole lifetime.
 */
function markRefreshFailure(account: Account, terminal: boolean, now: number = Date.now()): void {
  account.consecutiveErrors++;
  if (terminal) {
    refreshBackoff.delete(account);
    account.healthy = false;
    if (!account.authExpired) {
      // Permanent rejection: retrying can only fail and hammers the OAuth
      // endpoint (thousands of dead POSTs on one client_id). Take the account
      // out of the refresh loop and tell the operator once.
      account.authExpired = true;
      console.error(
        `  Account ${account.id} needs re-authentication: its refresh token was rejected as expired (invalid_grant). Re-add the account to resume routing.`,
      );
    }
    return;
  }
  const failures = (refreshBackoff.get(account)?.failures ?? 0) + 1;
  refreshBackoff.set(account, {
    failures,
    until: now + Math.min(REFRESH_RETRY_BASE_MS * 2 ** (failures - 1), REFRESH_RETRY_MAX_MS),
  });
  // A rejected token left in rotation went out on every new request and came
  // back 401 while other accounts were free.
  leaveRotationIfUnusable(account, now);
}

/** Only a successful refresh puts the account back. */
function leaveRotationIfUnusable(account: Account, now: number = Date.now()): void {
  if (accessTokenUnusable(account, now)) account.healthy = false;
}

function inRefreshBackoff(account: Account, now: number = Date.now()): boolean {
  return (refreshBackoff.get(account)?.until ?? 0) > now;
}

export interface NeedsRefreshOptions {
  /** Skip the pauses after a transient failure and after a successful refresh,
   *  for a refresh the operator asked for. */
  ignoreBackoff?: boolean;
}

/**
 * Whether a refresh is due. A refresh that is merely running does not make it
 * due: it used to, and every request to the account then queued behind it
 * even with hours left on the access token. Whether a request has to wait is
 * `accessTokenNeedsReplacement`'s question.
 */
export function needsRefresh(account: Account, options: NeedsRefreshOptions = {}): boolean {
  // A token the server rejected as terminally expired can never succeed; keep
  // it out of the loop so it is not POSTed to the OAuth endpoint forever.
  if (account.authExpired) return false;
  // A setup-token credential has nothing to POST; expiry is handled by
  // expireTokenOnlyAccount instead of the refresh loop.
  if (isTokenOnly(account.tokens)) return false;
  const now = Date.now();
  // An expired token, or an account a failed refresh took out of rotation,
  // has nothing to fall back on, so it is always due.
  if (!account.healthy || account.tokens.expiresAt <= now) return true;
  if (!options.ignoreBackoff && inRefreshBackoff(account, now)) return false;
  if (accessTokenNeedsReplacement(account, now)) return true;
  if (account.tokens.expiresAt - now >= REFRESH_BUFFER_MS) return false;
  return options.ignoreBackoff === true || now - account.lastRefresh >= MIN_REFRESH_INTERVAL_MS;
}

/**
 * True when a request cannot simply go out with the account's current access
 * token: it has expired, is about to, or Anthropic answered it with a 401.
 * Only then is a request worth holding for the refresh; otherwise the refresh
 * finishes in the background and the next request picks up its result.
 */
export function accessTokenNeedsReplacement(account: Account, now: number = Date.now()): boolean {
  return account.tokens.expiresAt - now <= ACCESS_TOKEN_EXPIRY_SKEW_MS || accessTokenRejected(account);
}

/**
 * True when the current access token cannot serve a request at all: it has
 * expired, or Anthropic answered it with 401. Unlike
 * `accessTokenNeedsReplacement`, a token in its last minute still counts as
 * usable.
 */
export function accessTokenUnusable(account: Account, now: number = Date.now()): boolean {
  return account.tokens.expiresAt <= now || accessTokenRejected(account);
}

function accessTokenRejected(account: Account): boolean {
  return rejectedAccessTokens.get(account) === account.tokens.accessToken;
}

/**
 * React to an upstream 401 for this account. Every 401 on any /v1 path used
 * to force a new rotation with no minimum interval, so a 401 with another
 * cause rotated the refresh token on every request.
 *
 * A 401 within MIN_UPSTREAM_401_REFRESH_INTERVAL_MS of the last successful
 * refresh is now ignored. Otherwise the token is marked rejected, so requests
 * routed to the account wait (bounded) for its replacement instead of sending
 * it again, and a refresh starts or is joined. While the account is pausing
 * after a transient failure no refresh starts; the account leaves rotation
 * instead, so new requests stop getting the known-bad token, and the loop
 * retries it.
 */
export function refreshAfterUpstream401(
  account: Account,
  pool: AccountOwnershipView,
  options: RefreshAccountIfCurrentOptions = {},
): Promise<boolean> {
  if (account.authExpired || isTokenOnly(account.tokens)) return Promise.resolve(false);
  if (Date.now() - account.lastRefresh < MIN_UPSTREAM_401_REFRESH_INTERVAL_MS) return Promise.resolve(false);
  rejectedAccessTokens.set(account, account.tokens.accessToken);
  // Checked before `needsRefresh`, which ignores the pause for an unhealthy
  // account: a burst of 401s must not post once each.
  if (inRefreshBackoff(account)) {
    account.healthy = false;
    return Promise.resolve(false);
  }
  if (!needsRefresh(account)) return Promise.resolve(false);
  return refreshAccountIfCurrent(account, pool, options);
}

/**
 * A long-lived token cannot be refreshed, so passing its expiry is the same
 * terminal state as a rejected refresh token: only a new sign-in restores it.
 * Returns true only on the tick that flips the account, so the caller can
 * persist and log exactly once.
 */
export function expireTokenOnlyAccount(account: Account, now: number = Date.now()): boolean {
  if (!isTokenOnly(account.tokens) || account.authExpired || account.tokens.expiresAt > now) return false;
  account.authExpired = true;
  account.healthy = false;
  console.error(
    `  Account ${account.id} needs re-authentication: its long-lived token has expired. Run: cc-router accounts reauth ${account.id}`,
  );
  return true;
}

export async function refreshAccountToken(account: Account): Promise<boolean> {
  // Nothing to POST: a setup-token credential has no refresh token, so the
  // OAuth token endpoint must never be contacted for it.
  if (isTokenOnly(account.tokens)) return false;

  // A deletion reservation rejects every new caller, including callers that
  // would otherwise attach themselves to already-running raw refresh work.
  if (isReservedForDeletion(account)) return false;

  // Deduplicate concurrent refresh calls for the same account
  const existing = rawRefreshLocks.get(account);
  if (existing) return existing;

  const promise = withTelemetrySpan("oauth.refresh", { provider: "anthropic" }, async span => {
    const refreshed = await _doRefresh(account, span);
    if (!refreshed) span.fail();
    return refreshed;
  });
  rawRefreshLocks.set(account, promise);
  try {
    return await promise;
  } finally {
    if (rawRefreshLocks.get(account) === promise) rawRefreshLocks.delete(account);
  }
}

/**
 * Wait for refresh work owned by this exact account incarnation, if any, but
 * no longer than its other callers do. A refresh that runs on past that is
 * safe to leave behind: performOwnedRefresh saves nothing for an account the
 * pool no longer owns, and still saves the rotation of one that stayed.
 */
export async function waitForAccountRefresh(account: Account): Promise<void> {
  await Promise.allSettled([ownedRefreshes.get(account)?.answer ?? rawRefreshLocks.get(account)]);
}

/**
 * Prevent new refreshes for an exact account object and wait for work that
 * started before the reservation, including owned persistence, to settle (see
 * waitForAccountRefresh for the limit).
 */
export async function reserveAccountForDeletion(account: Account): Promise<() => void> {
  deletionReservations.set(account, (deletionReservations.get(account) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const remaining = (deletionReservations.get(account) ?? 1) - 1;
    if (remaining > 0) deletionReservations.set(account, remaining);
    else deletionReservations.delete(account);
  };

  try {
    await waitForAccountRefresh(account);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export interface AccountOwnershipView {
  findById(id: string): Account | null;
  getAll(): Account[];
}

export interface RefreshAccountIfCurrentOptions {
  refresh?: (account: Account) => Promise<boolean>;
  persist?: (accounts: Account[]) => void;
}

async function performOwnedRefresh(
  account: Account,
  pool: AccountOwnershipView,
  options: RefreshAccountIfCurrentOptions,
): Promise<boolean> {
  if (pool.findById(account.id) !== account) return false;

  const wasAuthExpired = account.authExpired === true;
  const refreshTokenBefore = account.tokens.refreshToken;
  const ok = await (options.refresh ?? refreshAccountToken)(account);
  if (pool.findById(account.id) !== account) return false;
  // A rotation has to reach disk, because the old refresh token is already
  // invalid; that includes a refresh that failed after the server rotated it.
  // So does a new terminal rejection: kept only in memory, it was lost on
  // restart and the dead token was posted again. A failed save never turns a
  // successful refresh into a failure; see persistCredentials.
  const rotated = account.tokens.refreshToken !== refreshTokenBefore;
  if (ok || rotated || (!wasAuthExpired && account.authExpired === true)) {
    persistCredentials(account, pool, options.persist ?? saveAccounts);
  }
  return ok;
}

/**
 * Refresh and persist only while the pool still owns this exact object.
 * Production callers for the same object coalesce through persistence.
 *
 * Resolves false when the refresh failed, or when it has no answer
 * RETRY_REFRESH_TIMEOUT_MS after it started. In the second case it carries on
 * in the background, and a late success still updates, saves and restores the
 * account; until then an account without a usable token is out of rotation.
 */
export function refreshAccountIfCurrent(
  account: Account,
  pool: AccountOwnershipView,
  options: RefreshAccountIfCurrentOptions = {},
): Promise<boolean> {
  if (isReservedForDeletion(account)) return Promise.resolve(false);

  const running = ownedRefreshes.get(account);
  if (running) {
    // The token may have expired, or been rejected, since the limit passed.
    if (running.overdue) leaveRotationIfUnusable(account);
    return running.answer;
  }

  let overdueTimer: ReturnType<typeof setTimeout> | undefined;
  const operation = (async () => {
    try {
      return await performOwnedRefresh(account, pool, options);
    } finally {
      clearTimeout(overdueTimer);
      ownedRefreshes.delete(account);
    }
  })();
  const limit = new Promise<false>(resolve => {
    overdueTimer = setTimeout(() => {
      refresh.overdue = true;
      leaveRotationIfUnusable(account);
      console.error(
        `  Account ${account.id}: the token endpoint has not answered for ${RETRY_REFRESH_TIMEOUT_MS / 1000} s; requests stop waiting, the refresh carries on in the background.`,
      );
      resolve(false);
    }, RETRY_REFRESH_TIMEOUT_MS);
  });
  const refresh: OwnedRefresh = { answer: Promise.race([operation, limit]), overdue: false };
  ownedRefreshes.set(account, refresh);
  return refresh.answer;
}

interface ParsedRefreshResponse {
  /** A new refresh token from the payload, whatever else the payload lacks. */
  rotatedRefreshToken?: string;
  /** The full new credential set, or null when the payload grants no access token. */
  tokens: OAuthTokens | null;
  /** False when `expires_in` was unusable and `tokens.expiresAt` is provisional. */
  expiryKnown: boolean;
}

/**
 * `expires_in` as an absolute expiry, or undefined when it is not a positive
 * number of seconds. A numeric string counts: the code before validation
 * computed `now + "28800" * 1000` and kept the token, so rejecting one was a
 * regression that threw a rotated refresh token away.
 */
function expiryFrom(expiresIn: unknown, now: number): number | undefined {
  const seconds = typeof expiresIn === "string" && expiresIn.trim() !== "" ? Number(expiresIn) : expiresIn;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const expiresAt = now + seconds * 1000;
  return Number.isFinite(expiresAt) ? expiresAt : undefined;
}

/**
 * Read a 200 from the token endpoint into the credentials it grants, before
 * anything on the account changes.
 *
 * Writing an unvalidated payload through did two kinds of damage: a missing
 * `scope` threw after the new refresh token was already in memory, so the
 * rotation was never saved; and a missing `refresh_token` set it to
 * undefined, which silently turned the account into a token-only credential
 * that dies at expiry.
 *
 * Rejecting the whole payload over a bad field did a third: once the server
 * answers 200 with a new refresh token it has revoked the old one, so the
 * next refresh got invalid_grant and the account needed a new sign-in. A new
 * refresh token is therefore always reported, and an unusable lifetime only
 * makes the new access token due for the next refresh check instead of
 * discarding it.
 */
function parseRefreshResponse(payload: unknown, current: OAuthTokens, now: number): ParsedRefreshResponse {
  if (typeof payload !== "object" || payload === null) return { tokens: null, expiryKnown: false };
  const data = payload as Partial<Record<keyof RefreshResponse, unknown>>;
  const rotatedRefreshToken = typeof data.refresh_token === "string" && data.refresh_token.length > 0
    ? data.refresh_token
    : undefined;
  if (typeof data.access_token !== "string" || data.access_token.length === 0) {
    return { ...(rotatedRefreshToken ? { rotatedRefreshToken } : {}), tokens: null, expiryKnown: false };
  }

  const expiresAt = expiryFrom(data.expires_in, now);
  // The refresh token normally rotates. When none comes back, the current one
  // is still the one the server knows, so it is kept rather than dropped.
  const refreshToken = rotatedRefreshToken ?? current.refreshToken;
  // A refresh grant cannot widen the scopes, and an omitted `scope` means the
  // ones originally granted (RFC 6749, section 5.1).
  const scopes = typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : [];

  return {
    ...(rotatedRefreshToken ? { rotatedRefreshToken } : {}),
    tokens: {
      accessToken: data.access_token,
      ...(refreshToken ? { refreshToken } : {}),
      // An unknown lifetime gets a provisional one inside the refresh window:
      // the next loop check refreshes again with the new refresh token, and
      // requests keep using the new access token meanwhile. Counting it as
      // expired would make every request wait for a refresh of its own.
      expiresAt: expiresAt ?? now + UNKNOWN_LIFETIME_MS,
      scopes: scopes.length > 0 ? scopes : current.scopes,
    },
    expiryKnown: expiresAt !== undefined,
  };
}

async function _doRefresh(account: Account, span: ActiveTelemetrySpan): Promise<boolean> {
  const refreshToken = account.tokens.refreshToken;
  if (!refreshToken) return false;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: CLAUDE_CODE_CLIENT_ID,
  });

  let payload: unknown;
  // The deadline covers the body as well as the headers, so a stalled body
  // cannot hold the refresh lock either.
  const deadline = createHeaderDeadline(ANTHROPIC_REFRESH_TIMEOUT_MS);
  try {
    const res = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: deadline.signal,
    });

    if (!res.ok) {
      const errorBody = await res.text();
      recordUpstreamStatus("oauth.refresh", "anthropic", res.status);
      span.fail({ httpStatusCode: res.status, outcome: httpOutcome(res.status) });
      logRefresh(account.id, false);
      console.error(`  Status: ${res.status}: ${errorBody}`);
      markRefreshFailure(account, isTerminalAuthFailure(res.status, errorBody));
      return false;
    }

    payload = await res.json();
  } catch (err) {
    recordRuntimeError(err, { operation: "oauth.refresh", provider: "anthropic" });
    span.fail({ outcome: classifyExpectedRuntimeFailure(err) === "timeout" ? "timeout" : "upstream_error" });
    logRefresh(account.id, false);
    console.error(`  Error:`, err);
    markRefreshFailure(account, false);
    return false;
  } finally {
    deadline.dispose();
  }

  const now = Date.now();
  const { rotatedRefreshToken, tokens, expiryKnown } = parseRefreshResponse(payload, account.tokens, now);
  if (!tokens) {
    // The old refresh token is already revoked: keep the new one even though
    // this refresh brought no access token. performOwnedRefresh saves it.
    if (rotatedRefreshToken) account.tokens.refreshToken = rotatedRefreshToken;
    logRefresh(account.id, false);
    console.error("  Error: the token endpoint answered 200 without an access token");
    markRefreshFailure(account, false, now);
    return false;
  }
  if (!expiryKnown) {
    console.error(
      `  Account ${account.id}: the token endpoint answered without a usable expires_in; the new token will be refreshed again on the next check.`,
    );
  }

  // CRITICAL: the refresh token ROTATES, so the new credentials replace the
  // old ones in one step, before anything else can observe a half-updated set.
  account.tokens.accessToken = tokens.accessToken;
  account.tokens.refreshToken = tokens.refreshToken;
  account.tokens.expiresAt = tokens.expiresAt;
  account.tokens.scopes = tokens.scopes;
  account.healthy = true;
  account.consecutiveErrors = 0;
  account.authExpired = false;
  account.lastRefresh = now;
  refreshBackoff.delete(account);

  stats.totalRefreshes++;
  stats.addLog({ ts: now, accountId: account.id, model: "-", type: "refresh" });

  const expiresInMin = Math.round((tokens.expiresAt - now) / 60_000);
  logRefresh(account.id, true, expiresInMin);
  return true;
}

/**
 * Persist all accounts to disk.
 * Uses atomic write (tmp + rename) to prevent corruption if process dies mid-write.
 * Must be called after every successful refresh since refresh_token ROTATES.
 */
export function saveAccounts(accounts: Account[], path?: string): void {
  writeAnthropicAccountsPreservingOtherProviders(serialize(accounts), path);
  markAnthropicCredentialsPersisted(accounts);
}

export interface RefreshAccountsOnceOptions {
  persist?: (accounts: Account[]) => void;
  onError?: (error: unknown) => void;
  /** Also retry accounts pausing after a transient failure: the operator asked for this pass. */
  ignoreBackoff?: boolean;
}

/**
 * Run one ownership-aware scheduled refresh pass. Resolves with how many
 * accounts came out of it without new credentials: a refresh that failed or
 * is overdue as well as a thrown error, matching the OpenAI pass.
 */
export async function refreshAccountsOnce(
  accounts: Account[],
  options: RefreshAccountsOnceOptions = {},
): Promise<{ failed: number }> {
  const ownershipView: AccountOwnershipView = {
    findById: id => accounts.find(account => account.id === id) ?? null,
    getAll: () => accounts,
  };

  let failed = 0;
  for (const account of [...accounts]) {
    if (expireTokenOnlyAccount(account)) {
      failed++;
      try { options.persist?.(accounts); } catch (error) { (options.onError ?? console.error)(error); }
      continue;
    }
    if (!needsRefresh(account, { ignoreBackoff: options.ignoreBackoff })) continue;
    try {
      const refreshed = await refreshAccountIfCurrent(account, ownershipView, {
        persist: options.persist,
      });
      // An account removed while its refresh ran did not fail; it is gone.
      if (!refreshed && ownershipView.findById(account.id) === account) failed++;
    } catch (error) {
      failed++;
      (options.onError ?? console.error)(error);
    }
  }
  return { failed };
}

/**
 * Background refresh loop: checks every 5 minutes and refreshes any
 * token expiring within the REFRESH_BUFFER_MS window.
 */
export function startRefreshLoop(
  accounts: Account[],
  options: RefreshAccountsOnceOptions = {},
): void {
  const check = () => refreshAccountsOnce(accounts, options);

  // Run immediately on startup (catches already-expired tokens)
  check().catch(console.error);

  setInterval(() => { check().catch(console.error); }, CHECK_INTERVAL_MS);
}
