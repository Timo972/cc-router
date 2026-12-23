import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentVersion } from "../utils/self-update.js";
import { KEY_DOWN, KEY_UP, renderDashboard } from "./helpers/dashboard-harness.js";
import type { DashboardHarness } from "./helpers/dashboard-harness.js";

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

/**
 * Route every fetch through `payload()` for health and record mutations.
 * `answer` holds a mutation's response back, for requests that take a while.
 */
function routeFetch(payload: () => unknown, answer?: () => Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      calls.push({ url, method, ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}) });
      return answer?.() ?? Promise.resolve(new Response(null, { status: 204 }));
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

describe("dashboard selection when the account list changes under it", () => {
  const CTRL_R = "\u0012";
  const fleet = (...ids: string[]) => health(ids.map(id => claudeAccount(id)));

  /** Wait for a visible state, then for the key handler to see it too: the
   *  frame is written just before the handler of that render is installed. */
  async function settle(dash: DashboardHarness, assertion: () => void): Promise<void> {
    await dash.waitUntil(assertion);
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  const highlighted = (dash: DashboardHarness, id: string) =>
    settle(dash, () => expect(selectedLine(dash.lastFrame())).toContain(` ${id} `));
  const nothingHighlighted = (dash: DashboardHarness, text: string) =>
    settle(dash, () => {
      expect(dash.lastFrame()).toContain(text);
      expect(selectedLine(dash.lastFrame())).toBe("");
    });

  /** Mount on `ids`, focus ACCOUNTS and walk down to `target`. */
  async function mountOn(ids: string[], target: string, props = {}) {
    const state = { payload: fleet(...ids) as unknown };
    const dash = renderDashboard(state.payload, props, { rows: 50, columns: 220 });
    await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
    let answer: (() => Promise<Response>) | undefined;
    const calls = routeFetch(() => state.payload, () => answer?.() ?? Promise.resolve(new Response(null, { status: 204 })));
    await dash.press("\t");
    await highlighted(dash, ids[0]!);
    for (const id of ids.slice(1, ids.indexOf(target) + 1)) {
      await dash.press(KEY_DOWN);
      await highlighted(dash, id);
    }
    return { dash, calls, state, holdMutations: (next: () => Promise<Response>) => { answer = next; } };
  }

  /** Press `e` and expect exactly one toggle, for `id`. */
  async function expectToggles(dash: DashboardHarness, calls: Call[], id: string) {
    const before = calls.length;
    await dash.press("e");
    await dash.waitUntil(() => expect(calls.length).toBeGreaterThan(before));
    expect(calls.slice(before)).toEqual([
      { url: `http://localhost:3456/cc-router/accounts/${id}`, method: "PATCH", body: { enabled: false } },
    ]);
  }

  it("highlights nothing while the selected account is missing, and returns to it", async () => {
    const { dash, calls, state } = await mountOn(["a1", "b2", "c3", "d4"], "c3");
    try {
      state.payload = fleet("a1", "b2", "d4");
      await nothingHighlighted(dash, "c3 is no longer listed · ↑/↓");
      await dash.press("e");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("c3 is no longer listed; nothing done"));
      expect(calls).toHaveLength(0);

      state.payload = fleet("a1", "b2", "c3", "d4");
      await highlighted(dash, "c3");
      await expectToggles(dash, calls, "c3");
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("keeps the selection through a poll that lists no accounts at all", async () => {
    const { dash, calls, state } = await mountOn(["a1", "b2", "c3"], "b2");
    try {
      state.payload = fleet();
      await settle(dash, () => expect(dash.lastFrame()).toContain("No accounts"));
      await dash.press("e");
      await dash.press(KEY_DOWN);
      state.payload = fleet("a1", "b2", "c3");
      await highlighted(dash, "b2");
      expect(calls).toHaveLength(0);
      await expectToggles(dash, calls, "b2");
    } finally { await dash.cleanup(); }
  }, 20_000);

  it.each([
    ["down picks the row that took its place", "b2", KEY_DOWN, "c3"],
    ["up picks the row above it", "b2", KEY_UP, "a1"],
    ["down after the last row picks the new last one", "d4", KEY_DOWN, "c3"],
    ["up after the last row picks the new last one", "d4", KEY_UP, "c3"],
  ])("when the selected account is gone for good, %s", async (_name, gone, key, expected) => {
    const ids = ["a1", "b2", "c3", "d4"];
    const { dash, calls, state } = await mountOn(ids, gone);
    try {
      state.payload = fleet(...ids.filter(id => id !== gone));
      await nothingHighlighted(dash, `${gone} is no longer listed`);
      await dash.press(key);
      await highlighted(dash, expected);
      await expectToggles(dash, calls, expected);
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("ignores every account key while no account is highlighted", async () => {
    const onIntent = vi.fn();
    const { dash, calls, state } = await mountOn(["a1", "b2"], "b2", { onIntent });
    try {
      state.payload = fleet("a1");
      await nothingHighlighted(dash, "b2 is no longer listed");
      for (const key of ["e", "w", "s", "d", "l", "R", CTRL_R]) {
        // Compact view's banner replaces the previous refusal, so each key has
        // to produce its own.
        await dash.press("z");
        await settle(dash, () => expect(dash.lastFrame()).toMatch(/Compact o(n|ff)/));
        await dash.press(key);
        await dash.waitUntil(() => expect(dash.lastFrame()).toContain("b2 is no longer listed; nothing done"));
      }
      expect(calls).toHaveLength(0);
      expect(onIntent).not.toHaveBeenCalled();
      expect(dash.lastFrame()).not.toMatch(/Delete "|Set \dd|Set 5h/);
    } finally { await dash.cleanup(); }
  }, 30_000);

  it("highlights nothing when accounts appear in a list that was empty", async () => {
    let payload = fleet();
    const dash = renderDashboard(payload, {}, { rows: 50, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("No accounts"));
      const calls = routeFetch(() => payload);
      await dash.press("\t");
      await settle(dash, () => expect(dash.lastFrame()).toContain("[e]"));

      payload = fleet("a1", "b2");
      await nothingHighlighted(dash, "No account selected · ↑/↓");
      await dash.press("e");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("No account selected; nothing done"));
      expect(calls).toHaveLength(0);

      await dash.press(KEY_DOWN);
      await highlighted(dash, "a1");
      await expectToggles(dash, calls, "a1");
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("highlights a row again on Tab when the selection left the list meanwhile", async () => {
    const { dash, calls, state } = await mountOn(["a1", "b2", "c3"], "b2");
    try {
      await dash.press("\u001b"); // back to the activity list
      await settle(dash, () => expect(dash.lastFrame()).not.toContain("[e]"));
      state.payload = fleet("a1", "c3");
      await settle(dash, () => expect(dash.lastFrame()).not.toContain(" b2 "));
      await dash.press("\t");
      await highlighted(dash, "c3");
      await expectToggles(dash, calls, "c3");
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("leaves a selection the user moved while the delete was running", async () => {
    const { dash, calls, holdMutations } = await mountOn(["a1", "b2", "c3", "d4"], "b2");
    try {
      let finishDelete = () => {};
      holdMutations(() => new Promise(resolve => { finishDelete = () => resolve(new Response(null, { status: 204 })); }));
      await dash.press("d");
      await settle(dash, () => expect(dash.lastFrame()).toContain('Delete "b2"'));
      await dash.press("y");
      await settle(dash, () => expect(calls.filter(c => c.method === "DELETE")).toHaveLength(1));
      await dash.press(KEY_DOWN);
      await highlighted(dash, "c3");
      await dash.press(KEY_DOWN);
      await highlighted(dash, "d4");

      finishDelete();
      await settle(dash, () => expect(dash.lastFrame()).toContain("Removed b2"));
      expect(selectedLine(dash.lastFrame())).toContain(" d4 ");
      holdMutations(() => Promise.resolve(new Response(null, { status: 204 })));
      await expectToggles(dash, calls, "d4");
    } finally { await dash.cleanup(); }
  }, 20_000);

  it.each([
    ["the next row", "b2", "c3"],
    ["the previous row for the last account", "d4", "c3"],
  ])("selects %s when a poll drops the account before its delete is answered", async (_name, target, neighbour) => {
    const ids = ["a1", "b2", "c3", "d4"];
    const { dash, calls, state, holdMutations } = await mountOn(ids, target);
    try {
      let finishDelete = () => {};
      holdMutations(() => new Promise(resolve => { finishDelete = () => resolve(new Response(null, { status: 204 })); }));
      await dash.press("d");
      await settle(dash, () => expect(dash.lastFrame()).toContain(`Delete "${target}"`));
      await dash.press("y");
      await settle(dash, () => expect(calls.filter(c => c.method === "DELETE")).toHaveLength(1));
      state.payload = fleet(...ids.filter(id => id !== target));
      await nothingHighlighted(dash, `${target} is no longer listed`);

      finishDelete();
      await highlighted(dash, neighbour);
      expect(dash.lastFrame()).toContain(`Removed ${target}`);
    } finally { await dash.cleanup(); }
  }, 20_000);

  it("keeps the selection when the delete fails", async () => {
    const { dash, calls, holdMutations } = await mountOn(["a1", "b2", "c3"], "b2");
    try {
      holdMutations(() => Promise.resolve(Response.json({ error: "busy" }, { status: 500 })));
      await dash.press("d");
      await settle(dash, () => expect(dash.lastFrame()).toContain('Delete "b2"'));
      await dash.press("y");
      await settle(dash, () => expect(dash.lastFrame()).toContain("Error:"));
      expect(calls).toHaveLength(1);
      expect(selectedLine(dash.lastFrame())).toContain(" b2 ");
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
