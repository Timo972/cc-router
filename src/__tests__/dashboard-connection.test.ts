import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentVersion } from "../utils/self-update.js";
import { createModelsApi } from "../ui/modelsApi.js";
import { renderDashboard } from "./helpers/dashboard-harness.js";

vi.mock("../utils/cli-routing.js", () => ({
  readClaudeRouting: () => ({ target: "claude", enabled: true, path: "/tmp/settings.json" }),
  readCodexRouting: () => ({ target: "codex", enabled: false, path: "/tmp/config.toml" }),
  setClaudeRouting: vi.fn(),
  setCodexRouting: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function health() {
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
    accounts: [{
      id: "max-1",
      provider: "anthropic_subscription",
      healthy: true,
      busy: false,
      requestCount: 0,
      errorCount: 0,
      expiresInMs: 3_600_000,
      lastUsedMs: 0,
      lastRefreshMs: 0,
      enabled: true,
    }],
    recentLogs: [],
  };
}

const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");

type Mode = "online" | "offline" | "rejected";

/** Health answers by `mode()`; every other request is recorded and answered 204. */
function routeFetch(mode: () => Mode) {
  const mutations: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      mutations.push({ url, method, ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}) });
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (!url.endsWith("/cc-router/health")) return Promise.resolve(Response.json({ accounts: [] }));
    const current = mode();
    if (current === "offline") return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(Response.json(current === "rejected" ? { status: "ok" } : health()));
  });
  return mutations;
}

describe("dashboard with a router that rejects the secret", () => {
  it("says so instead of claiming the proxy is not running", async () => {
    // A router with a proxySecret answers a wrong token with only `{ status }`
    // (HTTP 200), e.g. right after `configure --generate-password` and before
    // the daemon restarts.
    const dash = renderDashboard({ status: "ok" }, { authToken: "old-secret" });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("rejected the secret"));
      const frame = dash.lastFrame();
      expect(frame).toContain("cc-router stop --keep-config && cc-router start");
      expect(frame).not.toContain("Is the proxy running");
      expect(frame).not.toContain("Cannot connect");
    } finally { await dash.cleanup(); }
  });

  it("points a remote client at client.remoteSecret", async () => {
    const dash = renderDashboard({ status: "ok" }, { baseUrl: "http://10.0.0.5:3456", authToken: "wrong" });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("client.remoteSecret"));
      expect(dash.lastFrame()).not.toContain("cc-router stop");
    } finally { await dash.cleanup(); }
  });
});

describe("dashboard in client mode on a localhost tunnel", () => {
  const tunnel = { baseUrl: "http://localhost:3456", authToken: "wrong", clientMode: true };

  it("points at client.remoteSecret instead of restarting the local daemon", async () => {
    const dash = renderDashboard({ status: "ok" }, tunnel);
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("rejected the secret"));
      expect(dash.lastFrame()).toContain("Check client.remoteSecret");
      expect(dash.lastFrame()).not.toContain("cc-router stop");
    } finally { await dash.cleanup(); }
  });

  it("asks about the remote router when nothing answers, not about a local start", async () => {
    const dash = renderDashboard(new TypeError("fetch failed"), tunnel);
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("Cannot connect"));
      expect(dash.lastFrame()).toContain("Is the remote CC-Router running?");
      expect(dash.lastFrame()).not.toContain("cc-router start");
    } finally { await dash.cleanup(); }
  });

  it("names client.remoteSecret on the live view when the secret stops working", async () => {
    let mode: Mode = "online";
    const dash = renderDashboard(health(), tunnel, { rows: 40, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      routeFetch(() => mode);
      mode = "rejected";
      await dash.waitUntil(() => expect(dash.lastFrame()).toMatch(/rejected the secret · check client\.remoteSecret/));
    } finally { await dash.cleanup(); }
  }, 15_000);
});

