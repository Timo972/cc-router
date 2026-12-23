import { spawn } from "child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from "fs";
import { join, posix, win32 } from "path";
import { createRequire } from "module";
import chalk from "chalk";
import { CONFIG_DIR } from "../config/paths.js";
import { removePid, managesPidFile } from "../daemon/pid.js";
import { stablePnpmEntry, type PnpmLinkFs } from "./install-path.js";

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
// Detect from process.argv[1] (the actual script), NOT from `npm config get prefix`:
// that is a wrong path under nvm/volta/fnm, and for a copy npm did not install
// globally (bun, a project, npx, a checkout) it leads to a second copy that the
// `cc-router` command never loads, while the update reports success.

/**
 * The npm prefix a global install of this package lives in, from the path of
 * its CLI script, or null when the script is not in npm's global layout.
 *
 * npm keeps global packages in `<prefix>/lib/node_modules` on macOS and Linux
 * but in `<prefix>\node_modules` on Windows (no lib folder), so the walk up
 * differs. Without a lib folder every local node_modules looks the same there,
 * so the command shim npm puts into a global prefix has to exist as well.
 */
export function installPrefixFromScript(
  scriptPath: string,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
): string | null {
  const path = platform === "win32" ? win32 : posix;
  const idx = scriptPath.indexOf(path.join("node_modules", PKG_NAME));
  if (idx === -1) return null;
  const modulesParent = path.resolve(scriptPath.slice(0, idx));
  if (platform === "win32") return exists(path.join(modulesParent, "cc-router.cmd")) ? modulesParent : null;
  return path.basename(modulesParent) === "lib" ? path.dirname(modulesParent) : null;
}

/** npm's JavaScript entry, which every Windows Node distribution ships next to node.exe. */
function windowsNpmCli(execPath: string): string {
  return win32.join(win32.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js");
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
  /** The npm prefix to install into (installPrefixFromScript). */
  prefix: string;
  /** The PATH environment variable. */
  pathEnv: string;
  exists: (path: string) => boolean;
  /** A file's text, or undefined when it cannot be read. Used for Windows shims. */
  readFile?: (path: string) => string | undefined;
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
 * Where pnpm keeps a global install, as the real path of the script:
 * - `.pnpm/<id>/node_modules/...` up to pnpm 10, and in pnpm 11 without the
 *   global virtual store
 * - `<store>/v11/links/@timo972/cc-router/<version>/<hash>/node_modules/...`
 *   since pnpm 11
 * - `global/v11/<install id>/node_modules/...` with hoisted node_modules
 */
const PNPM_LAYOUTS = [
  /[\\/]\.pnpm[\\/]/,
  /[\\/]links[\\/]@timo972[\\/]cc-router[\\/]/,
  /[\\/]global[\\/]v\d+[\\/][^\\/]+[\\/]node_modules[\\/]/,
];

/**
 * Updating a pnpm install with `npm --prefix` would install into a folder the
 * `cc-router` command never loads, so it has to be updated with pnpm.
 */
export function detectInstallManager(scriptPath: string): InstallManager {
  return PNPM_LAYOUTS.some(layout => layout.test(scriptPath)) ? "pnpm" : "npm";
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
    const npmCli = windowsNpmCli(env.execPath);
    return env.exists(npmCli) ? { manager, file: env.execPath, args: [npmCli, ...args] } : null;
  }

  // pnpm: a standalone pnpm.exe, or the JavaScript entry a pnpm.cmd shim
  // starts (pnpm installed with npm, by corepack, or by itself into
  // PNPM_HOME). The first one on PATH wins, as it would in a terminal.
  const dirs = env.pathEnv
    .split(";")
    .map(dir => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  for (const dir of dirs) {
    const exe = win32.join(dir, "pnpm.exe");
    if (env.exists(exe)) return { manager, file: exe, args };
    const shim = win32.join(dir, "pnpm.cmd");
    if (!env.exists(shim)) continue;
    const entry = shimEntry(shim, env);
    if (entry) return { manager, file: env.execPath, args: [entry, ...args] };
    const cjs = win32.join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs");
    if (env.exists(cjs)) return { manager, file: env.execPath, args: [cjs, ...args] };
  }
  return null;
}

/** The quoted JS entry in an npm/pnpm/corepack .cmd shim: `"%dp0%\..."` or `"%~dp0\..."`. */
const SHIM_ENTRY = /"(?:%dp0%|%~dp0)[\\/]([^"]+?\.[cm]?js)"/i;

