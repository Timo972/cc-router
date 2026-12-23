import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claudeLoginIsShared,
  createLongLivedTokenWithClaudeCli,
  extractLongLivedToken,
  locateClaudeCli,
  loginWithClaudeCli,
  resolveClaudeCli,
} from "../providers/anthropic/claude-cli.js";
import type { OAuthTokens } from "../proxy/types.js";

const ok = (tokens: OAuthTokens) => async () => ({ ok: true as const, tokens });
const tokens = (accessToken: string): OAuthTokens => ({
  accessToken,
  refreshToken: "sk-ant-ort01-r",
  expiresAt: 1_900_000_000_000,
  scopes: ["user:inference", "user:profile"],
});

/** A fake child process: emits `exit` with `code` after the caller writes `stdoutChunks`. */
function fakeSpawn(code: number, stdoutChunks: string[] = []) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawn = vi.fn((command: string, args: string[]) => {
    calls.push({ command, args });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    setImmediate(() => {
      for (const chunk of stdoutChunks) child.stdout.write(chunk);
      child.stdout.end();
      child.emit("exit", code, null);
    });
    return child;
  }) as never;
  return { spawn, calls };
}

describe("extractLongLivedToken", () => {
  it("returns the last token across repeated ANSI-coloured frames", () => {
    const frame = (n: number) => `\x1b[33msk-ant-oat01-${"a".repeat(30)}${n}\x1b[39m\n`;
    expect(extractLongLivedToken(frame(1) + "Store this token securely\n" + frame(2)))
      .toBe(`sk-ant-oat01-${"a".repeat(30)}2`);
  });
  it("returns null when nothing matches", () => {
    expect(extractLongLivedToken("Browser didn't open?\nsk-ant-ort01-not-an-access-token")).toBeNull();
  });
});

describe("resolveClaudeCli", () => {
  it("throws a not_found setup error when claude is missing", async () => {
    const execFile = vi.fn((_c: string, _a: string[], cb: (e: Error | null) => void) =>
      cb(Object.assign(new Error("nope"), { code: "ENOENT" }))) as never;
    await expect(resolveClaudeCli({ execFile, platform: "linux" }))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "not_found" } });
  });
});

describe("loginWithClaudeCli on macOS, inside Claude Code's own login", () => {
  it("passes --claudeai and --email and returns the newly stored credentials", async () => {
    const { spawn, calls } = fakeSpawn(0);
    const extract = vi.fn()
      .mockResolvedValueOnce({ ok: true, tokens: tokens("sk-ant-oat01-old") })
      .mockResolvedValueOnce({ ok: true, tokens: tokens("sk-ant-oat01-new") });
    const result = await loginWithClaudeCli({ email: "me@example.com" }, { spawn, extract, execFile: okExecFile(), platform: "darwin" });
    expect(result.accessToken).toBe("sk-ant-oat01-new");
    expect(calls[0]).toEqual({ command: "claude", args: ["auth", "login", "--claudeai", "--email", "me@example.com"] });
    expect(extract.mock.calls).toEqual([[], []]);
  });

  it("fails when login exits 0 but the stored token is unchanged", async () => {
    const { spawn } = fakeSpawn(0);
    const extract = ok(tokens("sk-ant-oat01-same"));
    await expect(loginWithClaudeCli({}, { spawn, extract, execFile: okExecFile(), platform: "darwin" }))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "not_found" } });
  });

  it("treats a non-zero exit as a cancellation", async () => {
    const { spawn } = fakeSpawn(1);
    await expect(loginWithClaudeCli({}, { spawn, extract: ok(tokens("x")), execFile: okExecFile(), platform: "darwin" }))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "user_cancelled" } });
  });
});

