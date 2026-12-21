import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "fs";
import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import os from "os";
import chalk from "chalk";
import { LOG_PATH } from "../config/paths.js";
import { detectPlatform, type Platform } from "../utils/platform.js";
import { resolveCliEntry } from "./cli-entry.js";
import { launchDaemon, type LaunchOptions } from "./launcher.js";
import { rotateLogIfLarge } from "./log-rotation.js";
import { systemdQuote, xmlEscape } from "../utils/service-quoting.js";
import { windowsSystemTool } from "../utils/windows-tools.js";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CLI_ENTRY = join(__dirname, "..", "cli", "index.js");

// ─── Platform paths ──────────────────────────────────────────────────────────

const LAUNCHD_LABEL = "com.cc-router.proxy";
/**
 * Minimum seconds between launchd respawns (launchd's default, made explicit).
 * A crash loop restarts at most this often; a port or accounts-file conflict
 * exits 0 instead (see startupConflictExitCode), which `SuccessfulExit=false`
 * does not restart at all. Raising it would also delay a quick stop and start,
 * which SERVICE_HEALTH_TIMEOUT_MS in cmd-start.ts is sized for.
 */
const LAUNCHD_THROTTLE_SECONDS = 10;
const LAUNCHD_PLIST = join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const SYSTEMD_DIR = join(os.homedir(), ".config", "systemd", "user");
const SYSTEMD_SERVICE = join(SYSTEMD_DIR, "cc-router.service");
const WINDOWS_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WINDOWS_REG_NAME = "CC-Router";
/** Where Task Manager's "Startup apps" page keeps its on/off switches. */
const WINDOWS_STARTUP_APPROVED_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";

// ─── Public API ──────────────────────────────────────────────────────────────

