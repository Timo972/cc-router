import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRemoteSessionReader } from "../utils/remote-sessions.js";

const CWD = join("/home", "me", "shop");
const alive = () => true;
let home: string;
let sessions: string;
let transcript: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cc-router-sessions-"));
  sessions = join(home, ".claude", "sessions");
  const project = join(home, ".claude", "projects", CWD.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(sessions, { recursive: true });
  mkdirSync(project, { recursive: true });
  transcript = join(project, "abc-1.jsonl");
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function session(pid: number, fields: Record<string, unknown> = {}) {
  writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({
    pid, sessionId: "abc-1", cwd: CWD, startedAt: 1_000, name: "Laptop", nameSource: "user",
    status: "idle", bridgeSessionId: "session_01", ...fields,
  }));
}
const lines = (...records: object[]) => records.map(record => `${JSON.stringify(record)}\n`).join("");
const prompt = (fields: Record<string, unknown> = {}) => ({
  type: "user", origin: { kind: "human" }, promptSource: "typed", timestamp: "2026-12-22T15:00:00.000Z",
  message: { content: "SECRET TEXT" }, ...fields,
});
const answer = (fields: Record<string, unknown> = {}) => ({
  type: "assistant", gitBranch: "main",
  message: { model: "claude-opus-5-6", usage: { input_tokens: 10, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 990, output_tokens: 5 } },
  ...fields,
});
const first = (read = createRemoteSessionReader(home, alive)) => read()[0]!;

describe("connected sessions", () => {
  it("lists them oldest first, with a link to open them", () => {
    session(12, { startedAt: 2_000, status: "busy", name: "Second" });
    session(11);
    expect(createRemoteSessionReader(home, alive)()).toEqual([
      { pid: 11, name: "Laptop", cwd: CWD, folder: "shop", status: "idle", startedAt: 1_000, url: "https://claude.ai/code/session_01" },
      { pid: 12, name: "Second", cwd: CWD, folder: "shop", status: "busy", startedAt: 2_000, url: "https://claude.ai/code/session_01" },
    ]);
  });

  it("skips sessions without Remote Control", () => {
    session(11, { bridgeSessionId: undefined });
    session(12, { bridgeSessionId: null });
    session(13, { bridgeSessionId: "" });
    expect(createRemoteSessionReader(home, alive)()).toEqual([]);
  });

  it("skips what a crashed Claude Code left behind", () => {
    session(11);
    session(12);
    expect(createRemoteSessionReader(home, pid => pid === 12)().map(s => s.pid)).toEqual([12]);
  });

  it("leaves out a generated name: it only repeats the folder", () => {
    session(11, { name: "shop-8a", nameSource: "derived" });
    expect(first()).toMatchObject({ name: undefined, folder: "shop" });
  });

  it("removes control characters, which could move the cursor inside the dashboard", () => {
    session(11, { name: "a\u001b[2Jb\nc", status: "id\u0007le" });
    expect(first()).toMatchObject({ name: "a[2Jbc", status: "idle" });
  });

  it("survives a missing directory, broken files and unexpected fields", () => {
    expect(createRemoteSessionReader(join(home, "missing"), alive)()).toEqual([]);
    writeFileSync(join(sessions, "1.json"), "{ half");
    writeFileSync(join(sessions, "2.json"), "null");
    writeFileSync(join(sessions, "3.key"), "secret");
    mkdirSync(join(sessions, "4.json"));
    session(5, { pid: "5" });
    session(6, { cwd: 7, startedAt: "x", name: 8, status: null, sessionId: "../../x" });
    const found = createRemoteSessionReader(home, alive)();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ pid: 6, name: undefined, folder: undefined, status: undefined });
  });
});

