import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentVersion } from "../utils/self-update.js";
import { KEY_DOWN, renderDashboard } from "./helpers/dashboard-harness.js";

vi.mock("../utils/cli-routing.js", () => ({
  readClaudeRouting: () => ({ target: "claude", enabled: true, path: "/tmp/settings.json" }),
  readCodexRouting: () => ({ target: "codex", enabled: false, path: "/tmp/config.toml" }),
  setClaudeRouting: vi.fn(),
  setCodexRouting: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function claudeAccount(id: string, opts: { limited?: boolean; enabled?: boolean } = {}) {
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
    enabled: opts.enabled ?? true,
    rateLimits: {
      // A limited account sorts below the usable ones, which is what moves
      // rows under an open prompt.
      status: opts.limited ? "rate_limited" : "allowed",
      fiveHourUtil: opts.limited ? 1 : 0.1,
      fiveHourReset: 0,
      sevenDayUtil: 0.1,
      sevenDayReset: 0,
      claim: "",
      plan: "max",
      requestsLimit: 0,
      lastUpdated: 1,
    },
  };
}

function health(accounts: Array<ReturnType<typeof claudeAccount>>) {
  const enabled = accounts.filter(account => account.enabled).length;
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
    operational: {
      auth: { required: false },
      providers: {
        anthropic: { configured: accounts.length > 0, accounts: accounts.length, healthy: accounts.length, enabled },
        openai: { configured: false, accounts: 0, healthy: 0, enabled: 0 },
      },
      endpoints: {
        health: "/cc-router/health",
        accounts: "/cc-router/accounts",
        messages: "/v1/messages",
        responses: "/v1/responses",
        models: "/v1/models",
      },
      routing: { anthropicAliases: [], openAIAliases: [] },
      capabilities: {
        anthropicMessages: true,
        openAIResponses: false,
        crossProviderMessages: false,
        dynamicModels: true,
        accountManagement: true,
      },
    },
    accounts,
    recentLogs: [],
  };
}

interface Call { url: string; method: string; body?: unknown }

/** Route every fetch through `payload()` for health and record mutations. */
function routeFetch(payload: () => unknown): Call[] {
  const calls: Call[] = [];
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      calls.push({ url, method, ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}) });
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (url.endsWith("/cc-router/accounts")) return Promise.resolve(Response.json({ accounts: [] }));
    return Promise.resolve(Response.json(payload()));
  });
  return calls;
}

/** Wait until the stubbed health has been polled `n` more times. */
async function waitForPolls(n: number): Promise<void> {
  const fetchMock = vi.mocked(globalThis.fetch);
  const healthPolls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/cc-router/health")).length;
  const start = healthPolls();
  await vi.waitFor(() => expect(healthPolls()).toBeGreaterThanOrEqual(start + n), { timeout: 8_000, interval: 20 });
  // Let the last poll's render commit before the next key reads its closure.
  await new Promise(resolve => setTimeout(resolve, 80));
}

const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
const selectedLine = (frame: string) =>
  frame.replace(ANSI, "").split("\n").find(line => line.startsWith("▶")) ?? "";

describe("dashboard account actions stay on the account they were started for", () => {
  it("deletes the account the confirmation named even after the rows re-sort", async () => {
    let payload = health([claudeAccount("alpha"), claudeAccount("beta")]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.press("d");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain('Delete "alpha"'));

      // alpha hits its limit while the prompt is open: it moves below beta.
      payload = health([claudeAccount("alpha", { limited: true }), claudeAccount("beta")]);
      await waitForPolls(2);
      expect(dash.lastFrame()).toContain('Delete "alpha"');

      await dash.press("y");
      await dash.waitUntil(() => expect(calls.filter(c => c.method === "DELETE")).toHaveLength(1));
      expect(calls.find(c => c.method === "DELETE")?.url).toBe("http://localhost:3456/cc-router/accounts/alpha");
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("deletes nothing when the named account disappeared before y", async () => {
    let payload = health([claudeAccount("alpha"), claudeAccount("beta")]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.press("d");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain('Delete "alpha"'));

      payload = health([claudeAccount("beta")]);
      await waitForPolls(2);

      await dash.press("y");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("alpha is no longer listed"));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(calls.filter(c => c.method === "DELETE")).toHaveLength(0);
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("applies a typed cap to the account the prompt named even after the rows re-sort", async () => {
    let payload = health([claudeAccount("alpha"), claudeAccount("beta")]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.press("w");
      await dash.press("5");
      await dash.press("0");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("Set 7d cap for alpha"));

      payload = health([claudeAccount("alpha", { limited: true }), claudeAccount("beta")]);
      await waitForPolls(2);
      expect(dash.lastFrame()).toContain("Set 7d cap for alpha");

      await dash.press("\r");
      await dash.waitUntil(() => expect(calls.filter(c => c.method === "PATCH")).toHaveLength(1));
      expect(calls[0]).toEqual({
        url: "http://localhost:3456/cc-router/accounts/alpha",
        method: "PATCH",
        body: { weeklyLimitPercent: 50 },
      });
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("keeps the row highlighted on focus selected when the rows re-sort, so e toggles that account", async () => {
    let payload = health([claudeAccount("alpha"), claudeAccount("beta")]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.waitUntil(() => expect(selectedLine(dash.lastFrame())).toContain("alpha"));

      payload = health([claudeAccount("alpha", { limited: true }), claudeAccount("beta")]);
      await waitForPolls(2);
      expect(selectedLine(dash.lastFrame())).toContain("alpha");

      await dash.press("e");
      await dash.waitUntil(() => expect(calls.filter(c => c.method === "PATCH")).toHaveLength(1));
      expect(calls[0]).toEqual({
        url: "http://localhost:3456/cc-router/accounts/alpha",
        method: "PATCH",
        body: { enabled: false },
      });
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("selects a neighbouring row after a delete instead of jumping to the top", async () => {
    let payload = health([claudeAccount("acc-a"), claudeAccount("acc-b"), claudeAccount("acc-c")]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.press(KEY_DOWN);
      await dash.press("d");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain('Delete "acc-b"'));
      await dash.press("y");
      await dash.waitUntil(() => expect(calls.filter(c => c.method === "DELETE")).toHaveLength(1));
      payload = health([claudeAccount("acc-a"), claudeAccount("acc-c")]);
      await waitForPolls(2);
      expect(selectedLine(dash.lastFrame())).toContain("acc-c");
    } finally { await dash.cleanup(); }
  }, 20_000);
});

describe("dashboard provider-wide toggles", () => {
  it("asks before disabling every account of a provider", async () => {
    const payload = health([claudeAccount("alpha"), claudeAccount("beta")]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.press("a");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("Disable all 2 Claude accounts?"));
      expect(calls).toHaveLength(0);
      await dash.press("n");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("nothing disabled"));
      expect(calls).toHaveLength(0);

      await dash.press("a");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("Disable all 2 Claude accounts?"));
      await dash.press("y");
      await dash.waitUntil(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toEqual({
        url: "http://localhost:3456/cc-router/accounts/providers/anthropic_subscription",
        method: "PATCH",
        body: { enabled: false },
      });
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("enables a partly disabled provider without asking", async () => {
    const payload = health([claudeAccount("alpha"), claudeAccount("beta", { enabled: false })]);
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await dash.press("a");
      await dash.waitUntil(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ method: "PATCH", body: { enabled: true } });
      expect(dash.lastFrame()).not.toContain("Disable all");
    } finally { await dash.cleanup(); }
  }, 20_000);
});
