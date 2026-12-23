import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OAuthTokens } from "../../proxy/types.js";
import { SetupDiagnosticError } from "../../telemetry/setup-diagnostics.js";
import {
  extractFromCredentialsFileDetailed,
  extractFromKeychainDetailed,
  type CredentialExtractionResult,
} from "../../utils/token-extractor.js";
import { isMacos } from "../../utils/platform.js";

/** `claude setup-token` credentials are long-lived and never refreshable. */
export const LONG_LIVED_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const CLAUDE = "claude";
const TOKEN_PATTERN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export interface ClaudeCliDeps {
  spawn?: typeof nodeSpawn;
  execFile?: typeof nodeExecFile;
  extract?: () => Promise<CredentialExtractionResult>;
  stdout?: NodeJS.WritableStream;
  now?: () => number;
  /** Where to look for `claude`; default to this process. */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fs?: ClaudeCliFs;
  execPath?: string;
}

interface ClaudeCliFs {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
}

/** The program to start, and the arguments that go before claude's own. */
export interface ClaudeCommand {
  command: string;
  args: string[];
}

/**
 * The quoted programs in an npm/pnpm shim, after `%dp0%\` or `%~dp0\` (.cmd)
 * or `$basedir/` (.ps1). pnpm writes an absolute path for another drive.
 */
const SHIM_TARGETS = /"(?:(?:%dp0%|%~dp0|\$basedir)[\\/]|(?=[a-z]:[\\/]))([^"]+?\.(?:exe|[cm]?js))"/gi;

function defaultExtract(): Promise<CredentialExtractionResult> {
  return isMacos()
    ? extractFromKeychainDetailed()
    : Promise.resolve(extractFromCredentialsFileDetailed());
}

/** Windows env names are case-insensitive; an injected env is a plain object. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** The file a shim starts: claude.exe since 2.1.113, cli.js before that. */
function shimTarget(shim: string, fs: ClaudeCliFs): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const target = [...text.matchAll(SHIM_TARGETS)]
    .map(match => path.win32.resolve(path.win32.dirname(shim), match[1]!))
    // A shim for a JS file names the node.exe next to it first.
    .find(file => path.win32.basename(file).toLowerCase() !== "node.exe");
  return target && fs.existsSync(target) ? target : undefined;
}

/**
 * Without a shell, Windows starts only real executables, so the claude.cmd
 * and claude.ps1 shims of an npm or pnpm install fail with ENOENT. Prefer a
 * claude.exe (the native installer) anywhere on PATH; otherwise start what a
 * shim points at, an .exe directly and a JS file with this Node, shims tried
 * in PATH and PATHEXT order (.ps1 last). Anything else falls back to the bare
 * name, whose failure reads as "not found". macOS and Linux run `claude` as is.
 */
export function locateClaudeCli(deps: ClaudeCliDeps = {}): ClaudeCommand {
  if ((deps.platform ?? process.platform) !== "win32") return { command: CLAUDE, args: [] };
  const env = deps.env ?? process.env;
  const fs = deps.fs ?? { existsSync, readFileSync };
  const dirs = (envValue(env, "PATH") ?? "")
    .split(path.win32.delimiter)
    .map(dir => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  for (const dir of dirs) {
    const exe = path.win32.join(dir, `${CLAUDE}.exe`);
    if (fs.existsSync(exe)) return { command: exe, args: [] };
  }
  const pathExt = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";");
  const shimExts = [...pathExt.filter(ext => ext === ".cmd" || ext === ".bat"), ".ps1"];
  for (const dir of dirs) {
    for (const ext of shimExts) {
      const shim = path.win32.join(dir, `${CLAUDE}${ext}`);
      if (!fs.existsSync(shim)) continue;
      const target = shimTarget(shim, fs);
      if (!target) continue;
      return target.toLowerCase().endsWith(".exe")
        ? { command: target, args: [] }
        : { command: deps.execPath ?? process.execPath, args: [target] };
    }
  }
  return { command: CLAUDE, args: [] };
}

