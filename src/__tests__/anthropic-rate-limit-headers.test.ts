import { describe, expect, it } from "vitest";
import { applyRateLimitHeaders } from "../providers/anthropic/rate-limit-headers.js";
import { createAllowanceView } from "../proxy/allowance.js";
import { createHealthAccountViews } from "../proxy/server.js";
import { NoEligibleAccountError, TokenPool } from "../proxy/token-pool.js";
import type { Account } from "../proxy/types.js";
import { DEFAULT_RATE_LIMITS } from "../proxy/types.js";

function makeAccount(id: string): Account {
  return {
    id,
    tokens: {
      accessToken: `access-${id}`,
      refreshToken: `refresh-${id}`,
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ["user:inference"],
    },
    healthy: true,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    lastUsed: 0,
    lastRefresh: 0,
    consecutiveErrors: 0,
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    enabled: true,
    sessionLimitPercent: 100,
    weeklyLimitPercent: 100,
  };
}

/** Utilization stays below 1 so only the status itself can bench the account. */
function unifiedHeaders(status: string, fiveHourResetSec: number): Record<string, string> {
  return {
    "anthropic-ratelimit-unified-status": status,
    "anthropic-ratelimit-unified-5h-utilization": "0.95",
    "anthropic-ratelimit-unified-5h-reset": String(fiveHourResetSec),
    "anthropic-ratelimit-unified-7d-utilization": "0.4",
    "anthropic-ratelimit-unified-7d-reset": String(fiveHourResetSec + 3 * 24 * 60 * 60),
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
  };
}

describe("Anthropic unified rate-limit status", () => {
  it("reads the documented `rejected` status as rate limited", () => {
    const account = makeAccount("a");
    expect(applyRateLimitHeaders(account, {
      "anthropic-ratelimit-unified-status": "rejected",
    })).toBe(true);
    expect(account.rateLimits.status).toBe("rate_limited");
  });

  it("keeps reading the legacy `rate_limited` status as rate limited", () => {
    const account = makeAccount("a");
    applyRateLimitHeaders(account, { "anthropic-ratelimit-unified-status": "rate_limited" });
    expect(account.rateLimits.status).toBe("rate_limited");
  });

  it.each(["allowed", "allowed_warning"])("reads `%s` as allowed", status => {
    const account = makeAccount("a");
    account.rateLimits.status = "rate_limited";
    applyRateLimitHeaders(account, { "anthropic-ratelimit-unified-status": status });
    expect(account.rateLimits.status).toBe("allowed");
  });

  it("benches a rejected account until its claimed window resets", () => {
    let nowMs = 1_800_000_000_000;
    const resetSec = nowMs / 1_000 + 600;
    const limited = makeAccount("limited");
    const spare = makeAccount("spare");
    applyRateLimitHeaders(limited, unifiedHeaders("rejected", resetSec));
    const pool = new TokenPool([limited, spare], { now: () => nowMs });

    // While the window is spent the pool routes around the account.
    expect(pool.getNext().id).toBe("spare");

    // With nothing else to route to, the caller gets a rate-limit answer that
    // names the reset, not a generic "unavailable".
    pool.updateAccount("spare", { enabled: false });
    let thrown: unknown;
    try {
      pool.acquireBest(new Map());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NoEligibleAccountError);
    expect(thrown).toMatchObject({ reason: "rate_limited", retryAtMs: resetSec * 1_000 });

    // Once the window has reset the flag clears and the account routes again.
    nowMs = resetSec * 1_000 + 1_000;
    expect(pool.getNext().id).toBe("limited");
    expect(limited.rateLimits.status).toBe("allowed");
  });

  it("counts a rejected account as unavailable in the allowance view", () => {
    const now = Date.now();
    const account = makeAccount("a");
    applyRateLimitHeaders(account, unifiedHeaders("rejected", Math.floor(now / 1_000) + 600));

    const allowance = createAllowanceView(createHealthAccountViews([account], []), now);

    expect(allowance.providers.anthropic).toMatchObject({
      status: "exhausted",
      accountsTotal: 1,
      accountsAvailable: 0,
    });
  });
});
