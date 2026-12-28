import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentVersion } from "../utils/self-update.js";
import { KEY_DOWN, renderDashboard } from "./helpers/dashboard-harness.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeAccount(id: string) {
  return {
    id,
    provider: "anthropic_subscription" as string,
    xai: undefined as { tier: number } | undefined,
    healthy: true,
    busy: false,
    inFlightRequests: 0,
    activeSessions: 0,
    requestCount: 3,
    errorCount: 0,
    expiresInMs: 3_600_000,
    lastUsedMs: 0,
    lastRefreshMs: 0,
    enabled: true,
    sessionLimitPercent: 100,
    weeklyLimitPercent: 100,
    modelCooldowns: [],
    rateLimits: {
      status: "allowed",
      fiveHourUtil: 0.4,
      fiveHourReset: 0,
      sevenDayUtil: 0.2,
      sevenDayReset: 0,
      claim: "",
      plan: "max",
      requestsLimit: 0,
      lastUpdated: 0,
      usage: {
        fiveHour: { utilization: 0.4, resetAt: 0 },
        sevenDay: { utilization: 0.2, resetAt: 0 },
        modelLimits: [{
          modelFamily: "fable",
          displayName: "Claude Fable",
          utilization: 0.3,
          resetAt: 0,
          active: true,
          severity: "",
        }],
        extraUsage: { enabled: false, spendLimitReached: false, usable: false },
        fetchedAt: 1,
        fetchStatus: "fresh",
      },
    },
  };
}

/** A payload shaped like the real deployment that surfaced the bug: many
 *  accounts and a full activity buffer, which renders far taller than a
 *  typical terminal pane. */