describe("loginWithClaudeCli on Windows and Linux, in a directory of its own", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cc-router-login-test-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  /** A `claude auth login` that writes `accessToken` into the CLAUDE_CONFIG_DIR it was given. */
  function fakeLogin(accessToken: string | null, code = 0) {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawn = vi.fn((_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      calls.push({ args, env: options.env });
      const child = new EventEmitter();
      setImmediate(() => {
        if (accessToken) {
          writeFileSync(
            join(options.env["CLAUDE_CONFIG_DIR"]!, ".credentials.json"),
            JSON.stringify({ claudeAiOauth: tokens(accessToken) }),
          );
        }
        child.emit("exit", code, null);
      });
      return child;
    }) as never;
    return { calls, deps: { spawn, execFile: okExecFile(), platform: "linux" as const, loginRoot: root } };
  }

  it("signs in below the root, returns those tokens and leaves nothing behind", async () => {
    const { calls, deps } = fakeLogin("sk-ant-oat01-new");
    const result = await loginWithClaudeCli({ email: "me@example.com" }, deps);
    expect(result).toEqual(tokens("sk-ant-oat01-new"));
    expect(calls[0]!.args).toEqual(["auth", "login", "--claudeai", "--email", "me@example.com"]);
    expect(dirname(calls[0]!.env["CLAUDE_CONFIG_DIR"]!)).toBe(root);
    expect(readdirSync(root)).toEqual([]);
  });

  it("creates a missing root", async () => {
    const { deps } = fakeLogin("sk-ant-oat01-new");
    await expect(loginWithClaudeCli({}, { ...deps, loginRoot: join(root, "new", ".cc-router") }))
      .resolves.toMatchObject({ accessToken: "sk-ant-oat01-new" });
  });

  it("keeps the router variables away from the sign-in", async () => {
    const { calls, deps } = fakeLogin("sk-ant-oat01-new");
    await loginWithClaudeCli({}, { ...deps, env: { HOME: "/home/me", ANTHROPIC_BASE_URL: "http://localhost:3456", ANTHROPIC_AUTH_TOKEN: "x" } });
    expect(Object.keys(calls[0]!.env).sort()).toEqual(["CLAUDE_CONFIG_DIR", "HOME"]);
  });

  it("cleans up after a cancelled sign-in", async () => {
    const { deps } = fakeLogin("sk-ant-oat01-new", 1);
    await expect(loginWithClaudeCli({}, deps))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "user_cancelled" } });
    expect(readdirSync(root)).toEqual([]);
  });

  it("cleans up when the sign-in stored nothing or never started", async () => {
    await expect(loginWithClaudeCli({}, fakeLogin(null).deps))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "not_found" } });
    const spawn = vi.fn(() => {
      const child = new EventEmitter();
      setImmediate(() => child.emit("error", new Error("spawn failed")));
      return child;
    }) as never;
    await expect(loginWithClaudeCli({}, { ...fakeLogin(null).deps, spawn })).rejects.toThrow("spawn failed");
    expect(readdirSync(root)).toEqual([]);
  });

  it("returns the account although the directory cannot be deleted, and removes the tokens in it", async () => {
    const { calls, deps } = fakeLogin("sk-ant-oat01-new");
    const removeDir = vi.fn(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
    await expect(loginWithClaudeCli({}, { ...deps, removeDir })).resolves.toMatchObject({ accessToken: "sk-ant-oat01-new" });
    expect(existsSync(join(calls[0]!.env["CLAUDE_CONFIG_DIR"]!, ".credentials.json"))).toBe(false);
  });

  it("removes old leftovers and spares a sign-in running in another terminal", async () => {
    const old = join(root, "claude-login-old");
    const running = join(root, "claude-login-running");
    const unrelated = join(root, "usage");
    for (const dir of [old, running, unrelated]) mkdirSync(dir);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    utimesSync(unrelated, twoHoursAgo, twoHoursAgo);
    await loginWithClaudeCli({}, fakeLogin("sk-ant-oat01-new").deps);
    expect(readdirSync(root).sort()).toEqual(["claude-login-running", "usage"]);
  });
});

describe("claudeLoginIsShared", () => {
  it("is true on macOS only", () => {
    expect(claudeLoginIsShared("darwin")).toBe(true);
    expect(claudeLoginIsShared("win32")).toBe(false);
    expect(claudeLoginIsShared("linux")).toBe(false);
  });
});

describe("createLongLivedTokenWithClaudeCli", () => {
  it("mirrors stdout and returns the captured token", async () => {
    const token = `sk-ant-oat01-${"b".repeat(40)}`;
    const { spawn, calls } = fakeSpawn(0, ["Creating...\n", `\x1b[33m${token}\x1b[39m\n`]);
    const mirrored = new PassThrough();
    let seen = "";
    mirrored.on("data", c => { seen += c; });
    const result = await createLongLivedTokenWithClaudeCli({ spawn, stdout: mirrored, execFile: okExecFile(), platform: "linux" });
    expect(result).toEqual({ accessToken: token });
    expect(seen).toContain("Creating...");
    expect(calls[0]).toEqual({ command: "claude", args: ["setup-token"] });
  });

  it("returns null when no token appears in the output", async () => {
    const { spawn } = fakeSpawn(0, ["nothing here\n"]);
    await expect(createLongLivedTokenWithClaudeCli({ spawn, stdout: new PassThrough(), execFile: okExecFile(), platform: "linux" }))
      .resolves.toBeNull();
  });
});

