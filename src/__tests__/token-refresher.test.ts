import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "../config/manager.js";
import {
  accessTokenNeedsReplacement,
  ANTHROPIC_REFRESH_TIMEOUT_MS,
  hasPendingAnthropicCredentialWrite,
  MIN_UPSTREAM_401_REFRESH_INTERVAL_MS,
  needsRefresh,
  refreshAccountsOnce,
  refreshAccountIfCurrent,
  refreshAccountToken,
  refreshAfterUpstream401,
  reserveAccountForDeletion,
  saveAccounts,
} from "../proxy/token-refresher.js";
import { replaceAnthropicAccountTransaction } from "../proxy/account-replace.js";
import { RETRY_REFRESH_TIMEOUT_MS } from "../proxy/upstream-retry.js";
import { TokenPool } from "../proxy/token-pool.js";
import type { Account, AccountRecord } from "../proxy/types.js";
import { DEFAULT_RATE_LIMITS, isTokenOnly } from "../proxy/types.js";

function makeAccount(expiresAt: number): Account {
  return {
    id: "test-account",
    tokens: {
      accessToken: "sk-ant-oat01-old",
      refreshToken: "sk-ant-ort01-old",
      expiresAt,
      scopes: ["user:inference", "user:profile"],
    },
    healthy: true,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    lastUsed: 0,
    lastRefresh: 0,
    consecutiveErrors: 0,
  } as Account;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function successfulRefreshResponse(suffix: string): Response {
  return {
    ok: true,
    json: async () => ({
      access_token: `sk-ant-oat01-${suffix}`,
      refresh_token: `sk-ant-ort01-${suffix}`,
      expires_in: 28800,
      scope: "user:inference user:profile",
      token_type: "Bearer",
    }),
  } as Response;
}

// ─── needsRefresh ─────────────────────────────────────────────────────────────

describe("needsRefresh", () => {
  it("returns false when token expires in 2 hours", () => {
    expect(needsRefresh(makeAccount(Date.now() + 2 * 60 * 60 * 1000))).toBe(false);
  });

  it("returns false when token expires in exactly 11 minutes", () => {
    expect(needsRefresh(makeAccount(Date.now() + 11 * 60 * 1000))).toBe(false);
  });

  it("returns true when token expires in 9 minutes (within 10-min buffer)", () => {
    expect(needsRefresh(makeAccount(Date.now() + 9 * 60 * 1000))).toBe(true);
  });

  it("returns true when token expires in 5 minutes", () => {
    expect(needsRefresh(makeAccount(Date.now() + 5 * 60 * 1000))).toBe(true);
  });

  it("returns true when token already expired", () => {
    expect(needsRefresh(makeAccount(Date.now() - 1_000))).toBe(true);
  });

  it("returns true when token expired an hour ago", () => {
    expect(needsRefresh(makeAccount(Date.now() - 60 * 60 * 1000))).toBe(true);
  });

  it("is not made due by a refresh that is merely running", async () => {
    const account = makeAccount(Date.now() + 2 * 60 * 60 * 1000);
    const pool = new TokenPool([account]);
    const response = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => response.promise));
    try {
      const running = refreshAccountIfCurrent(account, pool, { persist: vi.fn() });
      expect(needsRefresh(account)).toBe(false);
      response.resolve(successfulRefreshResponse("NEW"));
      expect(await running).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("accessTokenNeedsReplacement", () => {
  it("is false while the token has time left", () => {
    expect(accessTokenNeedsReplacement(makeAccount(Date.now() + 5 * 60 * 1000))).toBe(false);
  });

  it("is true for a token about to expire", () => {
    expect(accessTokenNeedsReplacement(makeAccount(Date.now() + 30_000))).toBe(true);
  });

  it("is true for an expired token", () => {
    expect(accessTokenNeedsReplacement(makeAccount(Date.now() - 1_000))).toBe(true);
  });
});

// ─── refreshAccountToken ─────────────────────────────────────────────────────

describe("refreshAccountToken", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("updates tokens on successful refresh response", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access_token: "sk-ant-oat01-NEW",
        refresh_token: "sk-ant-ort01-NEW",
        expires_in: 28800,
        scope: "user:inference user:profile",
        token_type: "Bearer",
      }),
    } as Response);

    const result = await refreshAccountToken(account);

    expect(result).toBe(true);
    expect(account.tokens.accessToken).toBe("sk-ant-oat01-NEW");
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-NEW");
    expect(account.tokens.expiresAt).toBeGreaterThan(Date.now());
    expect(account.healthy).toBe(true);
    expect(account.consecutiveErrors).toBe(0);
  });

  it("parses scope string into scopes array", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access_token: "sk-ant-oat01-NEW",
        refresh_token: "sk-ant-ort01-NEW",
        expires_in: 28800,
        scope: "user:inference user:profile",
        token_type: "Bearer",
      }),
    } as Response);

    await refreshAccountToken(account);
    expect(account.tokens.scopes).toEqual(["user:inference", "user:profile"]);
  });

  it("increments consecutiveErrors on HTTP error response", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => "Bad request",
    } as Response);

    const result = await refreshAccountToken(account);

    expect(result).toBe(false);
    expect(account.consecutiveErrors).toBe(1);
  });

  it("marks account unhealthy immediately when OAuth refresh is rejected", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => "invalid_grant",
    } as Response);

    const result = await refreshAccountToken(account);

    expect(result).toBe(false);
    expect(account.healthy).toBe(false);
  });

  it("stops retrying a token the server rejected as invalid_grant", async () => {
    // An already-expired token the refresh loop would keep picking up.
    const account = makeAccount(Date.now() - 60 * 60 * 1000);
    expect(needsRefresh(account)).toBe(true);

    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid_grant","error_description":"Refresh token expired"}',
    } as Response);

    await refreshAccountToken(account);

    // A terminal rejection takes the account out of the refresh loop, so the
    // dead token is never POSTed to the OAuth endpoint again.
    expect(account.authExpired).toBe(true);
    expect(account.healthy).toBe(false);
    expect(needsRefresh(account)).toBe(false);
  });

  it("keeps retrying a transient server error (not terminal)", async () => {
    const account = makeAccount(Date.now() - 60 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => "Service Unavailable",
    } as Response);

    await refreshAccountToken(account);

    // A 5xx is transient: the account stays unhealthy but eligible for retry.
    expect(account.authExpired).toBeFalsy();
    expect(needsRefresh(account)).toBe(true);
  });

  it("treats a different 400 error as transient, not terminal", async () => {
    const account = makeAccount(Date.now() - 60 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid_request","error_description":"missing parameter"}',
    } as Response);

    await refreshAccountToken(account);

    // Only invalid_grant is terminal; other 400s stay eligible for retry.
    expect(account.authExpired).toBeFalsy();
    expect(needsRefresh(account)).toBe(true);
  });

  it("counts consecutive errors but keeps a still-valid account in rotation", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);

    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    } as Response);

    await refreshAccountToken(account);
    await refreshAccountToken(account);
    await refreshAccountToken(account);

    // Not invalid_grant and the access token still works: nothing about these
    // failures says the account cannot serve requests for its remaining minutes.
    expect(account.consecutiveErrors).toBe(3);
    expect(account.healthy).toBe(true);
    expect(account.authExpired).toBeFalsy();
  });

  it("returns false and increments errors on network failure", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);

    vi.mocked(fetch).mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await refreshAccountToken(account);

    expect(result).toBe(false);
    expect(account.consecutiveErrors).toBe(1);
  });

  it("deduplicates concurrent refresh calls for the same account", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const response = deferred<Response>();
    vi.mocked(fetch).mockImplementation(() => response.promise);

    // Fire 3 concurrent refreshes for the same account
    const pending = [
      refreshAccountToken(account),
      refreshAccountToken(account),
      refreshAccountToken(account),
    ];
    expect(fetch).toHaveBeenCalledTimes(1);
    response.resolve(successfulRefreshResponse("NEW"));
    const [r1, r2, r3] = await Promise.all(pending);

    // All return the same result but fetch was only called once
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(r3).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not coalesce different account objects that reuse the same ID", async () => {
    const oldAccount = makeAccount(Date.now() + 5 * 60 * 1000);
    const replacement = makeAccount(Date.now() + 5 * 60 * 1000);
    const oldResponse = deferred<Response>();
    const replacementResponse = deferred<Response>();
    vi.mocked(fetch)
      .mockImplementationOnce(() => oldResponse.promise)
      .mockImplementationOnce(() => replacementResponse.promise);

    const oldRefresh = refreshAccountToken(oldAccount);
    const replacementRefresh = refreshAccountToken(replacement);
    oldResponse.resolve(successfulRefreshResponse("OLD"));
    replacementResponse.resolve(successfulRefreshResponse("REPLACEMENT"));
    const results = await Promise.all([oldRefresh, replacementRefresh]);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(results).toEqual([true, true]);
    expect(oldAccount.tokens.refreshToken).toBe("sk-ant-ort01-OLD");
    expect(replacement.tokens.refreshToken).toBe("sk-ant-ort01-REPLACEMENT");
  });

  it("does not start a stale 401 refresh after the account ID is reused", async () => {
    const oldAccount = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([oldAccount]);
    pool.removeAccount(oldAccount.id);
    const replacement = pool.addAccount({
      id: oldAccount.id,
      accessToken: "replacement-access",
      refreshToken: "replacement-refresh",
      expiresAt: Date.now() + 60_000,
      scopes: ["user:inference"],
    });
    const refresh = vi.fn(async () => true);
    const persist = vi.fn();

    const result = await refreshAccountIfCurrent(oldAccount, pool, { refresh, persist });

    expect(result).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(replacement.tokens).toMatchObject({
      accessToken: "replacement-access",
      refreshToken: "replacement-refresh",
    });
  });

  it("does not persist a refresh that loses exact account ownership while pending", async () => {
    const oldAccount = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([oldAccount]);
    const refreshResult = deferred<boolean>();
    const refresh = vi.fn(() => refreshResult.promise);
    const persist = vi.fn();

    const pending = refreshAccountIfCurrent(oldAccount, pool, { refresh, persist });
    expect(refresh).toHaveBeenCalledWith(oldAccount);
    pool.removeAccount(oldAccount.id);
    const replacement = pool.addAccount({
      id: oldAccount.id,
      accessToken: "replacement-access",
      refreshToken: "replacement-refresh",
      expiresAt: Date.now() + 60_000,
      scopes: ["user:inference"],
    });
    refreshResult.resolve(true);

    expect(await pending).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    expect(replacement.tokens.refreshToken).toBe("replacement-refresh");
  });

  it("keeps a rotation that failed to save in memory without rotating it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("ROTATED"));
    const persist = vi.fn(() => { throw new Error("disk full"); });

    // A save error never fails the refresh: the new tokens are live.
    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-ROTATED");
    expect(account.healthy).toBe(true);
    expect(hasPendingAnthropicCredentialWrite(account)).toBe(true);
    // The fresh token is not due, so requests neither wait nor rotate again.
    expect(needsRefresh(account)).toBe(false);
    pool.removeAccount(account.id);
  });

  it("scheduled and foreground refresh share ownership and refuse stale persistence", async () => {
    const oldAccount = makeAccount(Date.now() + 5 * 60 * 1000);
    const accounts = [oldAccount];
    const pool = new TokenPool(accounts);
    const response = deferred<Response>();
    vi.mocked(fetch).mockImplementation(() => response.promise);
    const persist = vi.fn();

    const scheduled = refreshAccountsOnce(accounts, { persist });
    const foreground = refreshAccountIfCurrent(oldAccount, pool, { persist });
    expect(fetch).toHaveBeenCalledTimes(1);
    pool.removeAccount(oldAccount.id);
    const replacement = pool.addAccount({
      id: oldAccount.id,
      accessToken: "replacement-access",
      refreshToken: "replacement-refresh",
      expiresAt: Date.now() + 60_000,
      scopes: ["user:inference"],
    });
    response.resolve(successfulRefreshResponse("STALE"));

    await scheduled;
    expect(await foreground).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(persist).not.toHaveBeenCalled();
    expect(replacement.tokens.refreshToken).toBe("replacement-refresh");
  });

  it("keeps an exact account blocked until every deletion reservation releases", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("AFTER"));
    const persist = vi.fn();

    const [releaseFirst, releaseSecond] = await Promise.all([
      reserveAccountForDeletion(account),
      reserveAccountForDeletion(account),
    ]);

    expect(await refreshAccountToken(account)).toBe(false);
    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(false);
    releaseFirst();
    releaseFirst();
    expect(await refreshAccountToken(account)).toBe(false);
    releaseSecond();
    expect(await refreshAccountToken(account)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// ─── token-only (setup-token) accounts ───────────────────────────────────────

function tokenOnlyAccount(expiresAt: number): Account {
  const account = makeAccount(expiresAt);
  delete account.tokens.refreshToken;
  return account;
}

describe("token-only accounts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("needsRefresh is false even inside the refresh window", () => {
    expect(needsRefresh(tokenOnlyAccount(Date.now() + 60_000))).toBe(false);
  });

  it("refreshAccountsOnce never calls the token endpoint for a token-only account", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const account = tokenOnlyAccount(Date.now() + 60_000);
    await refreshAccountsOnce([account]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(account.authExpired).toBeUndefined();
    expect(account.healthy).toBe(true);
  });

  it("refreshAccountsOnce marks an expired token-only account as needing re-auth, once", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const persist = vi.fn();
    const account = tokenOnlyAccount(Date.now() - 1_000);
    await refreshAccountsOnce([account], { persist });
    expect(account.authExpired).toBe(true);
    expect(account.healthy).toBe(false);
    expect(persist).toHaveBeenCalledTimes(1);
    await refreshAccountsOnce([account], { persist });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── refresh response validation and deadline ────────────────────────────────

function refreshPayloadResponse(payload: unknown): Response {
  return { ok: true, json: async () => payload } as Response;
}

describe("refresh response handling", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the current refresh token when the response does not rotate it", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponse({
      access_token: "sk-ant-oat01-NEW",
      expires_in: 28800,
      scope: "user:inference user:profile",
      token_type: "Bearer",
    }));

    expect(await refreshAccountToken(account)).toBe(true);

    expect(account.tokens.accessToken).toBe("sk-ant-oat01-NEW");
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-old");
    expect(isTokenOnly(account.tokens)).toBe(false);
  });

  it("keeps the granted scopes and still saves the rotation when `scope` is missing", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    const saved: string[] = [];
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponse({
      access_token: "sk-ant-oat01-NEW",
      refresh_token: "sk-ant-ort01-NEW",
      expires_in: 28800,
      token_type: "Bearer",
    }));

    const ok = await refreshAccountIfCurrent(account, pool, {
      persist: accounts => { saved.push(accounts[0]!.tokens.refreshToken!); },
    });

    expect(ok).toBe(true);
    expect(account.tokens.scopes).toEqual(["user:inference", "user:profile"]);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-NEW");
    expect(saved).toEqual(["sk-ant-ort01-NEW"]);
    expect(account.healthy).toBe(true);
  });

  it.each([
    ["no tokens at all", { expires_in: 28800, scope: "user:inference" }],
    ["empty tokens", { access_token: "", refresh_token: "", expires_in: 28800 }],
    ["no object at all", null],
  ])("rejects a 200 with %s and leaves the account untouched", async (_label, payload) => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const before = structuredClone(account.tokens);
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponse(payload));

    expect(await refreshAccountToken(account)).toBe(false);

    expect(account.tokens).toEqual(before);
    expect(account.authExpired).toBeFalsy();
    expect(account.consecutiveErrors).toBe(1);
  });

  it.each([
    ["no access token", { refresh_token: "sk-ant-ort01-NEW", expires_in: 28800, scope: "user:inference" }],
    ["an empty access token", { access_token: "", refresh_token: "sk-ant-ort01-NEW", expires_in: 28800 }],
  ])("keeps and saves the rotated refresh token from a 200 with %s", async (_label, payload) => {
    // The server revoked the old refresh token when it issued the new one, so
    // dropping the new one would cost the account its sign-in.
    const account = makePoolAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    const saved: Array<string | undefined> = [];
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponse(payload));

    const ok = await refreshAccountIfCurrent(account, pool, {
      persist: accounts => { saved.push(accounts[0]!.tokens.refreshToken); },
    });

    // No new access token, so the refresh itself failed...
    expect(ok).toBe(false);
    expect(account.tokens.accessToken).toBe("sk-ant-oat01-old");
    expect(account.consecutiveErrors).toBe(1);
    // ...but the rotated refresh token is live and on disk.
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-NEW");
    expect(saved).toEqual(["sk-ant-ort01-NEW"]);
    // The current access token still works, so the account stays routable.
    expect(account.healthy).toBe(true);
  });

  it("accepts a lifetime sent as a numeric string", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponse({
      access_token: "sk-ant-oat01-NEW",
      refresh_token: "sk-ant-ort01-NEW",
      expires_in: "28800",
    }));

    expect(await refreshAccountToken(account)).toBe(true);

    expect(account.tokens.accessToken).toBe("sk-ant-oat01-NEW");
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-NEW");
    expect(account.tokens.expiresAt).toBe(1_800_000_000_000 + 28_800_000);
    expect(needsRefresh(account)).toBe(false);
  });

  it.each([
    ["no lifetime", undefined],
    ["a zero lifetime", 0],
    ["a negative lifetime", -5],
    ["an overflowing lifetime", 1e308],
    ["a non-numeric string lifetime", "soon"],
  ])("adopts and saves new tokens with %s, due for the next refresh check", async (_label, expiresIn) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const account = makePoolAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    const saved: Array<string | undefined> = [];
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponse({
      access_token: "sk-ant-oat01-NEW",
      refresh_token: "sk-ant-ort01-NEW",
      ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
    }));

    const ok = await refreshAccountIfCurrent(account, pool, {
      persist: accounts => { saved.push(accounts[0]!.tokens.refreshToken); },
    });

    expect(ok).toBe(true);
    expect(account.tokens.accessToken).toBe("sk-ant-oat01-NEW");
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-NEW");
    expect(saved).toEqual(["sk-ant-ort01-NEW"]);
    // With no known lifetime the new token gets a short provisional one: the
    // next loop check refreshes it again with the new refresh token, while
    // requests keep using it instead of each waiting for a refresh.
    expect(account.tokens.expiresAt).toBe(1_800_000_000_000 + 9 * 60 * 1000);
    expect(accessTokenNeedsReplacement(account)).toBe(false);
    expect(account.healthy).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(needsRefresh(account)).toBe(true);
    expect(accessTokenNeedsReplacement(account)).toBe(false);
  });

  it("abandons a stalled token endpoint at the deadline and releases the refresh lock", async () => {
    vi.useFakeTimers();
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    vi.mocked(fetch).mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));

    const first = refreshAccountToken(account);
    const concurrent = refreshAccountToken(account);
    await vi.advanceTimersByTimeAsync(ANTHROPIC_REFRESH_TIMEOUT_MS);

    await expect(first).resolves.toBe(false);
    await expect(concurrent).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.mocked(fetch).mockResolvedValueOnce(successfulRefreshResponse("LATER"));
    await expect(refreshAccountToken(account)).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-LATER");
  });

  it("bounds a response body that never finishes", async () => {
    vi.useFakeTimers();
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    vi.mocked(fetch).mockImplementationOnce(async (_input, init) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    }) as Response);

    const pending = refreshAccountToken(account);
    await vi.advanceTimersByTimeAsync(ANTHROPIC_REFRESH_TIMEOUT_MS);

    await expect(pending).resolves.toBe(false);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-old");
  });
});