describe("dashboard after losing the connection", () => {
  it.each(["offline", "rejected"] as const)("still says how old the data is at 80 columns (%s)", async next => {
    let mode: Mode = "online";
    const dash = renderDashboard(health(), {}, { rows: 24, columns: 80 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      routeFetch(() => mode);
      mode = next;
      // The line wraps, so join the frame before looking for it.
      const text = () => dash.lastFrame().replace(ANSI, "").replace(/\s+/g, " ");
      await dash.waitUntil(() => expect(text()).toMatch(/disconnected, retrying \(\d+\)/));
      expect(text()).toMatch(/data from \d+s ago/);
      expect(text()).toContain(next === "offline" ? "Cannot connect to http://localhost:3456" : "rejected the secret");
      expect(dash.lastFrame().split("\n").length).toBeLessThanOrEqual(24);
      expect(text()).toContain("max-1");
    } finally { await dash.cleanup(); }
  }, 15_000);

  it("keeps the live view, its focus and a half-typed cap through a failed poll", async () => {
    let mode: Mode = "online";
    const dash = renderDashboard(health(), {}, { rows: 40, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      const mutations = routeFetch(() => mode);
      await dash.press("\t");
      await dash.press("w");
      await dash.press("4");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("Set 7d cap for max-1"));

      mode = "offline";
      await dash.waitUntil(() => expect(dash.lastFrame()).toMatch(/disconnected, retrying \(\d+\)/));
      const frame = dash.lastFrame();
      expect(frame).toContain("max-1"); // last data stays on screen
      expect(frame).toContain("Set 7d cap for max-1");
      expect(frame).not.toContain("Retrying every");

      mode = "online";
      await dash.waitUntil(() => expect(dash.lastFrame()).not.toContain("disconnected"));
      expect(dash.lastFrame()).toContain("Set 7d cap for max-1");
      await dash.press("2");
      await dash.press("\r");
      await dash.waitUntil(() => expect(mutations).toHaveLength(1));
      expect(mutations[0]).toEqual({
        url: "http://localhost:3456/cc-router/accounts/max-1",
        method: "PATCH",
        body: { weeklyLimitPercent: 42 },
      });
      // Focus stayed on ACCOUNTS: its footer is still the one shown.
      expect(dash.lastFrame()).toContain("[e]");
    } finally { await dash.cleanup(); }
  }, 15_000);

  it("explains a rejected secret on the live view too", async () => {
    let mode: Mode = "online";
    const dash = renderDashboard(health(), {}, { rows: 40, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      routeFetch(() => mode);
      mode = "rejected";
      await dash.waitUntil(() => expect(dash.lastFrame()).toMatch(/disconnected, retrying \(\d+\).*rejected the secret/));
      expect(dash.lastFrame()).toContain("max-1");
    } finally { await dash.cleanup(); }
  }, 15_000);

  it("still quits on q while disconnected", async () => {
    let mode: Mode = "online";
    const dash = renderDashboard(health(), {}, { rows: 40, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      routeFetch(() => mode);
      mode = "offline";
      await vi.waitFor(() => expect(dash.lastFrame()).toMatch(/disconnected|Retrying every/), { timeout: 5_000, interval: 10 });
      await dash.press("q");
      await dash.waitForExit();
    } finally { await dash.cleanup(); }
  }, 15_000);
});

describe("dashboard error screen before the first connection", () => {
  it.each([["q", "q"], ["Esc", "\u001b"]])("quits on %s", async (_name, key) => {
    const dash = renderDashboard(new TypeError("fetch failed"));
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[q] quit"));
      expect(dash.lastFrame()).toContain("Is the proxy running?");
      await dash.press(key);
      await dash.waitForExit();
    } finally { await dash.cleanup(); }
  });
});

describe("dashboard models list from an untrusted router", () => {
  const payload = {
    routing: { anthropicDefaultModel: { bad: true }, openAIDefaultModel: "gpt-5-codex" },
    models: [
      { id: "anthropic/claude-good" },
      { object: "model" },
      { id: 42 },
      null,
      "openai/bare-string",
      { id: "openai/gpt-5-codex", owned_by: { nested: true } },
    ],
  };

  it("keeps only entries with a string id and drops malformed fields", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(payload));
    const status = await createModelsApi("http://router.local").list();
    expect(status.models).toEqual([{ id: "anthropic/claude-good" }, { id: "openai/gpt-5-codex" }]);
    expect(status.routing).toEqual({ openAIDefaultModel: "gpt-5-codex" });
  });

  it("renders the valid models instead of crashing", async () => {
    const dash = renderDashboard(health(), {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[R] reload"));
      vi.mocked(globalThis.fetch).mockImplementation(input => Promise.resolve(
        String(input).endsWith("/cc-router/models") ? Response.json(payload) : Response.json(health()),
      ));
      await dash.press("m");
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("anthropic/claude-good");
        expect(dash.lastFrame()).toContain("openai/gpt-5-codex");
        expect(dash.lastFrame()).toContain("Loaded 2 models");
      });
    } finally { await dash.cleanup(); }
  });
});
