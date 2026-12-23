import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { OAuthTokens } from "../../proxy/types.js";
import { SetupDiagnosticError } from "../../telemetry/setup-diagnostics.js";
import {
  extractFromCredentialsFileDetailed,
  extractFromKeychainDetailed,
  type CredentialExtractionResult,
} from "../../utils/token-extractor.js";
import { isMacos } from "../../utils/platform.js";
import { CONFIG_DIR } from "../../config/paths.js";
import { withoutRouterEnv } from "./claude-direct.js";

/** `claude setup-token` credentials are long-lived and never refreshable. */
export const LONG_LIVED_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const CLAUDE = "claude";
const LOGIN_DIR_PREFIX = "claude-login-";
const STALE_LOGIN_DIR_MS = 60 * 60 * 1000;
const TOKEN_PATTERN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export interface ClaudeCliDeps {
  spawn?: typeof nodeSpawn;
  execFile?: typeof nodeExecFile;
  /** Reads the login in `configDir`, or Claude Code's own when omitted. */
  extract?: (configDir?: string) => Promise<CredentialExtractionResult>;
  /** Where sign-ins get their temporary config directory; defaults to ~/.cc-router. */
  loginRoot?: string;
  removeDir?: (dir: string) => void;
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

/** The quoted JS entry in an npm/pnpm shim: `%dp0%\` and `%~dp0\` (.cmd) or `$basedir/` (.ps1). */
const SHIM_ENTRY = /"(?:%dp0%|%~dp0|\$basedir)[\\/]([^"]+?\.[cm]?js)"/i;

function defaultExtract(configDir?: string): Promise<CredentialExtractionResult> {
  if (configDir) return Promise.resolve(extractFromCredentialsFileDetailed(configDir));
  return isMacos()
    ? extractFromKeychainDetailed()
    : Promise.resolve(extractFromCredentialsFileDetailed());
}

