import { afterEach, describe, expect, it, vi } from "vitest";
import { REFRESH_SHUTDOWN_WAIT_MS, settleWithin, SHUTDOWN_BUDGET_MS, TELEMETRY_SHUTDOWN_DEADLINE_MS } from "../daemon/shutdown.js";
import { allowNewRefreshes, stopNewRefreshes } from "../proxy/refresh-gate.js";
import * as anthropicRefresher from "../proxy/token-refresher.js";
import * as openAIRefresher from "../providers/openai/token-refresher.js";
import { DEFAULT_RATE_LIMITS, type Account } from "../proxy/types.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const { refreshAccountToken, waitForAllAccountRefreshes } = anthropicRefresher;
const { refreshOpenAISubscriptionToken, waitForOpenAIRefreshes } = openAIRefresher;

const claudeAccount = (): Account => ({
  id: "claude", healthy: true, busy: false, requestCount: 0, errorCount: 0,
  lastUsed: 0, lastRefresh: 0, consecutiveErrors: 0, rateLimits: { ...DEFAULT_RATE_LIMITS },
  enabled: true, sessionLimitPercent: 100, weeklyLimitPercent: 100,
  tokens: {
    accessToken: "sk-ant-oat01-old", refreshToken: "sk-ant-ort01-old",
    expiresAt: Date.now() - 1_000, scopes: ["user:inference"],
  },
});
const openAIAccount = () => ({
  id: "openai", provider: "openai_subscription" as const, enabled: true,
  accessToken: "old-access", refreshToken: "old-refresh", expiresAt: Date.now() - 1_000,
});

/** Resolves after pending promise callbacks and I/O callbacks have run. */
const tick = () => new Promise(resolve => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  allowNewRefreshes();
});

describe("shutdown limits", () => {
  // The refresh deadlines and the shutdown wait live in different files. A
  // wait that is shorter saves the pool while an answer may still come, and
  // that answer carries the only valid refresh token.
  it("waits longer than any single token refresh may take", () => {
    const deadlines = Object.entries({ ...anthropicRefresher, ...openAIRefresher })
      .filter(([name]) => name.endsWith("_REFRESH_TIMEOUT_MS"));
    expect(deadlines.length).toBeGreaterThan(0);
    for (const [name, ms] of deadlines) expect(ms, name).toBeLessThan(REFRESH_SHUTDOWN_WAIT_MS);
  });

  it("counts every step of the shutdown in the time others give it", () => {
    expect(SHUTDOWN_BUDGET_MS).toBeGreaterThan(REFRESH_SHUTDOWN_WAIT_MS + TELEMETRY_SHUTDOWN_DEADLINE_MS);
  });
});

describe("settleWithin", () => {
  it("reports true once the work settles, failed work included", async () => {
    await expect(settleWithin(Promise.resolve("done"), 1_000)).resolves.toBe(true);
    await expect(settleWithin(Promise.reject(new Error("boom")), 1_000)).resolves.toBe(true);
  });

  it("gives up at the deadline, so a hung refresh cannot hold a shutdown forever", async () => {
    vi.useFakeTimers();
    let result: boolean | undefined;
    void settleWithin(new Promise(() => {}), 15_000).then(value => { result = value; });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe(false);
  });
});

/**
 * A refresh rotates the refresh token: once the server has answered, the old
 * one is dead. A shutdown that saves before the answer lands writes the old
 * token to disk, and the next start cannot sign in. So shutdown waits.
 */
describe("waiting for token refreshes in flight", () => {
  it("waits for a Claude refresh that is still running", async () => {
    const response = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => response.promise));
    const account = claudeAccount();
    const refresh = refreshAccountToken(account);
    let waited = false;
    const wait = waitForAllAccountRefreshes().then(() => { waited = true; });

    await tick();
    expect(waited).toBe(false);
    response.resolve({
      ok: true,
      json: async () => ({
        access_token: "sk-ant-oat01-new", refresh_token: "sk-ant-ort01-new",
        expires_in: 28_800, scope: "user:inference", token_type: "Bearer",
      }),
    } as Response);
    await wait;
    expect(await refresh).toBe(true);
    expect(account.tokens.refreshToken).toBe("sk-ant-ort01-new");
  });

  it("waits for an OpenAI refresh that is still running", async () => {
    const response = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => response.promise));
    const account = openAIAccount();
    const refresh = refreshOpenAISubscriptionToken(account);
    let waited = false;
    const wait = waitForOpenAIRefreshes().then(() => { waited = true; });

    await tick();
    expect(waited).toBe(false);
    response.resolve({
      ok: true,
      json: async () => ({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3_600, token_type: "Bearer" }),
    } as Response);
    await wait;
    expect(await refresh).toBe(true);
    expect(account.refreshToken).toBe("new-refresh");
  });

  it("starts no refresh once the shutdown has begun, but keeps the one that runs", async () => {
    const response = deferred<Response>();
    const fetch = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    const running = claudeAccount();
    const first = refreshAccountToken(running);
    expect(fetch).toHaveBeenCalledTimes(1);

    stopNewRefreshes();

    await expect(refreshAccountToken(claudeAccount())).resolves.toBe(false);
    await expect(refreshOpenAISubscriptionToken(openAIAccount())).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    // A second caller still joins the running one.
    const joined = refreshAccountToken(running);
    response.resolve({
      ok: true,
      json: async () => ({
        access_token: "sk-ant-oat01-new", refresh_token: "sk-ant-ort01-new",
        expires_in: 28_800, scope: "user:inference", token_type: "Bearer",
      }),
    } as Response);
    expect(await first).toBe(true);
    expect(await joined).toBe(true);
  });

  it("returns at once when nothing is refreshing", async () => {
    await expect(waitForAllAccountRefreshes()).resolves.toBeUndefined();
    await expect(waitForOpenAIRefreshes()).resolves.toBeUndefined();
  });
});
