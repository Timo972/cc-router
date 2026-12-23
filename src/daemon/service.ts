import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "fs";
import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import os from "os";
import chalk from "chalk";
import { ACCOUNTS_PATH, LOG_PATH } from "../config/paths.js";
import { detectPlatform, type Platform } from "../utils/platform.js";
import { resolveCliEntry } from "./cli-entry.js";
import { findRunningInstance, type InstanceRecord } from "./instance-lock.js";
import { launchDaemon, stopDaemon, type LaunchOptions, type StopResult } from "./launcher.js";
import { rotateLogIfLarge } from "./log-rotation.js";
import { isProcessAlive, isProxyRunning, readPidRecord, type PidRecord } from "./pid.js";
import { SHUTDOWN_BUDGET_MS } from "./shutdown.js";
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
/**
 * How long a service manager waits after SIGTERM before it sends SIGKILL: a
 * little longer than the proxy's own limit. The defaults are shorter (90 s in
 * the systemd user manager, a system-defined value in launchd), and a proxy
 * killed while it waits for a token refresh loses that account's login.
 */
const SERVICE_STOP_TIMEOUT_SECONDS = SHUTDOWN_BUDGET_MS / 1000 + 5;
const LAUNCHD_PLIST = join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const SYSTEMD_DIR = join(os.homedir(), ".config", "systemd", "user");
const SYSTEMD_SERVICE = join(SYSTEMD_DIR, "cc-router.service");
const WINDOWS_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WINDOWS_REG_NAME = "CC-Router";
/** Where Task Manager's "Startup apps" page keeps its on/off switches. */
const WINDOWS_STARTUP_APPROVED_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";

// ─── Public API ──────────────────────────────────────────────────────────────

/** What the service runs: the same choices as `cc-router start`. */
export interface ServiceSettings {
  serverMode: boolean;
  port: number;
  /** Absolute: the service does not run in the directory `start` was typed in. */
  accountsPath?: string;
  litellmUrl?: string;
}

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
  /** The running background proxy (or a previous service run), from the PID file. */
  readDaemon: () => PidRecord | null;
  findRunningInstance: (accountsFile: string) => Promise<InstanceRecord | null>;
  isProxyRunning: (port: number) => Promise<boolean>;
  stopDaemon: (port: number) => Promise<StopResult>;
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
  readDaemon: () => {
    const record = readPidRecord();
    return record !== null && isProcessAlive(record.pid) ? record : null;
  },
  findRunningInstance: accountsFile => findRunningInstance(accountsFile),
  isProxyRunning,
  stopDaemon: port => stopDaemon(port),
  isStartupDisabled: isWindowsStartupDisabled,
  uid: String(process.getuid?.() ?? 501),
  sleep: sleepMs,
  now: Date.now,
  log: line => console.log(line),
});

/**
 * Install auto-start and start the proxy with `settings`, which are written
 * into the service definition. False when the service is installed but was not
 * started, because a proxy that is not ours to stop is in its way.
 */
export async function installService(
  settings: ServiceSettings,
  deps: ServiceDeps = defaultServiceDeps(),
): Promise<boolean> {
  switch (deps.platform) {
    case "macos":  return installMacOS(settings, deps);
    case "linux":  return installLinux(settings, deps);
    case "windows": return installWindows(settings, deps);
  }
}

/**
 * Make room for the service. It cannot start while another proxy has the
 * accounts or the port: it exits 0 then (see startupConflictExitCode), so
 * nothing would supervise anything until the next login, although a health
 * check on the port says that all is well.
 *
 * A background daemon was started by this CLI and is replaced. Any other
 * proxy (in a terminal, a container, under PM2) belongs to the user, or to a
 * supervisor that would start it again: false, and nothing is stopped.
 */
async function makeRoomForService(settings: ServiceSettings, deps: ServiceDeps, stopOurs = true): Promise<boolean> {
  // Read first: a proxy that is shutting down removes this file before its lock.
  const daemon = deps.readDaemon();
  const holder = await deps.findRunningInstance(settings.accountsPath ?? ACCOUNTS_PATH);
  const onPort = holder === null && await deps.isProxyRunning(settings.port);
  if (holder === null && !onPort) return true;
  const port = holder?.port ?? settings.port;

  if (stopOurs && daemon !== null && (holder === null ? daemon.port === port : daemon.pid === holder.pid)) {
    deps.log(chalk.gray(`  Stopping the running proxy (PID ${daemon.pid}) so that the service can take over...`));
    const result = await deps.stopDaemon(port);
    // Another one may still be in the way, for example on a new port.
    if (result === "stopped" || result === "killed") return makeRoomForService(settings, deps, false);
  }
  deps.log(chalk.yellow(
    `⚠ Auto-start is set up, but another proxy already runs on port ${port}${holder ? ` (PID ${holder.pid})` : ""}, and the service cannot run next to it.`,
  ));
  deps.log(chalk.gray("  Stop that one where it runs (Ctrl+C in its terminal, or cc-router stop), then run: cc-router start"));
  return false;
}