/** Everything `installService` touches, so each platform branch is testable. */
export interface ServiceDeps {
  platform: Platform;
  unitEnv: () => UnitEnv;
  exists: (path: string) => boolean;
  mkdir: (path: string) => void;
  writeFile: (path: string, content: string) => void;
  rotateLog: (path: string) => boolean;
  /** Runs `file args` without a shell; rejects on a non-zero exit. */
  run: (file: string, args: string[]) => Promise<void>;
  launchDaemon: (opts: LaunchOptions) => Promise<boolean>;
  /** Windows: is the Run key entry switched off in Task Manager? */
  isStartupDisabled: () => Promise<boolean>;
  uid: string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

const defaultServiceDeps = (): ServiceDeps => ({
  platform: detectPlatform(),
  unitEnv: currentUnitEnv,
  exists: existsSync,
  mkdir: path => { mkdirSync(path, { recursive: true }); },
  writeFile: (path, content) => writeFileSync(path, content, "utf-8"),
  rotateLog: path => rotateLogIfLarge(path),
  run: async (file, args) => { await execFileAsync(file, args); },
  launchDaemon: opts => launchDaemon(opts),
  isStartupDisabled: isWindowsStartupDisabled,
  uid: String(process.getuid?.() ?? 501),
  sleep: sleepMs,
  now: Date.now,
  log: line => console.log(line),
});

/**
 * Install auto-start and start the proxy on `port`. The port is written into
 * the service definition so the service listens where `start` waits for it.
 */
export async function installService(
  serverMode: boolean,
  port: number,
  deps: ServiceDeps = defaultServiceDeps(),
): Promise<void> {
  switch (deps.platform) {
    case "macos":  return installMacOS(serverMode, port, deps);
    case "linux":  return installLinux(serverMode, port, deps);
    case "windows": return installWindows(serverMode, port, deps);
  }
}

export async function uninstallService(): Promise<void> {
  const platform = detectPlatform();
  switch (platform) {
    case "macos":  return uninstallMacOS();
    case "linux":  return uninstallLinux();
    case "windows": return uninstallWindows();
  }
}

export function isServiceInstalled(): boolean {
  const platform = detectPlatform();
  switch (platform) {
    case "macos":  return existsSync(LAUNCHD_PLIST);
    case "linux":  return existsSync(SYSTEMD_SERVICE);
    case "windows": return isWindowsServiceInstalled();
  }
}

// ─── Unit inputs ─────────────────────────────────────────────────────────────

/** Machine-specific values a service definition embeds. */
export interface UnitEnv {
  execPath: string;
  cliEntry: string;
  logPath: string;
  home: string;
  path: string;
}

function currentUnitEnv(): UnitEnv {
  return {
    execPath: process.execPath,
    cliEntry: resolveCliEntry(CLI_ENTRY),
    logPath: LOG_PATH,
    home: os.homedir(),
    path: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
  };
}

export { systemdQuote, xmlEscape } from "../utils/service-quoting.js";

// ─── macOS LaunchAgent ───────────────────────────────────────────────────────

export function buildPlist(serverMode: boolean, input: UnitEnv = currentUnitEnv(), port?: number): string {
  const unit: UnitEnv = {
    execPath: xmlEscape(input.execPath),
    cliEntry: xmlEscape(input.cliEntry),
    logPath: xmlEscape(input.logPath),
    home: xmlEscape(input.home),
    path: xmlEscape(input.path),
  };
  const envVars = serverMode
    ? `    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>${unit.path}</string>
      <key>HOST</key>
      <string>0.0.0.0</string>
      <key>CC_ROUTER_SERVICE</key>
      <string>1</string>
    </dict>`
    : `    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>${unit.path}</string>
      <key>CC_ROUTER_SERVICE</key>
      <string>1</string>
    </dict>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${unit.execPath}</string>
        <string>${unit.cliEntry}</string>
        <string>start</string>
        <string>--foreground</string>
${port !== undefined ? `        <string>--port</string>\n        <string>${port}</string>\n` : ""}    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>${LAUNCHD_THROTTLE_SECONDS}</integer>
    <key>StandardOutPath</key>
    <string>${unit.logPath}</string>
    <key>StandardErrorPath</key>
    <string>${unit.logPath}</string>
    <key>WorkingDirectory</key>
    <string>${unit.home}</string>
${envVars}
</dict>
</plist>
`;
}

/** Runs `launchctl <args>`; resolves on success, throws on a non-zero exit. */
export type LaunchctlRunner = (args: string[]) => Promise<void>;

export interface BootstrapAfterTeardownOptions {
  uid: string;
  label: string;
  plistPath: string;
  run: LaunchctlRunner;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Total budget for teardown + bootstrap. Default 10s. */
  timeoutMs?: number;
}

const TEARDOWN_POLL_MS = 200;
const TEARDOWN_TIMEOUT_MS = 10_000;

/**
 * Load a LaunchAgent that may have just been booted out.
 *
 * `launchctl bootout` returns as soon as launchd accepts the request, not once
 * the job is gone. Bootstrapping the same label during that window fails with
 * "Bootstrap failed: 5: Input/output error" — and the legacy `load` fallback
 * fails the same way, so retrying through it does not help. That is what made
 * `cc-router start` need a second invocation after a restart: the first one
 * raced launchd's teardown, warned, and left nothing running.
 *
 * So: poll until launchd no longer knows the label, then bootstrap, retrying
 * until a shared deadline because launchd can still reject briefly after the
 * job disappears from `print`.
 */
export async function bootstrapAfterTeardown(
  opts: BootstrapAfterTeardownOptions,
): Promise<boolean> {
  const { uid, label, plistPath, run, sleep, now } = opts;
  const deadline = now() + (opts.timeoutMs ?? TEARDOWN_TIMEOUT_MS);

  // Phase 1 — wait for launchd to forget the old job.
  for (;;) {
    let stillLoaded: boolean;
    try {
      await run(["print", `gui/${uid}/${label}`]);
      stillLoaded = true;
    } catch {
      stillLoaded = false; // `print` fails once the label is gone
    }
    if (!stillLoaded) break;
    if (now() >= deadline) return false;
    await sleep(TEARDOWN_POLL_MS);
  }

  // Phase 2 — bootstrap, retrying while launchd finishes releasing the label.
  for (;;) {
    try {
      await run(["bootstrap", `gui/${uid}`, plistPath]);
      return true;
    } catch {
      if (now() >= deadline) return false;
      await sleep(TEARDOWN_POLL_MS);
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function installMacOS(serverMode: boolean, port: number, deps: ServiceDeps): Promise<void> {
  // Ensure LaunchAgents dir exists
  const launchAgentsDir = dirname(LAUNCHD_PLIST);
  if (!deps.exists(launchAgentsDir)) deps.mkdir(launchAgentsDir);

  // Unload existing if present (ignore errors)
  if (deps.exists(LAUNCHD_PLIST)) {
    await launchctlUnload(deps);
  }

  // launchd appends to the log itself (StandardOutPath), so keep it bounded
  // here, before the job opens it.
  const unit = deps.unitEnv();
  deps.rotateLog(unit.logPath);
  deps.writeFile(LAUNCHD_PLIST, buildPlist(serverMode, unit, port));

  const loaded = await bootstrapAfterTeardown({
    uid: deps.uid,
    label: LAUNCHD_LABEL,
    plistPath: LAUNCHD_PLIST,
    run: args => deps.run("launchctl", args),
    sleep: deps.sleep,
    now: deps.now,
  });

  if (!loaded) {
    // Last resort for hosts where `bootstrap` is unavailable rather than busy.
    try {
      await deps.run("launchctl", ["load", LAUNCHD_PLIST]);
    } catch (err) {
      deps.log(chalk.yellow(`⚠ Could not auto-load the LaunchAgent: ${(err as Error).message}`));
      deps.log(chalk.gray(`  Load manually: launchctl load ${LAUNCHD_PLIST}`));
      return;
    }
  }
  deps.log(chalk.green("✓ Auto-start on boot configured (macOS LaunchAgent)"));
}

async function uninstallMacOS(): Promise<void> {
  if (!existsSync(LAUNCHD_PLIST)) return;
  await launchctlUnload(defaultServiceDeps());
  try { unlinkSync(LAUNCHD_PLIST); } catch { /* ok */ }
  if (isServiceInstalled()) {
    console.log(chalk.yellow("  ⚠ Service may still be installed — check manually"));
  } else {
    console.log(chalk.green("  ✓ Auto-start removed"));
  }
}

async function launchctlUnload(deps: Pick<ServiceDeps, "run" | "uid">): Promise<void> {
  try {
    await deps.run("launchctl", ["bootout", `gui/${deps.uid}/${LAUNCHD_LABEL}`]);
  } catch {
    try {
      await deps.run("launchctl", ["unload", LAUNCHD_PLIST]);
    } catch { /* already unloaded */ }
  }
}

// ─── Linux systemd user service ──────────────────────────────────────────────

export function buildSystemdUnit(serverMode: boolean, unit: UnitEnv = currentUnitEnv(), port?: number): string {
  const env = [`PATH=${unit.path}`, ...(serverMode ? ["HOST=0.0.0.0"] : []), "CC_ROUTER_SERVICE=1"];
  const envLine = env.map(assignment => `Environment=${systemdQuote(assignment)}`).join("\n");
  const execStart = [unit.execPath, unit.cliEntry, "start", "--foreground", ...(port !== undefined ? ["--port", String(port)] : [])]
    .map(word => systemdQuote(word, true))
    .join(" ");

  // StartLimit* belong in [Unit] since systemd 230; under [Service] they are
  // ignored and a failing start was retried forever.
  return `[Unit]
Description=CC-Router: round-robin proxy for Claude Max
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=5
${envLine}

[Install]
WantedBy=default.target
`;
}

async function installLinux(serverMode: boolean, port: number, deps: ServiceDeps): Promise<void> {
  if (!deps.exists(SYSTEMD_DIR)) deps.mkdir(SYSTEMD_DIR);

  deps.writeFile(SYSTEMD_SERVICE, buildSystemdUnit(serverMode, deps.unitEnv(), port));

  try {
    await deps.run("systemctl", ["--user", "daemon-reload"]);
    await deps.run("systemctl", ["--user", "enable", "cc-router"]);
    // `start` is a no-op for an active unit, so a rewritten unit (new port,
    // new CLI path) never took effect. `restart` starts it when it is not.
    await deps.run("systemctl", ["--user", "restart", "cc-router"]);
    deps.log(chalk.green("✓ Auto-start on boot configured (systemd user service)"));
    deps.log(chalk.gray("  Logs: journalctl --user-unit cc-router -f"));
    deps.log(chalk.gray("  Tip for headless servers: loginctl enable-linger $(whoami)"));
  } catch (err) {
    deps.log(chalk.yellow(`⚠ systemd setup issue: ${(err as Error).message}`));
    deps.log(chalk.gray(`  Enable manually: systemctl --user enable --now cc-router`));
  }
}

async function uninstallLinux(): Promise<void> {
  if (!existsSync(SYSTEMD_SERVICE)) return;
  try {
    await execFileAsync("systemctl", ["--user", "stop", "cc-router"]);
    await execFileAsync("systemctl", ["--user", "disable", "cc-router"]);
  } catch { /* may already be stopped */ }
  try { unlinkSync(SYSTEMD_SERVICE); } catch { /* ok */ }
  try { await execFileAsync("systemctl", ["--user", "daemon-reload"]); } catch { /* ok */ }
  if (isServiceInstalled()) {
    console.log(chalk.yellow("  ⚠ Service may still be installed — check manually"));
  } else {
    console.log(chalk.green("  ✓ Auto-start removed"));
  }
}

// ─── Windows Registry ────────────────────────────────────────────────────────

/**
 * What the Run key starts at login: `start --background-service` hands off to
 * the detached, windowless daemon (output in LOG_PATH, like background mode)
 * and exits. Running `start --foreground` there kept a console window open
 * whose closing killed the proxy, and its output never reached `cc-router logs`.
 */
function buildWindowsCommand(port: number, unit: UnitEnv = currentUnitEnv()): string {
  return `"${unit.execPath}" "${unit.cliEntry}" start --background-service --port ${port}`;
}

/**
 * The Run-key command that starts the proxy at login. `set VAR=value && …`
 * would store the space before `&&` in the value ("1 ", "0.0.0.0 "): the
 * service then never recognised CC_ROUTER_SERVICE=1 (no PID file) and server
 * mode failed to bind with ENOTFOUND. So `&&` follows the value directly.
 */
export function buildWindowsAutostartCommand(
  serverMode: boolean,
  command: string,
): string {
  const env = serverMode ? "set HOST=0.0.0.0&& set CC_ROUTER_SERVICE=1&& " : "set CC_ROUTER_SERVICE=1&& ";
  return `cmd /c "${env}${command}"`;
}

async function installWindows(serverMode: boolean, port: number, deps: ServiceDeps): Promise<void> {
  const cmd = buildWindowsAutostartCommand(serverMode, buildWindowsCommand(port, deps.unitEnv()));

  try {
    await deps.run(windowsSystemTool("reg.exe"), [
      "add", WINDOWS_REG_KEY,
      "/v", WINDOWS_REG_NAME,
      "/t", "REG_SZ",
      "/d", cmd,
      "/f",
    ]);
    if (await deps.isStartupDisabled()) {
      deps.log(chalk.yellow(`⚠ Auto-start is configured, but "${WINDOWS_REG_NAME}" is switched off in Task Manager.`));
      deps.log(chalk.gray("  Windows skips it at login until you enable it there: Task Manager > Startup apps."));
    } else {
      deps.log(chalk.green("✓ Auto-start on login configured (Windows Registry)"));
    }
  } catch (err) {
    deps.log(chalk.yellow(`⚠ Registry write failed: ${(err as Error).message}`));
    deps.log(chalk.gray(`  Add manually via Task Scheduler or registry editor.`));
  }

  // The Run key only fires at the next login. Start the proxy now through the
  // same detached daemon path, or `start` waits for a proxy nobody started.
  await deps.launchDaemon({ port, serverMode });
}

/**
 * Whether `reg query` output for a StartupApproved value means "disabled".
 * The first byte carries the state: odd (03) is off, even (02, 06) is on.
 */
export function isStartupDisabledValue(output: string): boolean {
  const firstByte = /REG_BINARY\s+([0-9a-f]{2})/i.exec(output)?.[1];
  return firstByte !== undefined && parseInt(firstByte, 16) % 2 === 1;
}

async function isWindowsStartupDisabled(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(windowsSystemTool("reg.exe"), [
      "query", WINDOWS_STARTUP_APPROVED_KEY, "/v", WINDOWS_REG_NAME,
    ]);
    return isStartupDisabledValue(stdout);
  } catch {
    return false; // never switched in Task Manager: enabled
  }
}

async function uninstallWindows(): Promise<void> {
  try {
    await execFileAsync(windowsSystemTool("reg.exe"), [
      "delete", WINDOWS_REG_KEY,
      "/v", WINDOWS_REG_NAME,
      "/f",
    ]);
  } catch { /* not installed */ }
  if (isServiceInstalled()) {
    console.log(chalk.yellow("  ⚠ Service may still be installed — check manually"));
  } else {
    console.log(chalk.green("  ✓ Auto-start removed"));
  }
}

function isWindowsServiceInstalled(): boolean {
  try {
    // reg.exe reports a missing value on stderr; keep that off the terminal.
    execFileSync(windowsSystemTool("reg.exe"), ["query", WINDOWS_REG_KEY, "/v", WINDOWS_REG_NAME], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