// ─── Windows: claude.exe, or the JS entry behind an npm/pnpm shim ───────────

const NPM_DIR = "C:\\Users\\dev\\AppData\\Roaming\\npm";
const PNPM_DIR = "C:\\Users\\dev\\AppData\\Local\\pnpm";
const NATIVE_DIR = "C:\\Users\\dev\\.local\\bin";
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const NPM_ENTRY = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const PNPM_ENTRY = `${PNPM_DIR}\\global\\5\\.pnpm\\@anthropic-ai+claude-code@2.1.276\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;

/** What `npm install -g @anthropic-ai/claude-code` writes as claude.cmd. */
const NPM_CMD_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  "IF EXIST \"%dp0%\\node.exe\" (",
  "  SET \"_prog=%dp0%\\node.exe\"",
  ") ELSE (",
  "  SET \"_prog=node\"",
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*",
  "",
].join("\r\n");

/** What `npm install -g` writes as claude.ps1 next to it. */
const NPM_PS1_SHIM = [
  "#!/usr/bin/env pwsh",
  "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
  "",
  "$exe=\"\"",
  "$ret=0",
  "if (Test-Path \"$basedir/node$exe\") {",
  "  & \"$basedir/node$exe\"  \"$basedir/node_modules/@anthropic-ai/claude-code/cli.js\" $args",
  "  $ret=$LASTEXITCODE",
  "} else {",
  "  & \"node$exe\"  \"$basedir/node_modules/@anthropic-ai/claude-code/cli.js\" $args",
  "  $ret=$LASTEXITCODE",
  "}",
  "exit $ret",
  "",
].join("\n");

/** What `pnpm add -g @anthropic-ai/claude-code` writes as claude.CMD. */
const PNPM_CMD_SHIM = [
  "@SETLOCAL",
  "@IF NOT DEFINED NODE_PATH (",
  "  @SET \"NODE_PATH=C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\node_modules\"",
  ") ELSE (",
  "  @SET \"NODE_PATH=C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\node_modules;%NODE_PATH%\"",
  ")",
  "@IF EXIST \"%~dp0\\node.exe\" (",
  "  \"%~dp0\\node.exe\"  \"%~dp0\\global\\5\\.pnpm\\@anthropic-ai+claude-code@2.1.276\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*",
  ") ELSE (",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  "  node  \"%~dp0\\global\\5\\.pnpm\\@anthropic-ai+claude-code@2.1.276\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*",
  ")",
  "",
].join("\r\n");

/** A Windows-like filesystem: case-insensitive, files only. */
function windowsFs(files: Record<string, string>) {
  const byPath = new Map(Object.entries(files).map(([path, text]) => [path.toLowerCase(), text]));
  return {
    existsSync: (path: string) => byPath.has(path.toLowerCase()),
    readFileSync: (path: string) => {
      const text = byPath.get(path.toLowerCase());
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return text;
    },
  };
}

const PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

describe("locateClaudeCli", () => {
  it("keeps the bare `claude` on macOS and Linux", () => {
    const fs = windowsFs({});
    expect(locateClaudeCli({ platform: "darwin", fs })).toEqual({ command: "claude", args: [] });
    expect(locateClaudeCli({ platform: "linux", fs })).toEqual({ command: "claude", args: [] });
  });

  it("prefers claude.exe anywhere on PATH over an npm shim earlier on PATH", () => {
    const fs = windowsFs({
      [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM,
      [NPM_ENTRY]: "// cli",
      [`${NATIVE_DIR}\\claude.exe`]: "MZ",
    });
    const env = { Path: `${NPM_DIR};${NATIVE_DIR}`, PATHEXT };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: `${NATIVE_DIR}\\claude.exe`, args: [] });
  });

  it("runs the JS entry of an npm claude.cmd shim with this Node", () => {
    const fs = windowsFs({
      [`${NPM_DIR}\\claude`]: "#!/bin/sh",
      [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM,
      [`${NPM_DIR}\\claude.ps1`]: NPM_PS1_SHIM,
      [NPM_ENTRY]: "// cli",
    });
    const env = { Path: `C:\\Windows\\system32;${NPM_DIR}\\`, PATHEXT };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: NODE, args: [NPM_ENTRY] });
  });

  it("reads a pnpm claude.CMD shim", () => {
    const fs = windowsFs({ [`${PNPM_DIR}\\claude.CMD`]: PNPM_CMD_SHIM, [PNPM_ENTRY]: "// cli" });
    const env = { PATH: PNPM_DIR, PATHEXT };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: NODE, args: [PNPM_ENTRY] });
  });

  it("falls back to the PowerShell shim when PATHEXT does not list .cmd", () => {
    const fs = windowsFs({
      [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM,
      [`${NPM_DIR}\\claude.ps1`]: NPM_PS1_SHIM,
      [NPM_ENTRY]: "// cli",
    });
    const env = { Path: NPM_DIR, PATHEXT: ".COM;.EXE" };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: NODE, args: [NPM_ENTRY] });
  });

  it("falls back to the bare name when no usable claude is on PATH", () => {
    // A shim whose entry is gone, and a shim that runs no JS file.
    const fs = windowsFs({
      [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM,
      [`${PNPM_DIR}\\claude.cmd`]: "@echo off\r\nC:\\tools\\other.exe %*\r\n",
    });
    const env = { Path: `${NPM_DIR};${PNPM_DIR}`, PATHEXT };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: "claude", args: [] });
    expect(locateClaudeCli({ platform: "win32", env: {}, fs, execPath: NODE }))
      .toEqual({ command: "claude", args: [] });
  });
});

describe("Claude Code CLI on Windows with an npm install", () => {
  const fs = windowsFs({ [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM, [NPM_ENTRY]: "// cli" });
  const env = { Path: NPM_DIR, PATHEXT };

  it("checks the version through Node and the shim's JS entry, never a shell", async () => {
    const execFile = vi.fn((_c: string, _a: string[], cb: (e: Error | null, stdout: string) => void) =>
      cb(null, "2.1.276\n")) as never;
    await expect(resolveClaudeCli({ execFile, platform: "win32", env, fs, execPath: NODE }))
      .resolves.toEqual({ command: NODE, args: [NPM_ENTRY] });
    expect(vi.mocked(execFile as (c: string, a: string[]) => void).mock.calls[0]!.slice(0, 2))
      .toEqual([NODE, [NPM_ENTRY, "--version"]]);
  });

  it("starts `claude auth login` as node <cli.js> with inherited stdio and no shell", async () => {
    const seen: Array<{ command: string; args: string[]; options: { shell?: unknown; stdio?: unknown } }> = [];
    const spawn = vi.fn((command: string, args: string[], options: { shell?: unknown; stdio?: unknown }) => {
      seen.push({ command, args, options });
      const child = new EventEmitter();
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    }) as never;
    const loginRoot = mkdtempSync(join(tmpdir(), "cc-router-login-test-"));
    try {
      await loginWithClaudeCli(
        { email: "me@example.com" },
        { spawn, extract: ok(tokens("sk-ant-oat01-new")), execFile: okExecFile(), platform: "win32", env, fs, execPath: NODE, loginRoot },
      );
    } finally {
      rmSync(loginRoot, { recursive: true, force: true });
    }
    expect(seen[0]!.command).toBe(NODE);
    expect(seen[0]!.args).toEqual([NPM_ENTRY, "auth", "login", "--claudeai", "--email", "me@example.com"]);
    expect(seen[0]!.options.shell).toBeUndefined();
    expect(seen[0]!.options.stdio).toBe("inherit");
  });

  it.runIf(process.platform === "win32")("really runs an npm shim's entry on Windows, without a shell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-router-claude-shim-"));
    try {
      const entryDir = join(dir, "node_modules", "@anthropic-ai", "claude-code");
      mkdirSync(entryDir, { recursive: true });
      writeFileSync(join(entryDir, "cli.js"), "console.log(\"2.1.276 (Claude Code)\");\n");
      writeFileSync(join(dir, "claude.cmd"), NPM_CMD_SHIM);
      await expect(resolveClaudeCli({ env: { Path: dir, PATHEXT } }))
        .resolves.toEqual({ command: process.execPath, args: [join(entryDir, "cli.js")] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts `claude setup-token` the same way", async () => {
    const { spawn, calls } = fakeSpawn(0, [`sk-ant-oat01-${"c".repeat(40)}\n`]);
    await createLongLivedTokenWithClaudeCli({
      spawn, stdout: new PassThrough(), execFile: okExecFile(), platform: "win32", env, fs, execPath: NODE,
    });
    expect(calls[0]).toEqual({ command: NODE, args: [NPM_ENTRY, "setup-token"] });
  });
});

function okExecFile() {
  return vi.fn((_c: string, _a: string[], cb: (e: Error | null, stdout: string) => void) =>
    cb(null, "2.1.276\n")) as never;
}