/** Windows env names are case-insensitive; an injected env is a plain object. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function shimEntry(shim: string, fs: ClaudeCliFs): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const relative = SHIM_ENTRY.exec(text)?.[1];
  if (!relative) return undefined;
  const entry = path.win32.resolve(path.win32.dirname(shim), relative);
  return fs.existsSync(entry) ? entry : undefined;
}

/**
 * Without a shell, Windows starts only real executables, so the claude.cmd
 * and claude.ps1 shims of an npm or pnpm install fail with ENOENT. Prefer a
 * claude.exe (the native installer) anywhere on PATH; otherwise run the JS
 * entry a shim points at with this Node, shims tried in PATH and PATHEXT
 * order (.ps1 last). Anything else falls back to the bare name, whose
 * failure reads as "not found". macOS and Linux run `claude` as is.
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
      const entry = shimEntry(shim, fs);
      if (entry) return { command: deps.execPath ?? process.execPath, args: [entry] };
    }
  }
  return { command: CLAUDE, args: [] };
}

/** Confirms the Claude Code CLI is runnable; the error message tells the operator the import fallback. */
export function resolveClaudeCli(deps: ClaudeCliDeps = {}): Promise<ClaudeCommand> {
  const execFile = deps.execFile ?? nodeExecFile;
  const claude = locateClaudeCli(deps);
  return new Promise((resolve, reject) => {
    execFile(claude.command, [...claude.args, "--version"], error => {
      if (!error) {
        resolve(claude);
        return;
      }
      reject(new SetupDiagnosticError(
        "Claude Code CLI not found on PATH. Install it or use `cc-router accounts add claude` to import an existing login.",
        { stage: "credential_read", reason: "not_found", expected: true },
        { cause: error },
      ));
    });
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
 * Run Claude Code in this terminal and report its exit code. Ctrl+C reaches
 * both processes: it is Claude Code's key, and cc-router has to stay alive to
 * clean up after it, hence the empty listener.
 */
export async function runClaudeInTerminal(
  claude: ClaudeCommand,
  args: string[],
  env: NodeJS.ProcessEnv,
  deps: ClaudeCliDeps = {},
): Promise<number> {
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    const child = (deps.spawn ?? nodeSpawn)(claude.command, [...claude.args, ...args], { stdio: "inherit", env });
    return await waitForExit(child) ?? 130;
  } finally {
    process.off("SIGINT", ignore);
  }
}

/** macOS keeps the sign-in inside Claude Code's own login, see `loginWithClaudeCli`. */
export function claudeLoginIsShared(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

/**
 * `claude auth login --claudeai [--email]` with the terminal handed over to
 * Claude Code.
 *
 * Refresh tokens rotate, so two programs holding the same one sign each other
 * out. The sign-in therefore runs in a config directory of its own, and Claude
 * Code's login stays out of it. macOS is the exception: there the credentials
 * sit in a Keychain entry whose name depends on that directory, so the sign-in
 * still replaces Claude Code's login and is read back from it.
 */
export async function loginWithClaudeCli(
  options: { email?: string },
  deps: ClaudeCliDeps = {},
): Promise<OAuthTokens> {
  const claude = await resolveClaudeCli(deps);
  const args = ["auth", "login", "--claudeai", ...(options.email ? ["--email", options.email] : [])];
  const env = withoutRouterEnv(deps.env ?? process.env);
  return claudeLoginIsShared(deps.platform)
    ? loginInPlace(claude, args, env, deps)
    : loginInOwnDirectory(claude, args, env, deps);
}

/**
 * The snapshot comparison is what stops a login that exited 0 without writing
 * from re-importing the previous account.
 */
async function loginInPlace(
  claude: ClaudeCommand,
  args: string[],
  env: NodeJS.ProcessEnv,
  deps: ClaudeCliDeps,
): Promise<OAuthTokens> {
  const extract = deps.extract ?? defaultExtract;
  const before = await extract();
  await runLogin(claude, args, env, deps);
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

async function loginInOwnDirectory(
  claude: ClaudeCommand,
  args: string[],
  env: NodeJS.ProcessEnv,
  deps: ClaudeCliDeps,
): Promise<OAuthTokens> {
  const removeDir = deps.removeDir ?? defaultRemoveDir;
  const root = deps.loginRoot ?? CONFIG_DIR;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  removeStaleLoginDirs(root, removeDir);
  // mkdtemp creates the directory 0700: it holds a refresh token for a moment.
  const dir = mkdtempSync(path.join(root, LOGIN_DIR_PREFIX));
  try {
    await runLogin(claude, args, { ...env, CLAUDE_CONFIG_DIR: dir }, deps);
    const stored = await (deps.extract ?? defaultExtract)(dir);
    if (!stored.ok) throw stored.error;
    return stored.tokens;
  } finally {
    removeLoginDir(dir, removeDir);
  }
}

async function runLogin(
  claude: ClaudeCommand,
  args: string[],
  env: NodeJS.ProcessEnv,
  deps: ClaudeCliDeps,
): Promise<void> {
  if (await runClaudeInTerminal(claude, args, env, deps) === 0) return;
  throw new SetupDiagnosticError("claude auth login was cancelled or failed", {
    stage: "credential_read",
    reason: "user_cancelled",
    expected: true,
  });
}

/** Windows may still hold a file for a moment after claude exits, hence the retries. */
function defaultRemoveDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Never throws: a directory that will not go away must not cost the operator
 * the account they just signed in. The tokens in it go first in that case, and
 * the next sign-in removes the rest.
 */
function removeLoginDir(dir: string, removeDir: (dir: string) => void): void {
  try {
    removeDir(dir);
  } catch {
    try { rmSync(path.join(dir, ".credentials.json"), { force: true }); } catch { /* the next sign-in retries */ }
  }
}

/** What a killed sign-in left behind. Recent ones may belong to another terminal. */
function removeStaleLoginDirs(root: string, removeDir: (dir: string) => void): void {
  for (const name of readdirSync(root)) {
    if (!name.startsWith(LOGIN_DIR_PREFIX)) continue;
    const dir = path.join(root, name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > STALE_LOGIN_DIR_MS) removeLoginDir(dir, removeDir);
    } catch { /* already gone */ }
  }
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