function shimEntry(shim: string, env: UpdateEnvironment): string | undefined {
  const relative = SHIM_ENTRY.exec(env.readFile?.(shim) ?? "")?.[1];
  if (!relative) return undefined;
  const entry = win32.resolve(win32.dirname(shim), relative);
  return env.exists(entry) ? entry : undefined;
}

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
}

// ─── Perform update ──────────────────────────────────────────────────────────

/** The version this process installed, so its exit banner does not offer it again. */
let installedVersion: string | undefined;

export async function performUpdate(targetVersion: string): Promise<boolean> {
  // Defense in depth: never build an install command from an unvalidated
  // version, even if a caller bypassed checkForUpdate.
  if (!isValidVersion(targetVersion)) {
    console.error(chalk.red(`✗ Refusing to update: "${targetVersion}" is not a valid version`));
    return false;
  }

  const scriptPath = currentScriptPath();
  const manager = detectInstallManager(scriptPath);
  const failed = (reason: string): false => {
    console.error(chalk.red(`✗ ${reason}`));
    console.error(chalk.yellow(`  Update manually: ${manualUpdateCommand(targetVersion, manager)}`));
    return false;
  };
  if (!mayUpdateInPlace(manager, process.env)) {
    console.log(chalk.yellow(`v${targetVersion} is available, but a pnpm install is not updated in the background.`));
    console.log(chalk.yellow(`  Update from a terminal: ${manualUpdateCommand(targetVersion, manager)}`));
    console.log(chalk.yellow("  then: cc-router stop && cc-router start"));
    return false;
  }
  const prefix = manager === "npm" ? installPrefixFromScript(scriptPath, process.platform, existsSync) : "";
  if (prefix === null) {
    console.error(chalk.red("✗ This cc-router is not a global npm or pnpm install, so it cannot update itself."));
    console.error(chalk.gray(`  It runs from ${scriptPath}`));
    console.error(chalk.yellow("  Update it with the tool that installed it, or switch to a global install:"));
    console.error(chalk.yellow(`    ${manualUpdateCommand(targetVersion, manager)}`));
    return false;
  }
  const command = resolveUpdateCommand(targetVersion, {
    platform: process.platform,
    execPath: process.execPath,
    scriptPath,
    prefix,
    pathEnv: process.env["PATH"] ?? "",
    exists: existsSync,
    readFile: readTextFile,
  });

  console.log(chalk.cyan(`\nUpdating ${PKG_NAME} to v${targetVersion} with ${manager}...`));
  if (prefix) console.log(chalk.gray(`  prefix: ${prefix}`));

  if (!command) return failed(`Could not find ${manager} to run the update.`);

  return new Promise((resolve) => {
    const child = spawn(command.file, command.args, { stdio: "inherit" });

    child.on("error", (err) => {
      resolve(failed(`Update failed: ${err.message}`));
    });

    child.on("exit", (code) => {
      if (code === 0) {
        console.log(chalk.green(`✓ Updated to v${targetVersion}`));
        writeLastGood(targetVersion);
        installedVersion = targetVersion;
        resolve(true);
      } else {
        resolve(failed(`${manager} exited with code ${code}`));
      }
    });
  });
}

// ─── Restart ─────────────────────────────────────────────────────────────────

/**
 * The arguments that start this CLI again after an update. pnpm's shims start
 * a copy that belongs to the old version, which `pnpm add -g` keeps or deletes;
 * the link pnpm moved to the new version runs the update.
 */
export function restartArgv(argv: string[], fs: PnpmLinkFs = { exists: existsSync, readdir: readdirSync }): string[] {
  const [, script, ...rest] = argv;
  return script === undefined ? rest : [stablePnpmEntry(script, fs), ...rest];
}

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
  const child = spawn(process.execPath, restartArgv(process.argv), {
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
  if (!check.updateAvailable || check.latest === installedVersion) return;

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