// ─── transient refresh failures ──────────────────────────────────────────────

/** An account the pool can route to, which `makeAccount` alone is not. */
function makePoolAccount(expiresAt: number): Account {
  return {
    ...makeAccount(expiresAt),
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    enabled: true,
    sessionLimitPercent: 100,
    weeklyLimitPercent: 100,
  };
}

describe("transient refresh failures", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const transientFailures: Array<[string, () => Promise<Response>]> = [
    ["a 503", async () => ({ ok: false, status: 503, text: async () => "Service Unavailable" }) as Response],
    ["a 429", async () => ({ ok: false, status: 429, text: async () => "Too Many Requests" }) as Response],
    ["a 400 other than invalid_grant", async () => ({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid_request"}',
    }) as Response],
    ["a network error", async () => { throw new TypeError("fetch failed"); }],
  ];

  it.each(transientFailures)("keeps a still-valid account routable after %s", async (_label, failure) => {
    const account = makePoolAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockImplementationOnce(failure);

    expect(await refreshAccountIfCurrent(account, pool, { persist: vi.fn() })).toBe(false);

    expect(account.healthy).toBe(true);
    expect(account.authExpired).toBeFalsy();
    expect(pool.getNext()).toBe(account);
  });

  it("backs off between attempts while the access token still works", async () => {
    vi.useFakeTimers();
    const account = makeAccount(Date.now() + 9 * 60 * 1000);
    vi.mocked(fetch).mockImplementation(async () => ({
      ok: false,
      status: 503,
      text: async () => "Service Unavailable",
    }) as Response);

    expect(needsRefresh(account)).toBe(true);
    await refreshAccountToken(account);

    // Requests and the loop leave the account alone for a while instead of
    // posting to a failing endpoint on every request.
    expect(needsRefresh(account)).toBe(false);
    // An operator-triggered refresh is not held back.
    expect(needsRefresh(account, { ignoreBackoff: true })).toBe(true);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(needsRefresh(account)).toBe(true);
    await refreshAccountToken(account);

    // The pause grows with each failure.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(needsRefresh(account)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(needsRefresh(account)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("clears the backoff after a successful refresh", async () => {
    vi.useFakeTimers();
    const account = makeAccount(Date.now() + 9 * 60 * 1000);
    vi.mocked(fetch).mockImplementation(async () => ({ ok: false, status: 503, text: async () => "" }) as Response);
    // Enough failures for the longest pause, 5 minutes.
    for (let i = 0; i < 5; i++) await refreshAccountToken(account);
    vi.mocked(fetch).mockImplementationOnce(async () => refreshPayloadResponseFor(540));
    expect(await refreshAccountToken(account)).toBe(true);

    // The new token is short-lived and already inside the refresh window: it
    // is due after the interval that follows a success, not after the old
    // failures' longer pause.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(needsRefresh(account)).toBe(true);
  });

  it("takes an account out of rotation only once its token has expired, and keeps retrying it", async () => {
    const account = makePoolAccount(Date.now() - 1_000);
    const accounts = [account];
    const pool = new TokenPool(accounts);
    const persist = vi.fn();
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("fetch failed"));

    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(false);
    expect(account.healthy).toBe(false);
    expect(account.authExpired).toBeFalsy();
    // Nothing to fall back on: the next pass retries without waiting out a pause.
    expect(needsRefresh(account)).toBe(true);

    vi.mocked(fetch).mockResolvedValueOnce(successfulRefreshResponse("RECOVERED"));
    await refreshAccountsOnce(accounts, { persist });

    expect(account.healthy).toBe(true);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-RECOVERED");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(pool.getNext()).toBe(account);
  });

  it("treats an unhealthy account as due even with time left on its token", () => {
    const account = makeAccount(Date.now() + 2 * 60 * 60 * 1000);
    account.healthy = false;
    expect(needsRefresh(account)).toBe(true);
  });

  it("lets an operator-triggered pass retry an account that is backing off", async () => {
    const account = makeAccount(Date.now() + 9 * 60 * 1000);
    const accounts = [account];
    const persist = vi.fn();
    vi.mocked(fetch)
      .mockImplementationOnce(async () => ({ ok: false, status: 503, text: async () => "" }) as Response)
      .mockResolvedValueOnce(successfulRefreshResponse("MANUAL"));

    expect(await refreshAccountsOnce(accounts, { persist })).toEqual({ failed: 1 });
    // The scheduled pass respects the pause...
    expect(await refreshAccountsOnce(accounts, { persist })).toEqual({ failed: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    // ...the operator's does not.
    expect(await refreshAccountsOnce(accounts, { persist, ignoreBackoff: true })).toEqual({ failed: 0 });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-MANUAL");
  });
});

