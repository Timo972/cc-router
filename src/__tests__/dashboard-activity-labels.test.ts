import { afterEach, describe, expect, it, vi } from "vitest";
import { describeRateLimitActivity } from "../ui/activity-labels.js";
import { renderDashboard } from "./helpers/dashboard-harness.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("activity row for a rate-limited account", () => {
  it("shows the plain-language limit text instead of the raw routing code", async () => {
    const health = {
      status: "ok",
      mode: "direct",
      target: "api.anthropic.com",
      uptime: 60_000,
      totalRequests: 2,
      totalErrors: 1,
      totalRefreshes: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      accounts: [],
      recentLogs: [
        {
          ts: 2_000,
          accountId: "ultra-acc-1",
          model: "claude-opus-4",
          type: "route",
          statusCode: 200,
          method: "POST",
          path: "/v1/messages",
          details: "least-loaded",
        },
        {
          ts: 1_000,
          accountId: "max-acc-1",
          model: "claude-opus-4",
          type: "error",
          statusCode: 429,
          method: "POST",
          path: "/v1/messages",
          details: "sticky:rate-limited:global:will-retry",
        },
      ],
    };

    const dash = renderDashboard(health);
    try {
      await dash.waitUntil(() => {
        const frame = dash.lastFrame();
        expect(frame).toContain("max-acc-1");
        expect(frame).toContain("limit reached · retrying on another account");
        expect(frame).not.toContain("sticky:rate-limited:global:will-retry");
      });
    } finally {
      await dash.cleanup();
    }
  }, 20_000);
});

describe("describeRateLimitActivity", () => {
  it("says the account hit its limit and that the router retries elsewhere", () => {
    expect(describeRateLimitActivity({
      accountId: "max-acc-1",
      statusCode: 429,
      details: "sticky:rate-limited:global:will-retry",
    })).toBe("limit reached · retrying on another account");
  });

  it("names the model when only one model family is limited", () => {
    expect(describeRateLimitActivity({
      accountId: "max-acc-1",
      statusCode: 429,
      details: "new-session:fallback:rate-limited:model:opus",
    })).toBe("limit reached for opus");
  });

  it("names the bucket for a bucket-scoped limit", () => {
    expect(describeRateLimitActivity({
      accountId: "chatgpt-1",
      statusCode: 429,
      details: "least-loaded:rate-limited:bucket:codex_other:will-retry",
    })).toBe("limit reached for codex_other · retrying on another account");
  });

  it("keeps a client cancellation visible", () => {
    expect(describeRateLimitActivity({
      accountId: "max-acc-1",
      statusCode: 429,
      details: "sticky:rate-limited:global client-cancelled",
    })).toBe("limit reached · client cancelled");
  });

  it("reads a bare or missing detail code as a plain limit", () => {
    expect(describeRateLimitActivity({ accountId: "max-acc-1", statusCode: 429, details: "rate-limited" }))
      .toBe("limit reached");
    expect(describeRateLimitActivity({ accountId: "max-acc-1", statusCode: 429 }))
      .toBe("limit reached");
  });

  it("explains a local rejection when every account is limited", () => {
    expect(describeRateLimitActivity({
      accountId: "proxy",
      statusCode: 429,
      details: "no-eligible:rate-limited",
    })).toBe("every available account is paused (limit or overload)");
  });

  it("leaves every other status alone", () => {
    expect(describeRateLimitActivity({ accountId: "max-acc-1", statusCode: 200, details: "sticky" }))
      .toBeUndefined();
    expect(describeRateLimitActivity({ accountId: "proxy", statusCode: 503, details: "no-eligible:unavailable" }))
      .toBeUndefined();
    expect(describeRateLimitActivity({ accountId: "max-acc-1", details: "refresh" }))
      .toBeUndefined();
  });
});
