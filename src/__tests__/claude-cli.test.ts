import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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

describe("loginWithClaudeCli", () => {
  it("passes --claudeai and --email and returns the newly stored credentials", async () => {
    const { spawn, calls } = fakeSpawn(0);
    const extract = vi.fn()
      .mockResolvedValueOnce({ ok: true, tokens: tokens("sk-ant-oat01-old") })
      .mockResolvedValueOnce({ ok: true, tokens: tokens("sk-ant-oat01-new") });
    const result = await loginWithClaudeCli({ email: "me@example.com" }, { spawn, extract, execFile: okExecFile(), platform: "linux" });
    expect(result.accessToken).toBe("sk-ant-oat01-new");
    expect(calls[0]).toEqual({ command: "claude", args: ["auth", "login", "--claudeai", "--email", "me@example.com"] });
  });

  it("fails when login exits 0 but the stored token is unchanged", async () => {
    const { spawn } = fakeSpawn(0);
    const extract = ok(tokens("sk-ant-oat01-same"));
    await expect(loginWithClaudeCli({}, { spawn, extract, execFile: okExecFile(), platform: "linux" }))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "not_found" } });
  });

  it("treats a non-zero exit as a cancellation", async () => {
    const { spawn } = fakeSpawn(1);
    await expect(loginWithClaudeCli({}, { spawn, extract: ok(tokens("x")), execFile: okExecFile(), platform: "linux" }))
      .rejects.toMatchObject({ classification: { stage: "credential_read", reason: "user_cancelled" } });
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

// ─── Windows: claude.exe, or the target behind an npm/pnpm shim ─────────────

const NPM_DIR = "C:\\Users\\Dev User\\AppData\\Roaming\\npm";
const PNPM_DIR = "C:\\Users\\Dev User\\AppData\\Local\\pnpm";
const NATIVE_DIR = "C:\\Users\\Dev User\\.local\\bin";
const NODE = "C:\\Program Files\\nodejs\\node.exe";

// The shims below are copied from real global installs on Windows 11, with only
// the install directory replaced. Claude Code 2.1.113 and later declares
// bin/claude.exe, 2.1.112 and earlier cli.js.
const crlf = (text: string) => text.replace(/\n/g, "\r\n");

/** claude.cmd: npm 11.19, claude-code 2.1.357. */
const NPM_CMD_SHIM = crlf(String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
`);

/** claude.ps1: npm 11.19, claude-code 2.1.357. */
const NPM_PS1_SHIM = String.raw`#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}
# Support pipeline input
if ($MyInvocation.ExpectingInput) {
  $input | & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args
} else {
  & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args
}
exit $LASTEXITCODE
`;

/** claude.cmd: npm 11.19, claude-code 2.1.112. */
const NPM_CMD_SHIM_JS = crlf(String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
`);

/** claude.ps1: npm 11.19, claude-code 2.1.112. */
const NPM_PS1_SHIM_JS = String.raw`#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}
$ret=0
if (Test-Path "$basedir/node$exe") {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args
  } else {
    & "$basedir/node$exe"  "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args
  }
  $ret=$LASTEXITCODE
} else {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "node$exe"  "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args
  } else {
    & "node$exe"  "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args
  }
  $ret=$LASTEXITCODE
}
exit $ret
`;

/** claude.CMD: pnpm 11.18, claude-code 2.1.357. */
const PNPM11_CMD_SHIM = crlf(String.raw`@SETLOCAL
@"%~dp0\..\global\v11\49c8-1a2a3573c3e-f881414439fcb87e\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
`);

/** claude.CMD: pnpm 11.18, claude-code 2.1.112. */
const PNPM11_CMD_SHIM_JS = crlf(String.raw`@SETLOCAL
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\..\global\v11\160c-1a2a35804dd-d2b25965e5625e65\node_modules\@anthropic-ai\claude-code\cli.js" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\..\global\v11\160c-1a2a35804dd-d2b25965e5625e65\node_modules\@anthropic-ai\claude-code\cli.js" %*
)
`);

/** claude.CMD: pnpm 10.23, claude-code 2.1.357. */
const PNPM10_CMD_SHIM = crlf(String.raw`@SETLOCAL
@IF NOT DEFINED NODE_PATH (
  @SET "NODE_PATH=C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\claude-code\bin\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\claude-code\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\node_modules"
) ELSE (
  @SET "NODE_PATH=C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\claude-code\bin\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\claude-code\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules;C:\Users\Dev User\AppData\Local\pnpm\global\5\.pnpm\node_modules;%NODE_PATH%"
)
@"%~dp0\global\5\.pnpm\@anthropic-ai+claude-code@2.1.357\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
`);

/** What pnpm's shim writer emits when the package sits on another drive. */
const PNPM_CMD_SHIM_OTHER_DRIVE = crlf(String.raw`@SETLOCAL
@"D:\pnpm global\claude-code\bin\claude.exe"   %*
`);

const NPM_EXE = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const NPM_JS = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const PNPM11_EXE = `${PNPM_DIR}\\global\\v11\\49c8-1a2a3573c3e-f881414439fcb87e\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const PNPM11_JS = `${PNPM_DIR}\\global\\v11\\160c-1a2a35804dd-d2b25965e5625e65\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const PNPM10_EXE = `${PNPM_DIR}\\global\\5\\.pnpm\\@anthropic-ai+claude-code@2.1.357\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;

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
      [NPM_EXE]: "MZ",
      [`${NATIVE_DIR}\\claude.exe`]: "MZ",
    });
    const env = { Path: `${NPM_DIR};${NATIVE_DIR}`, PATHEXT };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: `${NATIVE_DIR}\\claude.exe`, args: [] });
  });

  it.each([
    ["npm", `${NPM_DIR}\\claude.cmd`, NPM_CMD_SHIM, NPM_EXE],
    ["pnpm 11", `${PNPM_DIR}\\bin\\claude.CMD`, PNPM11_CMD_SHIM, PNPM11_EXE],
    ["pnpm 10", `${PNPM_DIR}\\claude.CMD`, PNPM10_CMD_SHIM, PNPM10_EXE],
    ["pnpm on another drive", `${PNPM_DIR}\\claude.CMD`, PNPM_CMD_SHIM_OTHER_DRIVE, "D:\\pnpm global\\claude-code\\bin\\claude.exe"],
  ])("starts the claude.exe behind a current shim directly, without Node (%s)", (_name, shim, text, exe) => {
    const fs = windowsFs({ [shim]: text, [exe]: "MZ" });
    const env = { Path: `C:\\Windows\\system32;${win32.dirname(shim)}\\`, PATHEXT };
    expect(locateClaudeCli({ platform: "win32", env, fs, execPath: NODE }))
      .toEqual({ command: exe, args: [] });
  });

  it.each([
    ["npm", `${NPM_DIR}\\claude.cmd`, NPM_CMD_SHIM_JS, NPM_JS],
    ["pnpm 11", `${PNPM_DIR}\\bin\\claude.CMD`, PNPM11_CMD_SHIM_JS, PNPM11_JS],
  ])("runs the cli.js behind a 2.1.112 or older shim with this Node (%s)", (_name, shim, text, entry) => {
    const dir = win32.dirname(shim);
    // A node.exe next to the shim is one of the shim's own candidates, never claude.
    const fs = windowsFs({ [shim]: text, [entry]: "// cli", [`${dir}\\node.exe`]: "MZ" });
    expect(locateClaudeCli({ platform: "win32", env: { Path: dir, PATHEXT }, fs, execPath: NODE }))
      .toEqual({ command: NODE, args: [entry] });
  });

  it("falls back to the PowerShell shim when PATHEXT does not list .cmd", () => {
    const env = { Path: NPM_DIR, PATHEXT: ".COM;.EXE" };
    const current = windowsFs({
      [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM,
      [`${NPM_DIR}\\claude.ps1`]: NPM_PS1_SHIM,
      [NPM_EXE]: "MZ",
    });
    expect(locateClaudeCli({ platform: "win32", env, fs: current, execPath: NODE }))
      .toEqual({ command: NPM_EXE, args: [] });
    const old = windowsFs({ [`${NPM_DIR}\\claude.ps1`]: NPM_PS1_SHIM_JS, [NPM_JS]: "// cli" });
    expect(locateClaudeCli({ platform: "win32", env, fs: old, execPath: NODE }))
      .toEqual({ command: NODE, args: [NPM_JS] });
  });

  it("falls back to the bare name when no usable claude is on PATH", () => {
    // A shim whose target is gone, and a script that is no npm or pnpm shim.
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
  const fs = windowsFs({ [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM, [NPM_EXE]: "MZ" });
  const env = { Path: NPM_DIR, PATHEXT };

  it("checks the version of the shim's claude.exe, never through a shell", async () => {
    const execFile = okExecFile();
    await expect(resolveClaudeCli({ execFile, platform: "win32", env, fs, execPath: NODE }))
      .resolves.toEqual({ command: NPM_EXE, args: [] });
    expect(vi.mocked(execFile as (c: string, a: string[]) => void).mock.calls[0]!.slice(0, 2))
      .toEqual([NPM_EXE, ["--version"]]);
  });

  it("starts `claude auth login` as claude.exe with inherited stdio and no shell", async () => {
    const seen: Array<{ command: string; args: string[]; options: { shell?: unknown; stdio?: unknown } }> = [];
    const spawn = vi.fn((command: string, args: string[], options: { shell?: unknown; stdio?: unknown }) => {
      seen.push({ command, args, options });
      const child = new EventEmitter();
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    }) as never;
    const extract = vi.fn()
      .mockResolvedValueOnce({ ok: true, tokens: tokens("sk-ant-oat01-old") })
      .mockResolvedValueOnce({ ok: true, tokens: tokens("sk-ant-oat01-new") });
    await loginWithClaudeCli(
      { email: "me@example.com" },
      { spawn, extract, execFile: okExecFile(), platform: "win32", env, fs, execPath: NODE },
    );
    expect(seen[0]!.command).toBe(NPM_EXE);
    expect(seen[0]!.args).toEqual(["auth", "login", "--claudeai", "--email", "me@example.com"]);
    expect(seen[0]!.options.shell).toBeUndefined();
    expect(seen[0]!.options.stdio).toBe("inherit");
  });

  it("starts `claude setup-token` of an older install as node <cli.js>", async () => {
    const { spawn, calls } = fakeSpawn(0, [`sk-ant-oat01-${"c".repeat(40)}\n`]);
    const oldFs = windowsFs({ [`${NPM_DIR}\\claude.cmd`]: NPM_CMD_SHIM_JS, [NPM_JS]: "// cli" });
    await createLongLivedTokenWithClaudeCli({
      spawn, stdout: new PassThrough(), execFile: okExecFile(), platform: "win32", env, fs: oldFs, execPath: NODE,
    });
    expect(calls[0]).toEqual({ command: NODE, args: [NPM_JS, "setup-token"] });
  });

  it("says that an installed claude does not start instead of calling it missing", async () => {
    // Without its postinstall script (pnpm and npm 12 skip it by default),
    // bin/claude.exe is a text file. Node throws for that, synchronously.
    const execFile = vi.fn(() => {
      throw Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN", syscall: "spawn" });
    }) as never;
    const failure = resolveClaudeCli({ execFile, platform: "win32", env, fs, execPath: NODE });
    await expect(failure).rejects.toMatchObject({
      classification: { stage: "credential_read", expected: true },
      cause: { code: "UNKNOWN" },
    });
    await expect(failure).rejects.toThrow(/installed, but it does not start/);
  });

  describe.runIf(process.platform === "win32")("with real files in a path with spaces", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cc-router claude shim-")); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it("runs the claude.exe behind a current shim", async () => {
      const exe = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      mkdirSync(join(exe, ".."), { recursive: true });
      copyFileSync(process.execPath, exe);
      writeFileSync(join(dir, "claude.cmd"), NPM_CMD_SHIM);
      await expect(resolveClaudeCli({ env: { Path: dir, PATHEXT } })).resolves.toEqual({ command: exe, args: [] });
    });

    it("runs the cli.js behind an older shim", async () => {
      const entry = join(dir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      mkdirSync(join(entry, ".."), { recursive: true });
      writeFileSync(entry, "console.log(\"2.1.112 (Claude Code)\");\n");
      writeFileSync(join(dir, "claude.cmd"), NPM_CMD_SHIM_JS);
      await expect(resolveClaudeCli({ env: { Path: dir, PATHEXT } }))
        .resolves.toEqual({ command: process.execPath, args: [entry] });
    });

    it("explains a claude.exe that is only the placeholder of a skipped postinstall", async () => {
      const exe = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      mkdirSync(join(exe, ".."), { recursive: true });
      writeFileSync(exe, "echo \"Error: claude native binary not installed.\" >&2\n");
      writeFileSync(join(dir, "claude.cmd"), NPM_CMD_SHIM);
      await expect(resolveClaudeCli({ env: { Path: dir, PATHEXT } }))
        .rejects.toThrow(/installed, but it does not start/);
    });
  });
});

function okExecFile() {
  return vi.fn((_c: string, _a: string[], cb: (e: Error | null, stdout: string) => void) =>
    cb(null, "2.1.276\n")) as never;
}