function tallHealth() {
  return {
    status: "ok",
    mode: "direct",
    target: "api.anthropic.com",
    uptime: 60_000,
    totalRequests: 86,
    totalErrors: 0,
    totalRefreshes: 0,
    totalCacheReadTokens: 1000,
    totalCacheCreationTokens: 10,
    totalInputTokens: 1200,
    totalOutputTokens: 50,
    operational: {
      auth: { required: false },
      providers: {
        anthropic: { configured: true, accounts: 9, healthy: 9, enabled: 9 },
        openai: { configured: false, accounts: 0, healthy: 0, enabled: 0 },
        xai: { configured: false, accounts: 0, healthy: 0, enabled: 0 },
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
    accounts: Array.from({ length: 9 }, (_, i) => makeAccount(`account-${String(i + 1).padStart(2, "0")}`)),
    recentLogs: Array.from({ length: 50 }, (_, i) => ({
      ts: 50_000 - i,
      accountId: `row${String(i + 1).padStart(2, "0")}`,
      model: "claude-fable-5",
      type: "route",
      statusCode: 200,
      durationMs: 5,
    })),
  };
}

function frameHeight(frame: string): number {
  return frame.split("\n").length;
}

/** An account whose usage carries many model-limit rows — renders much
 *  taller than the fleet's average row. */
function tallAccount(id: string) {
  const account = makeAccount(id);
  account.rateLimits.usage.modelLimits = Array.from({ length: 8 }, (_, i) => ({
    modelFamily: `family-${i}`,
    displayName: `Model Family ${i}`,
    utilization: 0.85,
    resetAt: 0,
    active: true,
    severity: "warning",
  }));
  return account;
}

describe("dashboard viewport fitting", () => {
  it("fits the frame into a short terminal and keeps the header visible", async () => {
    // Ink can only erase as many lines as the viewport holds. A frame taller
    // than the terminal makes every poll re-append it, scrolling the header
    // and OPERATIONS panel permanently out of view — the reported bug.
    const dash = renderDashboard(tallHealth(), {}, { rows: 45, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(45);
      });
      const frame = dash.lastFrame();
      expect(frame).toContain("CC-Router");
      expect(frame).toContain("OPERATIONS");
    } finally {
      await dash.cleanup();
    }
  });

  it("shrinks the activity list before anything else on a mid-size terminal", async () => {
    // 60 rows: the chrome fits, so the activity list absorbs the deficit —
    // fewer rows visible, but the newest entries and the header both stay.
    const dash = renderDashboard(tallHealth(), {}, { rows: 60, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("RECENT ACTIVITY");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(60);
      });
      const frame = dash.lastFrame();
      expect(frame).toContain("CC-Router");
      expect(frame).toContain("row01"); // newest entry still listed
    } finally {
      await dash.cleanup();
    }
  });

  it("re-fits immediately on a width-only resize that wraps lines taller", async () => {
    // Ink lays out at the new width on its own, but without a rows change the
    // old hook bailed out of the React commit — so the fitting effect never
    // remeasured the wrapped (taller) content and the overflow jump returned
    // until the next poll. Any resize must trigger a re-fit.
    const health = tallHealth();
    health.recentLogs = health.recentLogs.map(log => ({
      ...log,
      details: `sticky routed with a rather long explanation ${"x".repeat(110)}`,
    }));
    const dash = renderDashboard(health, {}, { rows: 60, columns: 220 });
    const ansi = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
    const maxLineWidth = (frame: string): number =>
      Math.max(...frame.split("\n").map(l => l.replace(ansi, "").length));
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("RECENT ACTIVITY");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(60);
      });

      // Freeze polling so only the resize path can trigger the re-fit.
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
      dash.resize({ columns: 90 });

      await dash.waitUntil(() => {
        const frame = dash.lastFrame();
        // Laid out at the new width...
        expect(maxLineWidth(frame)).toBeLessThanOrEqual(90);
        // ...and still fitting the viewport, header intact.
        expect(frameHeight(frame)).toBeLessThanOrEqual(60);
        expect(frame).toContain("CC-Router");
      });
    } finally {
      await dash.cleanup();
    }
  });

  it("never emits an unbounded frame while settling after a shrink", async () => {
    // The viewport bound must hold on EVERY React commit, not just the
    // settled one: a shrink that waits for the passive measurement effect
    // emits the old, now-oversized layout first — and one oversized frame is
    // all it takes for the terminal to scroll the header away.
    const dash = renderDashboard(tallHealth(), {}, { rows: 120, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("row20");
      });

      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
      const before = dash.frames().length;
      dash.resize({ rows: 35, columns: 90 });

      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("CC-Router");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(35);
      });
      // Ink itself synchronously repaints the PREVIOUS commit's tree inside
      // the resize event, before React can deliver the new bound — that one
      // transient cannot be intercepted, but it is capped by the previous
      // viewport's bound. Everything React emits afterwards must carry the
      // new bound. Without the synchronous bound, the narrower wrapping
      // produced fully unbounded (~144-line) frames here.
      const heights = dash.frames().slice(before).map(frameHeight);
      for (const height of heights) {
        expect(height).toBeLessThanOrEqual(120 - 1); // never unbounded
      }
      expect(heights.filter(h => h > 35).length).toBeLessThanOrEqual(1);
    } finally {
      await dash.cleanup();
    }
  });

  it("keeps the selected account and its delete confirmation visible in a short pane", async () => {
    // Blind whole-frame clipping let keyboard navigation select an account
    // that was below the clip — and the delete confirmation rendered below
    // it too, so a user could confirm a deletion without seeing the target
    // or the prompt. The accounts list must follow its selection like the
    // activity list does.
    const dash = renderDashboard(tallHealth(), {}, { rows: 25, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(25);
      });

      await dash.press("\t");        // focus the accounts panel
      await dash.press(KEY_DOWN, 8); // walk to the last account

      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("account-09");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(25);
      });

      await dash.press("d");
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain('Delete "account-09"');
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(25);
      });
    } finally {
      await dash.cleanup();
    }
  }, 20_000);

  it("does not oscillate when the next hidden account is much taller than average", async () => {
    // The grow step estimated the next account's height from the AVERAGE of
    // the visible rows. Two short accounts followed by one tall account made
    // grow-add and overflow-remove alternate forever — hundreds of repaints
    // per second and React's maximum-update-depth warning.
    const health = tallHealth();
    health.accounts = [makeAccount("short-01"), makeAccount("short-02"), tallAccount("tall-03")];
    // 36 rows is the reproducing band: two short accounts fit with enough
    // slack that the average-based estimate keeps re-admitting the tall one.
    const dash = renderDashboard(health, {}, { rows: 36, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
      });
      // Freeze polling so any further repaints can only come from the
      // fitting controller itself.
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
      await new Promise(resolve => setTimeout(resolve, 300));
      const settled = dash.frames().length;
      await new Promise(resolve => setTimeout(resolve, 400));
      const later = dash.frames().length;
      expect(later - settled).toBeLessThanOrEqual(2);
      expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(36);
    } finally {
      await dash.cleanup();
    }
  });

  it("keeps the delete confirmation visible when the selected account fills the pane", async () => {
    // A single account with many capacity rows can occupy the whole short
    // pane; the prompt used to render BELOW the account rows, where the clip
    // swallowed it — while confirmDelete input stayed armed, so an unseen
    // `y` deleted the account.
    const health = tallHealth();
    health.accounts = [tallAccount("tall-only")];
    const dash = renderDashboard(health, {}, { rows: 20, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(20);
      });
      await dash.press("\t"); // focus accounts
      await dash.press("d");
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain('Delete "tall-only"');
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(20);
      });
    } finally {
      await dash.cleanup();
    }
  }, 15_000);

  it("keeps the selected model above the clip in a short pane", async () => {
    // The models window followed its selection but at a fixed 16 rows; in a
    // short pane the outer clip hid its bottom rows while [c]/[o] still
    // applied the invisible selection.
    const health = tallHealth();
    health.accounts = [makeAccount("only-account")];
    const modelsPayload = {
      routing: {},
      models: Array.from({ length: 16 }, (_, i) => ({
        id: `anthropic/model-${String(i + 1).padStart(2, "0")}`,
      })),
    };
    const dash = renderDashboard(health, {}, { rows: 25, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
      });
      // Route model-list calls to the models payload; keep health for the poll.
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: unknown) =>
        String(url).includes("/cc-router/models")
          ? Response.json(modelsPayload)
          : Response.json(health),
      ));

      await dash.press("m"); // loads models and focuses the panel
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("MODELS");
      });
      await dash.press(KEY_DOWN, 15);

      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("model-16");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(25);
      });
    } finally {
      await dash.cleanup();
    }
  }, 20_000);

  it("does not oscillate when hidden activity rows wrap to several lines", async () => {
    // The log growth step assumed one line per row. A long details value in
    // a narrow pane wraps to 3-4 lines, so grow-add and overflow-remove
    // alternated forever — 300+ repaints per 400ms at 56 rows x 80 columns.
    const health = tallHealth();
    health.accounts = [makeAccount("only-account")];
    health.recentLogs = health.recentLogs.map(log => ({ ...log, details: "x".repeat(200) }));
    // Mid-band of the reproduction: 200-char details oscillate at rows 54-70.
    const dash = renderDashboard(health, {}, { rows: 60, columns: 80 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("RECENT ACTIVITY");
      });
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
      await new Promise(resolve => setTimeout(resolve, 300));
      const settled = dash.frames().length;
      await new Promise(resolve => setTimeout(resolve, 400));
      const later = dash.frames().length;
      expect(later - settled).toBeLessThanOrEqual(2);
      expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(60);
    } finally {
      await dash.cleanup();
    }
  });

  it("keeps the delete confirmation visible even when only the header fits", async () => {
    // With the operations panel present, an 11-12 row pane clipped the
    // prompt that sat under the ACCOUNTS header — while confirmDelete input
    // stayed armed. An active prompt must outrank everything except the
    // header bar itself.
    const health = tallHealth();
    health.accounts = [makeAccount("only-account")];
    const dash = renderDashboard(health, {}, { rows: 12, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("CC-Router");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(12);
      });
      await dash.press("\t");
      await dash.press("d");
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain('Delete "only-account"');
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(12);
      });
    } finally {
      await dash.cleanup();
    }
  }, 15_000);

  it("shrinks the model window below three rows so the selection stays visible", async () => {
    // In a 14-16 row pane the chrome leaves room for only one or two model
    // rows; a hard minimum of three rendered a third row below the clip that
    // the selection could land on while [c]/[o] stayed armed.
    const health = tallHealth();
    health.accounts = [makeAccount("only-account")];
    const modelsPayload = {
      routing: {},
      models: Array.from({ length: 16 }, (_, i) => ({
        id: `anthropic/model-${String(i + 1).padStart(2, "0")}`,
      })),
    };
    const dash = renderDashboard(health, {}, { rows: 15, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("CC-Router");
      });
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: unknown) =>
        String(url).includes("/cc-router/models")
          ? Response.json(modelsPayload)
          : Response.json(health),
      ));
      await dash.press("m");
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("MODELS");
      });
      await dash.press(KEY_DOWN, 2);
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("model-03");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(15);
      });
    } finally {
      await dash.cleanup();
    }
  }, 15_000);

  it("re-expands a denied list once the fleet shrinks", async () => {
    // Account rows are one line, so height variance comes from fleet size.
    // A large fleet is windowed; after a poll drops to three accounts the
    // previously hidden last id must become visible.
    const grown = tallHealth();
    grown.accounts = Array.from({ length: 12 }, (_, i) => makeAccount(`acc-${String(i + 1).padStart(2, "0")}`));
    const shrunk = tallHealth();
    shrunk.accounts = grown.accounts.slice(0, 3);
    let payload: unknown = grown;
    const dash = renderDashboard(grown, {}, { rows: 32, columns: 220 });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json(payload)));
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
      });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(dash.lastFrame()).not.toContain("acc-12");

      payload = shrunk;
      await vi.waitFor(() => {
        expect(dash.lastFrame()).toContain("acc-03");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(32);
      }, { timeout: 12_000, interval: 100 });
    } finally {
      await dash.cleanup();
    }
  }, 20_000);

  it("does not oscillate when the selection at the end of the list shifts the window on resize", async () => {
    // followScrollWindow derives the window offset from the visible count,
    // so with the LAST account selected, a controller-driven grow/shrink
    // also shifts the offset. When the offsets were part of the memory
    // reset key, that reset wiped the pending attempt before the overflow
    // could be denied — grow and shrink alternated forever (200+ repaints
    // per 400ms across rows 26-32).
    const health = tallHealth();
    health.accounts = [tallAccount("tall-01"), makeAccount("short-02")];
    const dash = renderDashboard(health, {}, { rows: 30, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
      });
      await dash.press("\t");
      await dash.press(KEY_DOWN); // select the last account
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
      await new Promise(resolve => setTimeout(resolve, 300));
      const settled = dash.frames().length;
      await new Promise(resolve => setTimeout(resolve, 400));
      const later = dash.frames().length;
      expect(later - settled).toBeLessThanOrEqual(2);
      expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(30);
      expect(dash.lastFrame()).toContain("short-02"); // selection stays visible
    } finally {
      await dash.cleanup();
    }
  }, 15_000);

  it("fits the capacity rows listed under the selected account without oscillating", async () => {
    // With ACCOUNTS focused the selected account lists one row per model
    // allowance and cooldown. Those extra lines must go through the same
    // measured fit as everything else: the frame stays bounded, the selection
    // and its rows stay visible, and moving to a short account re-fits.
    const health = tallHealth();
    health.accounts = [makeAccount("short-01"), tallAccount("tall-02"), makeAccount("short-03")];
    const dash = renderDashboard(health, {}, { rows: 30, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("ACCOUNTS");
      });
      await dash.press("\t");
      await dash.press(KEY_DOWN);
      await dash.waitUntil(() => {
        const frame = dash.lastFrame();
        expect(frame).toContain("tall-02");
        expect(frame).toContain("Model Family 0 · included available 85%");
        expect(frameHeight(frame)).toBeLessThanOrEqual(30);
      });
      vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
      await new Promise(resolve => setTimeout(resolve, 300));
      const settled = dash.frames().length;
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(dash.frames().length - settled).toBeLessThanOrEqual(2);
      expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(30);

      await dash.press(KEY_DOWN);
      await dash.waitUntil(() => {
        const frame = dash.lastFrame();
        expect(frame).toContain("short-03");
        expect(frame).toContain("Claude Fable · included available 30%");
        expect(frame).not.toContain("Model Family 0 · included");
        expect(frameHeight(frame)).toBeLessThanOrEqual(30);
      });
    } finally {
      await dash.cleanup();
    }
  }, 15_000);

  describe("with three capacity rows per account", () => {
    const ansi = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
    const accountLines = (frame: string) =>
      frame.replace(ansi, "").split("\n").filter(line => /^[ ▶]● account-\d\d /.test(line)).length;

    /** `count` accounts with a Fable, an Opus and a Sonnet allowance each. */
    function threeModelHealth(count: number) {
      const health = tallHealth();
      health.accounts = health.accounts.slice(0, count);
      for (const account of health.accounts) {
        const [fable] = account.rateLimits.usage.modelLimits;
        account.rateLimits.usage.modelLimits = ["Fable", "Opus", "Sonnet"].map(name => ({
          ...fable!, modelFamily: name.toLowerCase(), displayName: `Claude ${name}`,
        }));
      }
      // The second model is the one that needs attention.
      health.accounts[0]!.rateLimits.usage.modelLimits[1]!.utilization = 1;
      return { ...health, version: getCurrentVersion(), recentLogs: [] };
    }

    it("shows as many accounts in a 120x24 terminal as without the rows", async () => {
      // Four is what fits when no account lists any rows. Three rows cost two
      // of them, and in compact view they left a single account above six
      // free lines.
      const dash = renderDashboard(threeModelHealth(9), {}, { rows: 24, columns: 120 });
      try {
        await dash.waitUntil(() => expect(dash.lastFrame()).toContain("ACCOUNTS"));
        await dash.press("\t");
        await dash.waitUntil(() => expect(accountLines(dash.lastFrame())).toBeGreaterThanOrEqual(4));
        // The exhausted model is the row that stays.
        expect(dash.lastFrame().replace(ansi, "")).toMatch(/Claude Opus · exhausted 100%.* · \+2 more/);
        expect(dash.lastFrame()).not.toContain("Claude Sonnet ·");
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(24);

        vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* hang */ })));
        await new Promise(resolve => setTimeout(resolve, 300));
        const settled = dash.frames().length;
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(dash.frames().length - settled).toBeLessThanOrEqual(2);

        await dash.press("z");
        await dash.waitUntil(() => expect(accountLines(dash.lastFrame())).toBeGreaterThanOrEqual(7));
        expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(24);
      } finally {
        await dash.cleanup();
      }
    }, 15_000);

    it("lists every row when all accounts are visible anyway", async () => {
      const dash = renderDashboard(threeModelHealth(2), {}, { rows: 24, columns: 120 });
      try {
        await dash.waitUntil(() => expect(dash.lastFrame()).toContain("ACCOUNTS"));
        await dash.press("\t");
        await dash.waitUntil(() => {
          const frame = dash.lastFrame().replace(ansi, "");
          expect(accountLines(frame)).toBe(2);
          for (const name of ["Fable", "Opus", "Sonnet"]) expect(frame).toContain(`Claude ${name} · `);
          expect(frame).not.toContain(" more");
        });
      } finally {
        await dash.cleanup();
      }
    }, 15_000);
  });

  it.each([60, 80, 96, 100, 103])("shows the whole unsaved marker at %i columns", async columns => {
    const codexRateLimits = { status: "ok", plan: "plus", lastUpdated: 1, buckets: [] };
    const health = tallHealth();
    health.accounts = [
      Object.assign(makeAccount("gpt-unsaved"), { provider: "openai_subscription", credentialsPendingWrite: true, codexRateLimits }),
      Object.assign(makeAccount("gpt-saved"), { provider: "openai_subscription", codexRateLimits }),
    ];
    const ansi = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
    const dash = renderDashboard(health, {}, { rows: 60, columns });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("gpt-saved"));
      const line = (id: string) =>
        dash.lastFrame().replace(ansi, "").split("\n").find(l => l.includes(` ${id} `)) ?? "";
      expect(line("gpt-unsaved")).toContain("unsaved · no quota");
      expect(line("gpt-saved")).toContain("plus · no quota");
      // The marker stays inside the note column, so the columns after it line up.
      expect(line("gpt-unsaved").trimEnd().length).toBe(line("gpt-saved").trimEnd().length);
    } finally {
      await dash.cleanup();
    }
  });

  it("keeps every account on one aligned line in an 80-column terminal", async () => {
    // The table is 95 columns wide. Ink wraps each cell on its own, so below
    // that every row doubled in height, the columns stopped lining up, and an
    // 80x24 terminal showed half the accounts.
    const health = tallHealth();
    const widest = health.accounts[2];
    Object.assign(widest, { credentialsPendingWrite: true });
    widest.rateLimits.usage.modelLimits[0].utilization = 1;
    widest.rateLimits.usage.extraUsage = { enabled: true, spendLimitReached: true, usable: false };
    const ansi = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
    const dash = renderDashboard(health, {}, { rows: 100, columns: 80 });
    try {
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("account-09"));
      await dash.press("\t");
      await dash.waitUntil(() => expect(dash.lastFrame()).toContain("[e]"));
      const lines = dash.lastFrame().replace(ansi, "").split("\n");
      const rowIndex = (id: string) => lines.findIndex(line => line.includes(` ${id} `));
      const first = rowIndex("account-01");
      expect(first).toBeGreaterThan(0);
      // Selected first row lists its capacity row below it; the rest follow
      // one line each.
      for (let i = 2; i <= 9; i++) {
        expect(rowIndex(`account-0${i}`)).toBe(first + i);
      }
      expect(lines[rowIndex("account-03")]).toContain("unsaved");
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);

      const legend = lines[first - 1];
      expect(legend).toContain("note");
      expect(legend).toContain("↻5h");
      expect(legend).not.toContain("rst");
      // The 5h column sits at the same offset in the legend and the rows.
      expect(lines[rowIndex("account-02")].indexOf("40%") + 3).toBe(legend.indexOf("5h") + 2);

      const footer = lines.filter(line => line.includes("[Tab]"));
      expect(footer).toHaveLength(1);
      expect(footer[0]).toContain("[d]");
      expect(footer[0]).toContain("[^R]");
      expect(footer[0]).toContain("[q]");
    } finally {
      await dash.cleanup();
    }
  }, 15_000);

  it("still shows the full 20 activity rows when the terminal is tall enough", async () => {
    const dash = renderDashboard(tallHealth(), {}, { rows: 120, columns: 220 });
    try {
      await dash.waitUntil(() => {
        expect(dash.lastFrame()).toContain("row20");
      });
      expect(dash.lastFrame()).not.toContain("row21");
      expect(frameHeight(dash.lastFrame())).toBeLessThanOrEqual(120);
    } finally {
      await dash.cleanup();
    }
  });

  it("shows the DETAILS box for the selected activity row", async () => {
    const health = tallHealth();
    health.operational.providers.openai = { configured: true, accounts: 1, healthy: 1, enabled: 1 };
    health.operational.providers.xai = { configured: true, accounts: 1, healthy: 1, enabled: 1 };
    health.accounts = [
      ...health.accounts.slice(0, 2),
      {
        ...makeAccount("chatgpt-ok"),
        id: "chatgpt-ok",
        provider: "openai_subscription",
      },
      {
        ...makeAccount("grok"),
        id: "grok",
        provider: "xai_subscription",
        xai: { tier: 1 },
        activeSessions: 2,
      },
    ];
    const dash = renderDashboard(health, {}, { rows: 120, columns: 220 });
    try {
      await dash.waitUntil(() => {
        const frame = dash.lastFrame();
        expect(frame).toContain("DETAILS");
        expect(frame).toContain("row01");
        const claudeAt = frame.indexOf("CLAUDE");
        const chatgptAt = frame.indexOf("CHATGPT");
        const grokAt = frame.indexOf("GROK");
        expect(claudeAt).toBeGreaterThan(-1);
        expect(chatgptAt).toBeGreaterThan(claudeAt);
        expect(grokAt).toBeGreaterThan(chatgptAt);
        expect(frame).toContain("account-01");
        expect(frame).toContain("chatgpt-ok");
        expect(frame).toContain("grok");
        expect(frame).toContain("tier 1");
        expect(frame).toContain("Grok 1/1");
      });
    } finally {
      await dash.cleanup();
    }
  });
});