describe("details from the conversation", () => {
  it.each([
    [{ clientPlatform: "ios", promptSource: "sdk" }, "iPhone/iPad"],
    [{ clientPlatform: "android", promptSource: "sdk" }, "Android"],
    [{ clientPlatform: "web_claude_ai", promptSource: "sdk" }, "browser"],
    [{ clientPlatform: "desktop_app", promptSource: "sdk" }, "desktop app"],
    [{ clientPlatform: "watch\u001b[2J", promptSource: "sdk" }, "watch[2J"],
    [{ promptSource: "typed" }, "this computer"],
    [{ promptSource: "queued", queueSkipSlashCommands: true }, "phone/browser"],
    [{ promptSource: "queued", queueSkipSlashCommands: true, clientPlatform: "ios" }, "iPhone/iPad"],
    [{ promptSource: "queued" }, undefined],
    [{ promptSource: "sdk" }, undefined],
  ])("says where the last message came from: %j", (fields, from) => {
    session(11);
    writeFileSync(transcript, lines(prompt(), prompt({ ...fields, timestamp: "2026-12-22T16:00:00.000Z" })));
    expect(first().lastMessage).toEqual({ at: Date.parse("2026-12-22T16:00:00.000Z"), from });
  });

  it("counts only what a person sent in the main conversation", () => {
    session(11);
    writeFileSync(transcript, lines(
      prompt({ clientPlatform: "ios" }),
      prompt({ origin: { kind: "task-notification" }, promptSource: "system" }),
      prompt({ isSidechain: true }),
      prompt({ isMeta: true }),
      { type: "user", message: { content: [{ type: "tool_result" }] } },
    ));
    expect(first().lastMessage?.from).toBe("iPhone/iPad");
  });

  it("reads model, context size, permission mode and branch, but never the text", () => {
    session(11);
    writeFileSync(transcript, lines(
      { type: "permission-mode", permissionMode: "auto" }, prompt(), answer(),
      answer({ isSidechain: true, message: { model: "claude-haiku-5-5", usage: { input_tokens: 1 } } }),
      answer({ message: { model: "<synthetic>", usage: { input_tokens: 0 } } }),
    ));
    expect(first()).toMatchObject({ model: "claude-opus-5-6", contextTokens: 81_000, permissionMode: "auto", branch: "main" });
    expect(JSON.stringify(first())).not.toContain("SECRET");
  });

  it("knows when the last message was sent even if it is not in the transcript", () => {
    session(11, { promptedAt: 5_000 });
    expect(first().lastMessage).toEqual({ at: 5_000 });
    writeFileSync(transcript, lines(prompt()));
    expect(first().lastMessage?.at).toBe(Date.parse("2026-12-22T15:00:00.000Z"));
  });

  it("does not show the placeholder branch of a folder without a repository", () => {
    session(11);
    writeFileSync(transcript, lines(answer({ gitBranch: "HEAD" })));
    expect(first().branch).toBeUndefined();
  });

  it("names the account only when it is the one that owns the session", () => {
    session(11);
    writeFileSync(transcript, lines({ type: "bridge-session", ownerAccountUuid: "u-1" }));
    const login = (accountUuid: string) => writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid, emailAddress: "me@example.com" },
    }));
    login("u-1");
    expect(first().account).toBe("me@example.com");
    login("u-2-other");
    expect(first().account).toBeUndefined();
  });

  it("follows a growing conversation and waits for a half-written line", () => {
    session(11);
    writeFileSync(transcript, lines(prompt({ clientPlatform: "ios" })));
    const read = createRemoteSessionReader(home, alive);
    expect(first(read).lastMessage?.from).toBe("iPhone/iPad");
    const next = lines(prompt({ clientPlatform: "android" }));
    appendFileSync(transcript, next.slice(0, 40));
    expect(first(read).lastMessage?.from).toBe("iPhone/iPad");
    appendFileSync(transcript, next.slice(40));
    expect(first(read).lastMessage?.from).toBe("Android");
    appendFileSync(transcript, lines(answer()));
    expect(first(read)).toMatchObject({ lastMessage: { from: "Android" }, model: "claude-opus-5-6" });
  });

  it("starts near the end of a huge conversation and starts over when the file is replaced", () => {
    session(11);
    const filler = lines({ type: "attachment", text: "ä".repeat(1_000) }).repeat(2_500);
    writeFileSync(transcript, lines(answer({ message: { model: "too-far-back", usage: {} } })) + filler + lines(prompt({ clientPlatform: "ios" })));
    const read = createRemoteSessionReader(home, alive);
    const found = first(read);
    expect(found.lastMessage?.from).toBe("iPhone/iPad");
    expect(found.model).toBeUndefined();
    writeFileSync(transcript, lines(prompt()));
    expect(first(read).lastMessage?.from).toBe("this computer");
  });
});
