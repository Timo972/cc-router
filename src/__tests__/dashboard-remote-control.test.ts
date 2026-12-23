import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentVersion } from "../utils/self-update.js";
import { KEY_DOWN, KEY_UP, renderDashboard, type DashboardHarness } from "./helpers/dashboard-harness.js";

// The suite runs with an empty home directory (helpers/isolated-home.ts).
const dir = join(homedir(), ".claude", "sessions");
const file = join(dir, `${process.pid}.json`);

function connect(fields: Record<string, unknown> = {}) {
  writeFileSync(file, JSON.stringify({
    pid: process.pid, // alive for as long as the test is
    sessionId: "abc-1",
    cwd: join(homedir(), "shop"),
    startedAt: Date.now() - 5 * 60_000,
    name: "Laptop",
    nameSource: "user",
    status: "busy",
    bridgeSessionId: "session_01",
    ...fields,
  }));
}

function health() {
  return {
    status: "ok", version: getCurrentVersion(), mode: "standalone", target: "api.anthropic.com", uptime: 60,
    totalRequests: 0, totalErrors: 0, totalRefreshes: 0,
    totalCacheReadTokens: 0, totalCacheCreationTokens: 0, totalInputTokens: 0, totalOutputTokens: 0,
    accounts: [], recentLogs: [],
  };
}

let dashboard: DashboardHarness | undefined;
beforeEach(() => { mkdirSync(dir, { recursive: true }); });
afterEach(async () => {
  await dashboard?.cleanup();
  dashboard = undefined;
  rmSync(join(homedir(), ".claude"), { recursive: true, force: true });
  rmSync(join(homedir(), ".claude.json"), { force: true });
  vi.unstubAllGlobals();
});

const frame = () => dashboard!.lastFrame();
const row = () => frame().split("\n").find(text => text.includes("● "));

/** The conversation behind the session, with one message from a phone. */
function converse() {
  const project = join(homedir(), ".claude", "projects", join(homedir(), "shop").replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "abc-1.jsonl"), [
    { type: "bridge-session", ownerAccountUuid: "u-1" },
    { type: "permission-mode", permissionMode: "auto" },
    { type: "user", origin: { kind: "human" }, clientPlatform: "ios", timestamp: new Date(Date.now() - 3 * 60_000).toISOString() },
    { type: "assistant", gitBranch: "main", message: { model: "claude-opus-5-6", usage: { input_tokens: 84_000 } } },
  ].map(record => `${JSON.stringify(record)}\n`).join(""));
  writeFileSync(join(homedir(), ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-1", emailAddress: "me@example.com" } }));
}

describe("dashboard: Remote Control sessions", () => {
  it("shows a row per connected session", async () => {
    connect();
    converse();
    dashboard = renderDashboard(health());
    await dashboard.waitUntil(() => expect(frame()).toMatch(/REMOTE CONTROL {2}1 connected/));
    expect(row()).toMatch(/● Laptop\s+shop\s+busy\s+iPhone\/iPad 3m ago\s+up 5m/);
    expect(frame()).not.toContain("me@example.com");
  });

  it("says so when nobody has written yet", async () => {
    connect();
    dashboard = renderDashboard(health());
    await dashboard.waitUntil(() => expect(row()).toContain("no message yet"));
  });

  it("opens the details with Tab and closes them with Esc", async () => {
    connect();
    converse();
    dashboard = renderDashboard(health());
    await dashboard.waitUntil(() => expect(row()).toBeDefined());
    await dashboard.press("\t");
    await dashboard.waitUntil(() => expect(frame()).toContain("SESSION DETAILS"));
    expect(row()).toContain("▶");
    for (const detail of [
      /Last message\s+\d\d:\d\d:\d\d from iPhone\/iPad/,
      /Account\s+me@example\.com/,
      /Model\s+claude-opus-5-6 · 84\.0k context/,
      /Permissions\s+auto/,
      /Folder\s+.*shop · branch main/,
      /Open\s+https:\/\/claude\.ai\/code\/session_01/,
    ]) expect(frame()).toMatch(detail);
    await dashboard.press("\u001b");
    await dashboard.waitUntil(() => expect(frame()).not.toContain("SESSION DETAILS"));
  });

  it("moves between sessions with the arrow keys", async () => {
    connect();
    // The parent process outlives the test as well.
    writeFileSync(join(dir, `${process.ppid}.json`), JSON.stringify({
      pid: process.ppid, sessionId: "abc-2", cwd: join(homedir(), "blog"), startedAt: Date.now(), name: "Second",
      nameSource: "user", status: "idle", bridgeSessionId: "session_02",
    }));
    dashboard = renderDashboard(health());
    await dashboard.waitUntil(() => expect(frame()).toContain("2 connected"));
    await dashboard.press("\t");
    await dashboard.waitUntil(() => expect(frame()).toContain("code/session_01"));
    await dashboard.press(KEY_DOWN);
    await dashboard.waitUntil(() => expect(frame()).toContain("code/session_02"));
    await dashboard.press(KEY_UP);
    await dashboard.waitUntil(() => expect(frame()).toContain("code/session_01"));
  });

  it("shows nothing without a session, and Tab goes straight to the accounts", async () => {
    connect({ bridgeSessionId: undefined });
    dashboard = renderDashboard(health());
    await dashboard.waitUntil(() => expect(frame()).toContain("ACCOUNTS"));
    expect(frame()).not.toContain("REMOTE CONTROL");
    await dashboard.press("\t");
    await dashboard.waitUntil(() => expect(frame()).toContain("[l] re-auth"));
  });

  it("notices a session that starts, and lets go of the focus when it ends", async () => {
    dashboard = renderDashboard(health());
    await dashboard.waitUntil(() => expect(frame()).toContain("ACCOUNTS"));
    connect({ nameSource: "derived", name: "shop-8a", status: "idle" });
    await dashboard.waitUntil(() => expect(row()).toMatch(/● shop\s+idle/));
    // The frame is written just before the key handler learns about the session.
    await new Promise(resolve => setTimeout(resolve, 60));
    await dashboard.press("\t");
    await dashboard.waitUntil(() => expect(frame()).toContain("SESSION DETAILS"));
    rmSync(file);
    await dashboard.waitUntil(() => expect(frame()).not.toContain("REMOTE CONTROL"));
    await dashboard.waitUntil(() => expect(frame()).toContain("[m] models"));
  }, 20_000);

  it("keeps the row on one line and the frame inside a small terminal", async () => {
    connect({ name: "a very long session name ".repeat(6) });
    converse();
    dashboard = renderDashboard(health(), {}, { columns: 60, rows: 24 });
    await dashboard.waitUntil(() => expect(row()).toContain("…"));
    await dashboard.press("\t");
    await dashboard.waitUntil(() => expect(frame()).toContain("SESSION DETAILS"));
    expect(frame().split("\n").length).toBeLessThanOrEqual(24);
  });
});