/** Confirms the Claude Code CLI is runnable; the error message tells the operator the import fallback. */
export function resolveClaudeCli(deps: ClaudeCliDeps = {}): Promise<ClaudeCommand> {
  const execFile = deps.execFile ?? nodeExecFile;
  const claude = locateClaudeCli(deps);
  return new Promise((resolve, reject) => {
    const fail = (cause: unknown) => reject(new SetupDiagnosticError(
      claude.command === CLAUDE
        ? "Claude Code CLI not found on PATH. Install it or use `cc-router accounts add claude` to import an existing login."
        : "Claude Code is installed, but it does not start. npm or pnpm may have skipped its install script: reinstall it with install scripts allowed, or use `cc-router accounts add claude` to import an existing login.",
      { stage: "credential_read", reason: "not_found", expected: true },
      { cause },
    ));
    try {
      execFile(claude.command, [...claude.args, "--version"], error => {
        if (error) fail(error);
        else resolve(claude);
      });
    } catch (error) {
      // Node throws, instead of calling back, for an .exe that is no program.
      // bin/claude.exe is a text file until its postinstall script has run.
      fail(error);
    }
  });
}

/** Last token in the (ANSI-stripped) output: Ink repaints the success frame several times. */
export function extractLongLivedToken(output: string): string | null {
  const matches = output.replace(ANSI, "").match(TOKEN_PATTERN);
  return matches ? matches[matches.length - 1]! : null;
}

function waitForExit(child: ReturnType<typeof nodeSpawn>): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code));
  });
}

/**
 * `claude auth login --claudeai [--email]` with the terminal handed over to
 * Claude Code. The snapshot comparison is what stops a login that exited 0
 * without writing from re-importing the previous account.
 */
export async function loginWithClaudeCli(
  options: { email?: string },
  deps: ClaudeCliDeps = {},
): Promise<OAuthTokens> {
  const claude = await resolveClaudeCli(deps);
  const extract = deps.extract ?? defaultExtract;
  const before = await extract();
  const args = ["auth", "login", "--claudeai", ...(options.email ? ["--email", options.email] : [])];
  const child = (deps.spawn ?? nodeSpawn)(claude.command, [...claude.args, ...args], { stdio: "inherit" });
  const code = await waitForExit(child);
  if (code !== 0) {
    throw new SetupDiagnosticError("claude auth login was cancelled or failed", {
      stage: "credential_read",
      reason: "user_cancelled",
      expected: true,
    });
  }
  const after = await extract();
  if (!after.ok) throw after.error;
  if (before.ok && before.tokens.accessToken === after.tokens.accessToken) {
    throw new SetupDiagnosticError("claude auth login finished but no new credentials were stored.", {
      stage: "credential_read",
      reason: "not_found",
      expected: true,
    });
  }
  return after.tokens;
}

/**
 * `claude setup-token` with stdout mirrored to the terminal and scanned for
 * the token line. Ink keys raw mode on stdin, which stays inherited, and its
 * cursor escapes pass through untouched, so the UI renders as usual. `null`
 * means the command ended without a recognisable token; the caller falls back
 * to a paste prompt. The captured token is never logged.
 */
export async function createLongLivedTokenWithClaudeCli(
  deps: ClaudeCliDeps = {},
): Promise<{ accessToken: string } | null> {
  const claude = await resolveClaudeCli(deps);
  const mirror = deps.stdout ?? process.stdout;
  const child = (deps.spawn ?? nodeSpawn)(claude.command, [...claude.args, "setup-token"], {
    stdio: ["inherit", "pipe", "inherit"],
  });
  let output = "";
  const stdout = child.stdout;
  stdout?.on("data", (chunk: Buffer | string) => {
    output += chunk.toString();
    mirror.write(chunk);
  });
  const drained = stdout
    ? new Promise<void>(resolve => {
        stdout.once("end", resolve);
        stdout.once("close", resolve);
        stdout.once("error", () => resolve());
      })
    : Promise.resolve();
  const code = await waitForExit(child);
  // A child can exit before the pipe has been fully read; the token often sits
  // in that last unread chunk.
  await drained;
  if (code !== 0) return null;
  const accessToken = extractLongLivedToken(output);
  return accessToken ? { accessToken } : null;
}
