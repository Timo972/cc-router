import { spawn, execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from "fs";
import { join, resolve, win32 } from "path";
import { createRequire } from "module";
import chalk from "chalk";
import { CONFIG_DIR } from "../config/paths.js";
import { removePid, managesPidFile } from "../daemon/pid.js";

// Single source of truth for the published package name: CLI hints that tell a
// user what to install must never drift from what self-update actually pulls.
export const PKG_NAME = "@timo972/cc-router";
const REGISTRY_URL = `https://registry.npmjs.org/${PKG_NAME}/latest`;
const CHECK_CACHE_PATH = join(CONFIG_DIR, "update-check.json");
const LAST_GOOD_PATH = join(CONFIG_DIR, "last-good-version.json");
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

// ─── Version helpers ─────────────────────────────────────────────────────────

// Strict semver. The registry response is untrusted input: it is interpolated
// into the `npm install @timo972/cc-router@<version>` argument, so any value that is
// not a clean semver string must be rejected before it reaches a child process.
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isValidVersion(value: unknown): value is string {
  return typeof value === "string" && SEMVER_RE.test(value);
}

export function getCurrentVersion(): string {
  const require = createRequire(import.meta.url);
  const pkg = require("../../package.json") as { version: string };
  return pkg.version;
}

/** Simple semver diff: returns "major" | "minor" | "patch" | null */
function semverDiff(current: string, latest: string): "major" | "minor" | "patch" | null {
  const c = current.split(".").map(Number);
  const l = latest.split(".").map(Number);
  if (l[0] > c[0]) return "major";
  if (l[1] > c[1]) return "minor";
  if (l[2] > c[2]) return "patch";
  return null;
}

// ─── Check for update ────────────────────────────────────────────────────────

interface UpdateCheckResult {
  current: string;
  latest: string;
  diff: "major" | "minor" | "patch" | null;
  updateAvailable: boolean;
}

interface CachedCheck {
  latest: string;
  checkedAt: number;
}

function readCache(): CachedCheck | null {
  try {
    if (!existsSync(CHECK_CACHE_PATH)) return null;
    return JSON.parse(readFileSync(CHECK_CACHE_PATH, "utf-8")) as CachedCheck;
  } catch {
    return null;
  }
}

function writeCache(latest: string): void {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CHECK_CACHE_PATH, JSON.stringify({ latest, checkedAt: Date.now() }), "utf-8");
  } catch { /* non-critical */ }
}