function refreshPayloadResponseFor(expiresIn: number): Response {
  return {
    ok: true,
    json: async () => ({
      access_token: "sk-ant-oat01-SHORT",
      refresh_token: "sk-ant-ort01-SHORT",
      expires_in: expiresIn,
      scope: "user:inference user:profile",
      token_type: "Bearer",
    }),
  } as Response;
}

// ─── a token endpoint that answers late ──────────────────────────────────────

describe("a token endpoint that answers late", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /**
   * Like the real endpoint: the refresh token rotates when the request
   * arrives, however long the answer takes, and a used one is rejected (at
   * once, so a lost rotation shows as `authExpired`).
   */
  function rotatingEndpoint(delayMs: number): void {
    let valid = "sk-ant-ort01-old";
    let rotations = 0;
    vi.mocked(fetch).mockImplementation((_input, init) => {
      if (new URLSearchParams(init?.body as string).get("refresh_token") !== valid) {
        return Promise.resolve({ ok: false, status: 400, text: async () => '{"error":"invalid_grant"}' } as Response);
      }
      const suffix = `ROTATED-${++rotations}`;
      valid = `sk-ant-ort01-${suffix}`;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(successfulRefreshResponse(suffix)), delayMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        }, { once: true });
      });
    });
  }

  it.each([20_000, 100_000])("keeps the rotated token of an answer that takes %i ms", async delayMs => {
    rotatingEndpoint(delayMs);
    const account = makePoolAccount(Date.now() - 1_000);
    const accounts = [account];
    const saved: Array<string | undefined> = [];
    const persist = (all: Account[]): void => { saved.push(all[0]!.tokens.refreshToken); };

    void refreshAccountsOnce(accounts, { persist });
    await vi.advanceTimersByTimeAsync(delayMs);
    // The loop's next check sends whatever refresh token the account holds.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    void refreshAccountsOnce(accounts, { persist });
    await vi.advanceTimersByTimeAsync(delayMs);

    expect(account.authExpired).toBeFalsy();
    expect(account.healthy).toBe(true);
    expect(account.tokens.accessToken).toBe("sk-ant-oat01-ROTATED-1");
    expect(saved).toEqual(["sk-ant-ort01-ROTATED-1"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops every caller's wait at the same moment and routes around the account until the answer lands", async () => {
    rotatingEndpoint(20_000);
    const account = makePoolAccount(Date.now() - 1_000);
    const spare = { ...makePoolAccount(Date.now() + 8 * 60 * 60 * 1000), id: "spare" };
    const pool = new TokenPool([account, spare]);
    const persist = vi.fn();
    const settled: string[] = [];

    void refreshAccountIfCurrent(account, pool, { persist }).then(ok => settled.push(`first ${ok}`));
    await vi.advanceTimersByTimeAsync(RETRY_REFRESH_TIMEOUT_MS - 1_000);
    void refreshAccountIfCurrent(account, pool, { persist }).then(ok => settled.push(`late joiner ${ok}`));
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toEqual([]);
    expect(account.healthy).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    // The one that joined a second ago does not wait another full period.
    expect(settled).toEqual(["first false", "late joiner false"]);

    // New requests go elsewhere, and one that asks again is not held at all.
    expect(account.healthy).toBe(false);
    expect(pool.getNext()).toBe(spare);
    expect(pool.getNext()).toBe(spare);
    void refreshAccountIfCurrent(account, pool, { persist }).then(ok => settled.push(`afterwards ${ok}`));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled.at(-1)).toBe("afterwards false");
    expect(fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(account.healthy).toBe(true);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-ROTATED-1");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(pool.isEligible(account.id)).toBe(true);
  });

  it("keeps routing to a token that still works, and stops once it expires", async () => {
    rotatingEndpoint(60_000);
    const account = makePoolAccount(Date.now() + 30_000);
    const pool = new TokenPool([account]);

    const refresh = refreshAccountIfCurrent(account, pool, { persist: vi.fn() });
    await vi.advanceTimersByTimeAsync(RETRY_REFRESH_TIMEOUT_MS);
    expect(await refresh).toBe(false);
    expect(account.healthy).toBe(true);
    expect(accessTokenNeedsReplacement(account)).toBe(true);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(await refreshAccountIfCurrent(account, pool, { persist: vi.fn() })).toBe(false);
    expect(account.healthy).toBe(false);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(account.healthy).toBe(true);
  });

  it("does not make a pass over several stalled accounts longer", async () => {
    vi.mocked(fetch).mockImplementation((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const accounts = ["a", "b", "c"].map(id => ({ ...makePoolAccount(Date.now() - 1_000), id }));
    let result: { failed: number } | undefined;

    void refreshAccountsOnce(accounts, { persist: vi.fn(), ignoreBackoff: true }).then(value => { result = value; });
    await vi.advanceTimersByTimeAsync(3 * RETRY_REFRESH_TIMEOUT_MS);

    expect(result).toEqual({ failed: 3 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("lets a new sign-in replace the account meanwhile, and drops the late answer", async () => {
    rotatingEndpoint(60_000);
    const account = makePoolAccount(Date.now() - 1_000);
    const pool = new TokenPool([account]);
    const saved: Array<string | undefined> = [];
    const persist = (all: Account[]): void => { saved.push(all[0]!.tokens.refreshToken); };
    void refreshAccountIfCurrent(account, pool, { persist });

    let added: Account | undefined;
    void replaceAnthropicAccountTransaction({
      record: {
        id: account.id,
        provider: "anthropic_subscription",
        accessToken: "sk-ant-oat01-SIGNED-IN",
        refreshToken: "sk-ant-ort01-SIGNED-IN",
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
        scopes: ["user:inference"],
      },
      pool,
      sessionRouter: { invalidateAccount: vi.fn() },
      persist,
    }).then(value => { added = value; });
    await vi.advanceTimersByTimeAsync(RETRY_REFRESH_TIMEOUT_MS);
    expect(added?.tokens.refreshToken).toBe("sk-ant-ort01-SIGNED-IN");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(pool.findById(account.id)).toBe(added);
    expect(added?.tokens.refreshToken).toBe("sk-ant-ort01-SIGNED-IN");
    expect(saved).toEqual(["sk-ant-ort01-SIGNED-IN"]);
  });
});

// ─── minimum interval after a successful refresh ─────────────────────────────

describe("minimum interval after a successful refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    let rotations = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      rotations++;
      return refreshPayloadResponse({
        access_token: `sk-ant-oat01-${rotations}`,
        refresh_token: `sk-ant-ort01-${rotations}`,
      });
    }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** What the request middleware does with the account of each request. */
  async function sendRequest(account: Account, pool: TokenPool): Promise<void> {
    if (needsRefresh(account)) await refreshAccountIfCurrent(account, pool, { persist: vi.fn() });
  }

  it("rotates once for ten requests when the endpoint sends no usable expires_in", async () => {
    const account = makePoolAccount(Date.now() + 5 * 60_000);
    const pool = new TokenPool([account]);

    for (let i = 0; i < 10; i++) {
      await sendRequest(account, pool);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(fetch).toHaveBeenCalledTimes(1);

    // The loop's next check still renews the token, before any request has to
    // wait for a new one.
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 11_000);
    expect(accessTokenNeedsReplacement(account)).toBe(false);
    expect(await refreshAccountsOnce([account], { persist: vi.fn() })).toEqual({ failed: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not hold back a refresh the operator asked for", async () => {
    const account = makePoolAccount(Date.now() + 5 * 60_000);
    await refreshAccountsOnce([account], { persist: vi.fn() });
    expect(needsRefresh(account)).toBe(false);

    expect(needsRefresh(account, { ignoreBackoff: true })).toBe(true);
    await refreshAccountsOnce([account], { persist: vi.fn(), ignoreBackoff: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not hold back the refresh of a token Anthropic answered with 401", async () => {
    const account = makePoolAccount(Date.now() + 5 * 60_000);
    const pool = new TokenPool([account]);
    await refreshAccountsOnce([account], { persist: vi.fn() });

    await vi.advanceTimersByTimeAsync(MIN_UPSTREAM_401_REFRESH_INTERVAL_MS);
    expect(needsRefresh(account)).toBe(false);
    expect(await refreshAfterUpstream401(account, pool, { persist: vi.fn() })).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(account.tokens.accessToken).toBe("sk-ant-oat01-2");
  });

  it("does not hold back the refresh of a token that is about to expire", async () => {
    const account = makePoolAccount(Date.now() - 1_000);
    vi.mocked(fetch).mockResolvedValueOnce(refreshPayloadResponseFor(120));
    await refreshAccountsOnce([account], { persist: vi.fn() });
    expect(needsRefresh(account)).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(needsRefresh(account)).toBe(true);
  });
});

// ─── saving refreshed credentials ────────────────────────────────────────────

describe("saving refreshed credentials", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function saveFailureLogs(): unknown[][] {
    return vi.mocked(console.error).mock.calls.filter(call => String(call[0]).includes("could not be saved"));
  }

  it("retries a failed save in the background with growing delays and logs it once", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("ROTATED"));
    const saved: string[] = [];
    const persist = vi.fn((accounts: Account[]) => {
      if (persist.mock.calls.length < 3) throw new Error("EBUSY: resource busy or locked, rename");
      saved.push(accounts[0]!.tokens.refreshToken!);
    });

    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(persist).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(persist).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(persist).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(persist).toHaveBeenCalledTimes(3);

    // The retry writes the credentials the account holds now.
    expect(saved).toEqual(["sk-ant-ort01-ROTATED"]);
    expect(hasPendingAnthropicCredentialWrite(account)).toBe(false);
    expect(saveFailureLogs()).toHaveLength(1);

    // Nothing further is scheduled once the write landed.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(persist).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("caps the delay between save retries", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("ROTATED"));
    const persist = vi.fn(() => { throw new Error("EBUSY"); });

    await refreshAccountIfCurrent(account, pool, { persist });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    const afterTwoHours = persist.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(persist.mock.calls.length).toBe(afterTwoHours + 1);
    expect(saveFailureLogs()).toHaveLength(1);
    pool.removeAccount(account.id);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
  });

  it("stops retrying once any other write of the pool saved the account", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cc-router-refresh-save-"));
    try {
      const account = makeAccount(Date.now() + 5 * 60 * 1000);
      const pool = new TokenPool([account]);
      vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("ROTATED"));
      const persist = vi.fn(() => { throw new Error("EBUSY"); });

      await refreshAccountIfCurrent(account, pool, { persist });
      expect(hasPendingAnthropicCredentialWrite(account)).toBe(true);

      // e.g. an account added through the API rewrites the whole pool.
      const accountsPath = join(directory, "accounts.json");
      saveAccounts(pool.getAll(), accountsPath);

      expect(hasPendingAnthropicCredentialWrite(account)).toBe(false);
      expect(JSON.parse(readFileSync(accountsPath, "utf8"))[0]).toMatchObject({
        refreshToken: "sk-ant-ort01-ROTATED",
      });
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(persist).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("drops the retry for an account that left the pool", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("ROTATED"));
    const persist = vi.fn(() => { throw new Error("EBUSY"); });

    await refreshAccountIfCurrent(account, pool, { persist });
    pool.removeAccount(account.id);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(persist).toHaveBeenCalledTimes(1);
    expect(hasPendingAnthropicCredentialWrite(account)).toBe(false);
  });

  it("holds a retry back while the account is being deleted", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    vi.mocked(fetch).mockResolvedValue(successfulRefreshResponse("ROTATED"));
    const persist = vi.fn((_accounts: Account[]): void => { throw new Error("EBUSY"); });

    await refreshAccountIfCurrent(account, pool, { persist });
    const release = await reserveAccountForDeletion(account);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(persist).toHaveBeenCalledTimes(1);

    // The deletion did not go through: the account is still in the pool.
    release();
    persist.mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(hasPendingAnthropicCredentialWrite(account)).toBe(false);
  });
});

// ─── re-authentication state on disk ─────────────────────────────────────────

describe("persisting authExpired", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function invalidGrantResponse(): Response {
    return {
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid_grant","error_description":"Refresh token expired"}',
    } as Response;
  }

  it("writes a terminal rejection to disk so a restart does not post the dead token again", async () => {
    const account = makeAccount(Date.now() - 60_000);
    const pool = new TokenPool([account]);
    let written: AccountRecord[] = [];
    const persist = vi.fn((accounts: Account[]) => { written = serialize(accounts); });
    vi.mocked(fetch).mockResolvedValueOnce(invalidGrantResponse());

    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(false);

    expect(persist).toHaveBeenCalledTimes(1);
    expect(written[0]).toMatchObject({ id: account.id, authExpired: true });
    const [restored] = deserialize(written);
    expect(restored).toMatchObject({ healthy: false, authExpired: true });
    expect(needsRefresh(restored!)).toBe(false);
  });

  it("does not write anything for a transient failure", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    const pool = new TokenPool([account]);
    const persist = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 503, text: async () => "" } as Response);

    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });

  it("retries the write of a terminal rejection that failed to save", async () => {
    vi.useFakeTimers();
    const account = makeAccount(Date.now() - 60_000);
    const pool = new TokenPool([account]);
    let written: AccountRecord[] = [];
    const persist = vi.fn((accounts: Account[]) => {
      if (persist.mock.calls.length === 1) throw new Error("EPERM");
      written = serialize(accounts);
    });
    vi.mocked(fetch).mockResolvedValueOnce(invalidGrantResponse());

    await refreshAccountIfCurrent(account, pool, { persist });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(persist).toHaveBeenCalledTimes(2);
    expect(written[0]).toMatchObject({ authExpired: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("clears the stored flag once a refresh succeeds again", async () => {
    const account = makeAccount(Date.now() + 5 * 60 * 1000);
    account.authExpired = true;
    account.healthy = false;
    const pool = new TokenPool([account]);
    let written: AccountRecord[] = [];
    vi.mocked(fetch).mockResolvedValueOnce(successfulRefreshResponse("REVIVED"));

    expect(await refreshAccountIfCurrent(account, pool, {
      persist: accounts => { written = serialize(accounts); },
    })).toBe(true);

    expect(account.authExpired).toBe(false);
    expect(written[0]).not.toHaveProperty("authExpired");
    expect(deserialize(written)[0]).toMatchObject({ healthy: true, authExpired: false });
  });
});

// ─── refreshes triggered by an upstream 401 ──────────────────────────────────

describe("refreshAfterUpstream401", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not rotate a token that was refreshed less than a minute ago", async () => {
    const account = makeAccount(Date.now() + 8 * 60 * 60 * 1000);
    account.lastRefresh = Date.now() - 10_000;
    const pool = new TokenPool([account]);
    const persist = vi.fn();

    expect(await refreshAfterUpstream401(account, pool, { persist })).toBe(false);

    expect(fetch).not.toHaveBeenCalled();
    expect(needsRefresh(account)).toBe(false);
    expect(accessTokenNeedsReplacement(account)).toBe(false);
  });

  it("rotates an older token once for a burst of 401s and lets requests wait for it", async () => {
    const account = makeAccount(Date.now() + 8 * 60 * 60 * 1000);
    account.lastRefresh = Date.now() - 2 * 60_000;
    const pool = new TokenPool([account]);
    const persist = vi.fn();
    const response = deferred<Response>();
    vi.mocked(fetch).mockImplementation(() => response.promise);

    const first = refreshAfterUpstream401(account, pool, { persist });
    const second = refreshAfterUpstream401(account, pool, { persist });
    // The rejected token is due and cannot be sent again as it is.
    expect(needsRefresh(account)).toBe(true);
    expect(accessTokenNeedsReplacement(account)).toBe(true);

    response.resolve(successfulRefreshResponse("AFTER-401"));
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);

    // The replacement is neither due nor rejected, and a 401 right after it
    // does not start another rotation.
    expect(needsRefresh(account)).toBe(false);
    expect(accessTokenNeedsReplacement(account)).toBe(false);
    expect(await refreshAfterUpstream401(account, pool, { persist })).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never posts for an account that cannot be refreshed", async () => {
    const expired = makeAccount(Date.now() + 8 * 60 * 60 * 1000);
    expired.authExpired = true;
    const tokenOnly = makeAccount(Date.now() + 8 * 60 * 60 * 1000);
    delete tokenOnly.tokens.refreshToken;
    tokenOnly.id = "token-only";
    const pool = new TokenPool([expired, tokenOnly]);

    expect(await refreshAfterUpstream401(expired, pool, { persist: vi.fn() })).toBe(false);
    expect(await refreshAfterUpstream401(tokenOnly, pool, { persist: vi.fn() })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("respects the pause after a transient refresh failure", async () => {
    vi.useFakeTimers();
    const account = makeAccount(Date.now() + 8 * 60 * 60 * 1000);
    const pool = new TokenPool([account]);
    const persist = vi.fn();
    vi.mocked(fetch).mockImplementation(async () => ({
      ok: false,
      status: 503,
      text: async () => "Service Unavailable",
    }) as Response);

    expect(await refreshAfterUpstream401(account, pool, { persist })).toBe(false);
    expect(await refreshAfterUpstream401(account, pool, { persist })).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await refreshAfterUpstream401(account, pool, { persist })).toBe(false);
    // One POST for the whole burst: later 401s inside the pause start none.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("takes a rejected token out of rotation while its refresh fails, and back in once one succeeds", async () => {
    const rejected = makePoolAccount(Date.now() + 8 * 60 * 60 * 1000);
    const spare = { ...makePoolAccount(Date.now() + 8 * 60 * 60 * 1000), id: "spare" };
    const accounts = [rejected, spare];
    const pool = new TokenPool(accounts);
    const persist = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: async () => "Too Many Requests",
    } as Response);

    // Anthropic answered 401 for the token, and the OAuth endpoint is busy.
    expect(await refreshAfterUpstream401(rejected, pool, { persist })).toBe(false);

    // Sending the known-bad token again would only earn another 401, so new
    // requests go to the spare account instead.
    expect(rejected.healthy).toBe(false);
    expect(rejected.authExpired).toBeFalsy();
    expect(pool.getNext()).toBe(spare);
    expect(pool.getNext()).toBe(spare);

    // The loop retries the unhealthy account, and a success restores it.
    vi.mocked(fetch).mockResolvedValueOnce(successfulRefreshResponse("AFTER-PAUSE"));
    expect(await refreshAccountsOnce(accounts, { persist })).toEqual({ failed: 0 });
    expect(rejected.healthy).toBe(true);
    expect(rejected.tokens.accessToken).toBe("sk-ant-oat01-AFTER-PAUSE");
    expect(accessTokenNeedsReplacement(rejected)).toBe(false);
    expect(pool.isEligible(rejected.id)).toBe(true);
  });

  it("takes a token out of rotation when a 401 arrives while its refresh is paused", async () => {
    const account = makePoolAccount(Date.now() + 9 * 60 * 1000);
    const pool = new TokenPool([account]);
    const persist = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 503, text: async () => "" } as Response);

    // A scheduled refresh fails transiently while the token still works.
    expect(await refreshAccountIfCurrent(account, pool, { persist })).toBe(false);
    expect(account.healthy).toBe(true);

    // Then Anthropic rejects the token. The pause holds the refresh back, but
    // the rejected token must not be routed meanwhile.
    expect(await refreshAfterUpstream401(account, pool, { persist })).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(account.healthy).toBe(false);
    expect(pool.isEligible(account.id)).toBe(false);
  });
});