/** Say why nothing happens when `work`, which may wait for a running proxy to exit, takes long. */
async function explainIfSlow<T>(work: Promise<T>, deps: Pick<ServiceDeps, "log">): Promise<T> {
  const notice = setTimeout(() => {
    deps.log(chalk.gray(`  Waiting for the running proxy to exit; it may be finishing a token refresh (up to ${SERVICE_STOP_TIMEOUT_SECONDS} s)...`));
  }, 5_000);
  try {
    return await work;
  } finally {
    clearTimeout(notice);
  }
}

/**
 * Tell launchd or systemd that the running service is meant to stay down
 * until the next `start` or login, without removing auto-start. Needed after
 * a SIGKILL, which they answer by starting the proxy again. (The Windows Run
 * key only starts, it supervises nothing.)
 */
export async function stopServiceJob(deps: ServiceDeps = defaultServiceDeps()): Promise<void> {
  if (deps.platform === "macos" && deps.exists(LAUNCHD_PLIST)) await launchctlUnload(deps);
  if (deps.platform === "linux" && deps.exists(SYSTEMD_SERVICE)) {
    try { await deps.run("systemctl", ["--user", "stop", "cc-router"]); } catch { /* not running under systemd */ }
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

/** The CLI arguments the service runs with. */
export function serviceStartArgs(settings: Partial<ServiceSettings>): string[] {
  return [
    "start", "--foreground",
    ...(settings.port !== undefined ? ["--port", String(settings.port)] : []),
    ...(settings.accountsPath !== undefined ? ["--accounts", settings.accountsPath] : []),
    ...(settings.litellmUrl !== undefined ? ["--litellm", settings.litellmUrl] : []),
  ];
}

export { systemdQuote, xmlEscape } from "../utils/service-quoting.js";

// ─── macOS LaunchAgent ───────────────────────────────────────────────────────

export function buildPlist(
  serverMode: boolean,
  input: UnitEnv = currentUnitEnv(),
  startArgs: string[] = serviceStartArgs({}),
): string {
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
${startArgs.map(arg => `        <string>${xmlEscape(arg)}</string>`).join("\n")}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>${LAUNCHD_THROTTLE_SECONDS}</integer>
    <key>ExitTimeOut</key>
    <integer>${SERVICE_STOP_TIMEOUT_SECONDS}</integer>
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
  /** How long the old job may take to disappear. Default: a little over ExitTimeOut. */
  teardownTimeoutMs?: number;
  /** How long launchd may keep rejecting the bootstrap after that. Default 10s. */
  timeoutMs?: number;
}

const TEARDOWN_POLL_MS = 200;
const TEARDOWN_TIMEOUT_MS = (SERVICE_STOP_TIMEOUT_SECONDS + 5) * 1000;
const BOOTSTRAP_TIMEOUT_MS = 10_000;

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
 * for a while because launchd can still reject briefly after the job
 * disappears from `print`. The old proxy may take its whole shutdown budget
 * to go, so the two waits have limits of their own.
 */
export async function bootstrapAfterTeardown(
  opts: BootstrapAfterTeardownOptions,
): Promise<boolean> {
  const { uid, plistPath, run, sleep, now } = opts;
  if (!await waitForTeardown(opts)) return false;

  // Bootstrap, retrying while launchd finishes releasing the label.
  const deadline = now() + (opts.timeoutMs ?? BOOTSTRAP_TIMEOUT_MS);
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

/** Wait for launchd to forget the old job. False when it never does. */
async function waitForTeardown(
  opts: Pick<BootstrapAfterTeardownOptions, "uid" | "label" | "run" | "sleep" | "now" | "teardownTimeoutMs">,
): Promise<boolean> {
  const deadline = opts.now() + (opts.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS);
  for (;;) {
    try {
      await opts.run(["print", `gui/${opts.uid}/${opts.label}`]);
    } catch {
      return true; // `print` fails once the label is gone
    }
    if (opts.now() >= deadline) return false;
    await opts.sleep(TEARDOWN_POLL_MS);
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function installMacOS(settings: ServiceSettings, deps: ServiceDeps): Promise<boolean> {
  // Ensure LaunchAgents dir exists
  const launchAgentsDir = dirname(LAUNCHD_PLIST);
  if (!deps.exists(launchAgentsDir)) deps.mkdir(launchAgentsDir);

  const job = {
    uid: deps.uid,
    label: LAUNCHD_LABEL,
    plistPath: LAUNCHD_PLIST,
    run: (args: string[]) => deps.run("launchctl", args),
    sleep: deps.sleep,
    now: deps.now,
  };

  // Unload existing if present (ignore errors), and let its proxy exit: what
  // still runs after that is not this service.
  if (deps.exists(LAUNCHD_PLIST)) {
    await launchctlUnload(deps);
    await explainIfSlow(waitForTeardown(job), deps);
  }

  // launchd appends to the log itself (StandardOutPath), so keep it bounded
  // here, before the job opens it.
  const unit = deps.unitEnv();
  deps.rotateLog(unit.logPath);
  deps.writeFile(LAUNCHD_PLIST, buildPlist(settings.serverMode, unit, serviceStartArgs(settings)));
  if (!await makeRoomForService(settings, deps)) return false;

  const loaded = await bootstrapAfterTeardown(job);

  if (!loaded) {
    // Last resort for hosts where `bootstrap` is unavailable rather than busy.
    try {
      await deps.run("launchctl", ["load", LAUNCHD_PLIST]);
    } catch (err) {
      deps.log(chalk.yellow(`⚠ Could not auto-load the LaunchAgent: ${(err as Error).message}`));
      deps.log(chalk.gray(`  Load manually: launchctl load ${LAUNCHD_PLIST}`));
      return true;
    }
  }
  deps.log(chalk.green("✓ Auto-start on boot configured (macOS LaunchAgent)"));
  return true;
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

/** Seconds between restarts of a failed run, the same pace as launchd's throttle. */
const SYSTEMD_RESTART_SECONDS = LAUNCHD_THROTTLE_SECONDS;

export function buildSystemdUnit(
  serverMode: boolean,
  unit: UnitEnv = currentUnitEnv(),
  startArgs: string[] = serviceStartArgs({}),
): string {
  const env = [`PATH=${unit.path}`, ...(serverMode ? ["HOST=0.0.0.0"] : []), "CC_ROUTER_SERVICE=1"];
  const envLine = env.map(assignment => `Environment=${systemdQuote(assignment)}`).join("\n");
  const execStart = [unit.execPath, unit.cliEntry, ...startArgs]
    .map(word => systemdQuote(word, true))
    .join(" ");

  // StartLimitIntervalSec=0 turns the start limit off. A unit that reaches it
  // stays failed until somebody starts it by hand, and at boot a HOST address
  // can take longer to appear than any limit allows. The conflicts that a
  // restart cannot resolve exit 0 (see startupConflictExitCode), and
  // RestartSec keeps the rest slow, as on macOS.
  //
  // Ordering after network-online.target would not help: it is a unit of the
  // system manager, and the user manager this unit runs in does not have it.
  return `[Unit]
Description=CC-Router: round-robin proxy for Claude Max
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=${SYSTEMD_RESTART_SECONDS}
TimeoutStopSec=${SERVICE_STOP_TIMEOUT_SECONDS}
${envLine}

[Install]
WantedBy=default.target
`;
}

async function installLinux(settings: ServiceSettings, deps: ServiceDeps): Promise<boolean> {
  if (!deps.exists(SYSTEMD_DIR)) deps.mkdir(SYSTEMD_DIR);

  deps.writeFile(SYSTEMD_SERVICE, buildSystemdUnit(settings.serverMode, deps.unitEnv(), serviceStartArgs(settings)));

  try {
    await deps.run("systemctl", ["--user", "daemon-reload"]);
    await deps.run("systemctl", ["--user", "enable", "cc-router"]);
    // `start` is a no-op for an active unit, so a rewritten unit (new port,
    // new CLI path) never took effect. Not `restart`: once the unit is down,
    // a proxy that is still running is not this service.
    await explainIfSlow(deps.run("systemctl", ["--user", "stop", "cc-router"]), deps);
    if (!await makeRoomForService(settings, deps)) return false;
    await deps.run("systemctl", ["--user", "start", "cc-router"]);
    deps.log(chalk.green("✓ Auto-start on boot configured (systemd user service)"));
    deps.log(chalk.gray("  Logs: journalctl --user-unit cc-router -f"));
    deps.log(chalk.gray("  Tip for headless servers: loginctl enable-linger $(whoami)"));
  } catch (err) {
    deps.log(chalk.yellow(`⚠ systemd setup issue: ${(err as Error).message}`));
    deps.log(chalk.gray(`  Enable manually: systemctl --user enable --now cc-router`));
  }
  return true;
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
 *
 * `--accounts` and `--litellm` are not in it: a Run key command may have at
 * most 260 characters, which two paths nearly fill. `--background-service`
 * takes them from the saved preferences.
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

async function installWindows(settings: ServiceSettings, deps: ServiceDeps): Promise<boolean> {
  const { serverMode, port, accountsPath, litellmUrl } = settings;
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
  // A daemon that already runs on this port is what the next login would
  // start too (nothing supervises it either way), so it may stay.
  if (!await deps.isProxyRunning(port) && !await makeRoomForService(settings, deps)) return false;
  await deps.launchDaemon({ port, serverMode, accountsPath, litellmUrl });
  return true;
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