/** Check npm registry for a newer version. Uses a 6h disk cache. */
export async function checkForUpdate(force = false): Promise<UpdateCheckResult> {
  const current = getCurrentVersion();

  // Use cache if fresh enough
  if (!force) {
    const cached = readCache();
    if (cached && Date.now() - cached.checkedAt < CHECK_INTERVAL_MS) {
      const diff = semverDiff(current, cached.latest);
      return { current, latest: cached.latest, diff, updateAvailable: diff !== null };
    }
  }

  // Fetch from registry
  try {
    const res = await fetch(REGISTRY_URL, {
      signal: AbortSignal.timeout(5_000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return { current, latest: current, diff: null, updateAvailable: false };
    const data = (await res.json()) as { version: string };
    // Reject anything that is not a clean semver string: a malicious or
    // compromised registry response must never flow into the install command.
    if (!isValidVersion(data.version)) {
      return { current, latest: current, diff: null, updateAvailable: false };
    }
    writeCache(data.version);
    const diff = semverDiff(current, data.version);
    return { current, latest: data.version, diff, updateAvailable: diff !== null };
  } catch {
    return { current, latest: current, diff: null, updateAvailable: false };
  }
}

// ─── Install prefix detection ────────────────────────────────────────────────
// Detect from process.argv[1] (the actual script), NOT from `npm config get prefix`
// which can return a wrong path under nvm/volta/fnm.

function detectInstallPrefix(): string {
  try {
    const scriptPath = realpathSync(process.argv[1]);
    // scriptPath is like: /prefix/lib/node_modules/@timo972/cc-router/dist/cli/index.js
    // We need to walk up to the prefix root. join() normalizes the scope
    // separator, so the marker matches on Windows backslash paths too.
    const marker = join("node_modules", PKG_NAME);
    const idx = scriptPath.indexOf(marker);
    if (idx !== -1) {
      // Walk up from .../lib/node_modules/@timo972/cc-router → .../
      const libDir = scriptPath.slice(0, idx); // .../lib/
      return resolve(libDir, "..");
    }
  } catch { /* fallback */ }

  // Fallback: ask npm (less reliable but better than nothing)
  try {
    return execFileSync("npm", ["config", "get", "prefix"], { encoding: "utf-8" }).trim();
  } catch {
    return "/usr/local";
  }
}

// ─── Install command ─────────────────────────────────────────────────────────

export type InstallManager = "npm" | "pnpm";

/** Everything resolveUpdateCommand looks at, passed in so it stays testable. */
export interface UpdateEnvironment {
  platform: NodeJS.Platform;
  /** The Node binary running this CLI (process.execPath). */
  execPath: string;
  /** The real path of the CLI script (process.argv[1] with links resolved). */
  scriptPath: string;
  /** The npm prefix to install into (detectInstallPrefix). */
  prefix: string;
  /** The PATH environment variable. */
  pathEnv: string;
  exists: (path: string) => boolean;
}

/** A program and its arguments, run without a shell. */
export interface UpdateCommand {
  manager: InstallManager;
  file: string;
  args: string[];
}

function currentScriptPath(): string {
  try {
    return realpathSync(process.argv[1]);
  } catch {
    return process.argv[1] ?? "";
  }
}

/**
 * pnpm keeps a global install in its store, under a `.pnpm` folder. Updating
 * that with `npm --prefix` would install into a folder the `cc-router` command
 * never loads, so a pnpm install has to be updated with pnpm.
 */
export function detectInstallManager(scriptPath: string): InstallManager {
  return scriptPath.split(/[\\/]/).includes(".pnpm") ? "pnpm" : "npm";
}

/**
 * Whether this process may install an update for itself. The background
 * daemon and the launchd/systemd service run the versioned pnpm store path
 * (`.pnpm/@timo972+cc-router@<version>/...`), which `pnpm add -g` replaces, so
 * their restart after the update could start a folder that no longer exists.
 * A pnpm install is updated from the terminal instead: the next
 * `cc-router start` points the daemon or service at the new version.
 */
export function mayUpdateInPlace(manager: InstallManager, env: NodeJS.ProcessEnv): boolean {
  return manager !== "pnpm" || !managesPidFile(env);
}

/** The command a user can run themselves to update this install. */
export function manualUpdateCommand(
  version: string,
  manager: InstallManager = detectInstallManager(currentScriptPath()),
): string {
  const spec = `${PKG_NAME}@${version}`;
  return manager === "pnpm" ? `pnpm add -g ${spec}` : `npm i -g ${spec}`;
}

/**
 * How to install `targetVersion` for this install, or null when there is no
 * way to run the package manager without a shell.
 *
 * Never through a shell: that would re-parse the arguments and turn them into
 * a command-injection sink. On Windows npm and pnpm are usually .cmd shims,
 * and Node refuses to spawn those without a shell (spawn EINVAL, since the fix
 * for CVE-2024-27980). So there we run the package manager's JavaScript entry
 * with this Node, or a real pnpm.exe.
 */
export function resolveUpdateCommand(
  targetVersion: string,
  env: UpdateEnvironment,
): UpdateCommand | null {
  const spec = `${PKG_NAME}@${targetVersion}`;
  const manager = detectInstallManager(env.scriptPath);
  const args =
    manager === "pnpm" ? ["add", "-g", spec] : ["install", "-g", spec, `--prefix=${env.prefix}`];

  if (env.platform !== "win32") return { manager, file: manager, args };

  if (manager === "npm") {
    // Every Windows Node distribution ships npm next to node.exe.
    const npmCli = win32.join(win32.dirname(env.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return env.exists(npmCli) ? { manager, file: env.execPath, args: [npmCli, ...args] } : null;
  }

  // pnpm: a standalone pnpm.exe, or pnpm installed with npm (pnpm.cmd next to
  // node_modules/pnpm). The first one on PATH wins, as it would in a terminal.
  for (const dir of env.pathEnv.split(";").filter(Boolean)) {
    const exe = win32.join(dir, "pnpm.exe");
    if (env.exists(exe)) return { manager, file: exe, args };
    const cjs = win32.join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs");
    if (env.exists(win32.join(dir, "pnpm.cmd")) && env.exists(cjs)) {
      return { manager, file: env.execPath, args: [cjs, ...args] };
    }
  }
  return null;
}

// ─── Perform update ──────────────────────────────────────────────────────────

export async function performUpdate(targetVersion: string): Promise<boolean> {
  // Defense in depth: never build an install command from an unvalidated
  // version, even if a caller bypassed checkForUpdate.
  if (!isValidVersion(targetVersion)) {
    console.error(chalk.red(`✗ Refusing to update: "${targetVersion}" is not a valid version`));
    return false;
  }

  const scriptPath = currentScriptPath();
  const manager = detectInstallManager(scriptPath);
  if (!mayUpdateInPlace(manager, process.env)) {
    console.log(chalk.yellow(`v${targetVersion} is available, but a pnpm install is not updated in the background.`));
    console.log(chalk.yellow(`  Update from a terminal: ${manualUpdateCommand(targetVersion, manager)}`));
    console.log(chalk.yellow("  then: cc-router stop && cc-router start"));
    return false;
  }
  const prefix = manager === "npm" ? detectInstallPrefix() : "";
  const command = resolveUpdateCommand(targetVersion, {
    platform: process.platform,
    execPath: process.execPath,
    scriptPath,
    prefix,
    pathEnv: process.env["PATH"] ?? "",
    exists: existsSync,
  });

  console.log(chalk.cyan(`\nUpdating ${PKG_NAME} to v${targetVersion} with ${manager}...`));
  if (prefix) console.log(chalk.gray(`  prefix: ${prefix}`));

  if (!command) {
    console.error(chalk.red(`✗ Could not find ${manager} to run the update.`));
    return false;
  }

  return new Promise((resolve) => {
    const child = spawn(command.file, command.args, { stdio: "inherit" });

    child.on("error", (err) => {
      console.error(chalk.red(`✗ Update failed: ${err.message}`));
      resolve(false);
    });

    child.on("exit", (code) => {
      if (code === 0) {
        console.log(chalk.green(`✓ Updated to v${targetVersion}`));
        writeLastGood(targetVersion);
        resolve(true);
      } else {
        console.error(chalk.red(`✗ ${manager} exited with code ${code}`));
        resolve(false);
      }
    });
  });
}

// ─── Restart ─────────────────────────────────────────────────────────────────

/** Detect if running under an OS-level service manager or PM2. */
function isRunningAsService(): boolean {
  // Custom env var set by our own service definitions (launchd/systemd)
  if (process.env["CC_ROUTER_SERVICE"] === "1") return true;
  // PM2 (legacy: users who haven't migrated yet)
  if (process.env["PM2_HOME"] || process.env["pm_id"]) return true;
  return false;
}

/**
 * Restart the process.
 * - Under a service manager (launchd/systemd/PM2) → exit and let the manager restart us.
 * - Standalone daemon → spawn a replacement, then exit.
 * - Foreground → spawn a replacement, then exit.
 */
export function restartSelf(): void {
  if (isRunningAsService()) {
    console.log(chalk.gray("Restarting via service manager..."));
    // Clean up PID file before exit
    removePid();
    // Exit with non-zero so KeepAlive/Restart=on-failure triggers a restart.
    // Note: exit(1) is intentional: launchd's SuccessfulExit=false and
    // systemd's Restart=on-failure both require a non-zero exit to restart.
    // A cleaner approach (custom exit code or env-based signal) would avoid
    // polluting logs with "FAILURE" entries, but requires service file changes.
    process.exit(1);
    return;
  }

  console.log(chalk.gray("Restarting..."));
  const child = spawn(process.execPath, process.argv.slice(1), {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, CC_ROUTER_UPDATED: "1" },
  });
  child.unref();
  process.exit(0);
}

// ─── Last good version (rollback safety) ─────────────────────────────────────

function writeLastGood(version: string): void {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(LAST_GOOD_PATH, JSON.stringify({ version, ts: Date.now() }), "utf-8");
  } catch { /* non-critical */ }
}

export function getLastGoodVersion(): string | null {
  try {
    if (!existsSync(LAST_GOOD_PATH)) return null;
    const data = JSON.parse(readFileSync(LAST_GOOD_PATH, "utf-8")) as { version: string };
    return data.version;
  } catch {
    return null;
  }
}

// ─── High-level: check + update + restart ────────────────────────────────────

/** Background auto-update check. Only patches/minor. Returns true if update was started. */
export async function autoUpdateIfAvailable(): Promise<boolean> {
  const check = await checkForUpdate();
  if (!check.updateAvailable || check.diff === "major") return false;

  console.log(chalk.cyan(`\nNew version available: v${check.current} → v${check.latest}`));
  const ok = await performUpdate(check.latest);
  if (ok) {
    restartSelf();
    return true;
  }
  return false;
}

// ─── Notification banner (for interactive CLI) ──────────────────────────────

export function printUpdateBanner(check: UpdateCheckResult): void {
  if (!check.updateAvailable) return;

  const border = "─".repeat(50);
  console.log();
  console.log(chalk.yellow(border));
  console.log(
    chalk.yellow("  Update available: ") +
    chalk.gray(`v${check.current}`) +
    chalk.yellow(" → ") +
    chalk.green.bold(`v${check.latest}`),
  );
  console.log(
    chalk.yellow("  Run: ") +
    chalk.cyan("cc-router update") +
    chalk.yellow("  or  ") +
    chalk.cyan(manualUpdateCommand(check.latest)),
  );
  console.log(chalk.yellow(border));
  console.log();
}
