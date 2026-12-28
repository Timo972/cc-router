import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentVersion } from "../utils/self-update.js";
import { accountCooldownUntilMs } from "../ui/Dashboard.js";
import { anthropicRoutingMetrics, createHealthAccountViews } from "../proxy/server.js";
import { TokenPool } from "../proxy/token-pool.js";
import type { Account } from "../proxy/types.js";
import { renderDashboard } from "./helpers/dashboard-harness.js";

vi.mock("../utils/cli-routing.js", () => ({
  readClaudeRouting: () => ({ target: "claude", enabled: true, path: "/tmp/settings.json" }),
  readCodexRouting: () => ({ target: "codex", enabled: false, path: "/tmp/config.toml" }),
  setClaudeRouting: vi.fn(),
  setCodexRouting: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const MINUTE = 60_000;

function claudeAccount(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    provider: "anthropic_subscription",
    healthy: true,
    busy: false,
    inFlightRequests: 0,
    activeSessions: 0,
    requestCount: 0,
    errorCount: 0,
    expiresInMs: 3_600_000,
    lastUsedMs: 0,
    lastRefreshMs: 0,
    enabled: true,
    globalCooldownUntilMs: 0,
    modelCooldowns: [] as Array<{ modelFamily: string; untilMs: number }>,
    rateLimits: {
      status: "allowed",
      fiveHourUtil: 0.1,
      fiveHourReset: 0,
      sevenDayUtil: 0.1,
      sevenDayReset: 0,
      claim: "",
      plan: "max",
      requestsLimit: 0,
      lastUpdated: 1,
      usage: {
        modelLimits: [{
          modelFamily: "fable",
          displayName: "Claude Fable",
          utilization: 0.3,
          resetAt: 0,
          active: true,
          severity: "",
        }],
        fetchedAt: 1,
        fetchStatus: "fresh",
      },
    },
    ...extra,
  };
}

/** The health view the router really sends for a Claude account whose pool
 *  state `cool` sets up, `busy` included. */
function servedClaudeAccount(id: string, fiveHourReset: number, cool: (pool: TokenPool, account: Account) => void) {
  const account: Account = {
    id,
    tokens: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"] },
    healthy: true,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    lastUsed: 0,
    lastRefresh: 0,
    consecutiveErrors: 0,
    rateLimits: {
      status: "allowed", fiveHourUtil: 0.1, fiveHourReset, sevenDayUtil: 0.1, sevenDayReset: 0,
      claim: "", plan: "Max 5x", requestsLimit: 0, lastUpdated: 1,
    },
    enabled: true,
    sessionLimitPercent: 100,
    weeklyLimitPercent: 100,
  };
  const pool = new TokenPool([account]);
  cool(pool, account);
  return createHealthAccountViews([account], [], accountId => anthropicRoutingMetrics(pool, accountId, 0))[0]!;
}

function chatgptAccount(id: string, codexRateLimits: Record<string, unknown>) {
  return {
    id,
    provider: "openai_subscription",
    healthy: true,
    busy: false,
    inFlightRequests: 0,
    activeSessions: 0,
    requestCount: 0,
    errorCount: 0,
    expiresInMs: 3_600_000,
    lastUsedMs: 0,
    lastRefreshMs: 0,
    enabled: true,
    globalCooldownUntilMs: 0,
    codexRateLimits: { status: "ok", plan: "plus", lastUpdated: 1, ...codexRateLimits },
  };
}

function health(accounts: unknown[]) {
  return {
    status: "ok",
    version: getCurrentVersion(),
    mode: "standalone",
    target: "api.anthropic.com",
    uptime: 60,
    totalRequests: 0,
    totalErrors: 0,
    totalRefreshes: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    accounts,
    recentLogs: [],
  };
}

const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
const lines = (frame: string) => frame.replace(ANSI, "").split("\n");
const rowOf = (frame: string, id: string) => lines(frame).find(line => line.includes(` ${id} `)) ?? "";

describe("accountCooldownUntilMs", () => {
  const now = 1_000_000;
  it("is the active global cooldown, which blocks every model", () => {
    const account = {
      globalCooldownUntilMs: now + 50,
      modelCooldowns: [{ modelFamily: "fable", untilMs: now + 10 }],
    };
    expect(accountCooldownUntilMs(account, now)).toBe(now + 50);
  });

  it("ignores model and bucket cooldowns: the account still serves other models", () => {
    const modelCooling = {
      globalCooldownUntilMs: now - 1,
      modelCooldowns: [{ modelFamily: "fable", untilMs: now + 30 }, { modelFamily: "opus", untilMs: now + 20 }],
    };
    const bucketCooling = {
      globalCooldownUntilMs: 0,
      codexRateLimits: {
        status: "ok", plan: "", lastUpdated: 1,
        buckets: [{ limitId: "codex_other", label: "other", cooldownUntilMs: now + 40 }],
      },
    };
    expect(accountCooldownUntilMs(modelCooling, now)).toBeUndefined();
    expect(accountCooldownUntilMs(bucketCooling, now)).toBeUndefined();
  });

  it("is undefined when nothing is cooling", () => {
    expect(accountCooldownUntilMs({ globalCooldownUntilMs: now }, now)).toBeUndefined();
    expect(accountCooldownUntilMs({}, now)).toBeUndefined();
  });
});

describe("dashboard cooldown and capacity rows", () => {
  it("marks a cooling account with a yellow dot and the cooldown countdown", async () => {
    const cooling1 = servedClaudeAccount("cooling-1", 0, (pool, account) => {
      pool.setGlobalCooldownForAccount(account, 20 * MINUTE);
    });
    const payload = health([cooling1, claudeAccount("fine-2")]);
    const dash = renderDashboard(payload, {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("fine-2"));
      const cooling = rowOf(dash.lastFrame(), "cooling-1");
      expect(cooling).toMatch(/^ ◌ cooling-1/);
      expect(cooling).toMatch(/↻(19|20)m/);
      expect(rowOf(dash.lastFrame(), "fine-2")).toMatch(/^ ● fine-2/);
    } finally { await dash.cleanup(); }
  });

  it("keeps the 5h reset and the healthy dot for a requested-model cooldown", async () => {
    // A spent weekly Opus limit cools only Opus, often for days; the account
    // still serves Sonnet, so its row must not read as waiting for that.
    const fiveHourReset = Math.floor(Date.now() / 1000) + 2 * 3_600;
    const served = servedClaudeAccount("model-cool", fiveHourReset, (pool, account) => {
      pool.setModelCooldownForAccount(account, "opus", 3 * 86_400_000 + 4 * 3_600_000);
    });
    expect(served.modelCooldowns).toHaveLength(1);
    const payload = health([served]);
    const dash = renderDashboard(payload, {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("model-cool"));
      const row = rowOf(dash.lastFrame(), "model-cool");
      expect(row).toMatch(/^ ● model-cool/);
      expect(row).toMatch(/↻(1h5\dm|2h0m)/);
      expect(row).not.toMatch(/↻3d/);

      // The cooldown is listed under the selected account instead.
      await dash.press("\t");
      await dash.waitUntil(() => expect(dash.lastFrame()).toMatch(/cooldown opus · requested-model cooldown ↻3d[34]h/));
    } finally { await dash.cleanup(); }
  });

  it("lists the selected account's capacity and cooldown rows only while ACCOUNTS has focus", async () => {
    const payload = health([
      claudeAccount("claude-a", {
        globalCooldownUntilMs: Date.now() + 20 * MINUTE,
        modelCooldowns: [{ modelFamily: "opus", untilMs: Date.now() + 5 * MINUTE }],
      }),
      claudeAccount("claude-b"),
    ]);
    const dash = renderDashboard(payload, {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("claude-b"));
      expect(dash.lastFrame()).not.toContain("included available");

      await dash.press("\t");
      await dash.waitUntil(() => {
        const all = lines(dash.lastFrame());
        const start = all.findIndex(line => line.includes(" claude-a "));
        const below = all.slice(start + 1, start + 4).join("\n");
        expect(below).toContain("Claude Fable · included available 30%");
        expect(below).toMatch(/cooldown opus · requested-model cooldown ↻[45]m/);
        expect(below).toMatch(/cooldown · global ↻(19|20)m/);
      });
      // Only the selected account lists its rows.
      const all = lines(dash.lastFrame());
      const b = all.findIndex(line => line.includes(" claude-b "));
      expect(all[b + 1] ?? "").not.toContain("Claude Fable");
    } finally { await dash.cleanup(); }
  });

  it("lists a selected ChatGPT account's named bucket cooldown", async () => {
    const payload = health([chatgptAccount("gpt-1", {
      buckets: [
        { limitId: "codex", label: "codex", cooldownUntilMs: 0, primary: { utilization: 0.2, resetAt: 0, windowMinutes: 300 } },
        { limitId: "codex_other", label: "gpt-mini", cooldownUntilMs: Date.now() + 15 * MINUTE },
      ],
    })]);
    const dash = renderDashboard(payload, {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("gpt-1"));
      // A named bucket cools only its models: the dot stays healthy.
      expect(rowOf(dash.lastFrame(), "gpt-1")).toMatch(/^ ● gpt-1/);
      await dash.press("\t");
      await dash.waitUntil(() => expect(dash.lastFrame()).toMatch(/gpt-mini · bucket cooldown ↻1[45]m/));
    } finally { await dash.cleanup(); }
  });

  it("shows when the first weekly-full account of a group resets", async () => {
    const at = (days: number) => Math.floor(Date.now() / 1000) + days * 86_400 + 3_600;
    const weeklyFull = (id: string, resetAt: number) => chatgptAccount(id, {
      buckets: [{ limitId: "codex", label: "codex", cooldownUntilMs: 0, primary: { utilization: 1, resetAt, windowMinutes: 10_080 } }],
    });
    const payload = health([weeklyFull("gpt-late", at(3)), weeklyFull("gpt-soon", at(2))]);
    const dash = renderDashboard(payload, {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toMatch(/CHATGPT .*2 7d full · next ↻2d[01]h/));
    } finally { await dash.cleanup(); }
  });
});
