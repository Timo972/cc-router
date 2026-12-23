/**
 * Manages the mitmproxy lifecycle for Claude Desktop interception.
 *
 * mitmproxy "local mode" uses OS-level network extensions to intercept traffic
 * from a specific process (Claude Desktop) and redirect it through a proxy addon
 * that rewrites api.anthropic.com → CC-Router.
 *
 * Platform mechanisms:
 *   macOS  → Network Extension (App Proxy Provider API)
 *   Windows → WinDivert (WFP kernel driver)
 *   Linux  → eBPF (requires kernel ≥ 6.8)
 */

import { chmodSync, existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import os from "os";
import { execFile, execFileSync, spawn } from "child_process";
import { promisify } from "util";
import { isMacos, isWindows, detectPlatform, type Platform } from "../utils/platform.js";
import type { ClientConfig } from "../config/manager.js";
import { CONFIG_DIR } from "../config/paths.js";
import { systemdQuote, xmlEscape } from "../utils/service-quoting.js";
import { windowsSystemTool } from "../utils/windows-tools.js";

const execFileP = promisify(execFile);

// ─── Paths ────────────────────────────────────────────────────────────────────

const ADDON_DIR = join(CONFIG_DIR, "interceptor");
const ADDON_PATH = join(ADDON_DIR, "addon.py");
const PID_PATH = join(ADDON_DIR, "mitmdump.pid");
const LOG_PATH = join(ADDON_DIR, "mitmdump.log");
const CA_PATH = join(os.homedir(), ".mitmproxy", "mitmproxy-ca-cert.pem");

// ─── Service paths ────────────────────────────────────────────────────────────

const LAUNCHD_LABEL = "com.cc-router.interceptor";
const LAUNCHD_PLIST = join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const SYSTEMD_DIR = join(os.homedir(), ".config", "systemd", "user");
const SYSTEMD_SERVICE = join(SYSTEMD_DIR, "cc-router-interceptor.service");
const WINDOWS_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WINDOWS_REG_NAME = "CC-Router-Interceptor";

/**
 * The addon template, src/interceptor/addon.py, is the only copy. It sits next
 * to this module when running from src/ (tsx, tests). tsc does not copy .py
 * files, so from dist/ it is read where the npm package ships it (package.json
 * "files" lists src/interceptor/addon.py). writeAddonScript copies it to
 * ~/.cc-router/ so mitmdump always has a stable file to point at.
 */
export function resolveAddonSourcePath(moduleDir = dirname(fileURLToPath(import.meta.url))): string {
  const candidates = [
    join(moduleDir, "addon.py"),
    join(moduleDir, "..", "..", "src", "interceptor", "addon.py"),
  ];
  const found = candidates.find(candidate => existsSync(candidate));
  if (!found) {
    throw new Error(`mitmproxy addon.py not found (looked in ${candidates.join(", ")}). Reinstall cc-router.`);
  }
  return found;
}

// ─── Process name ─────────────────────────────────────────────────────────────

export function getProcessName(): string {
  if (isMacos()) return "Claude";
  if (isWindows()) return "Claude.exe";
  return "claude"; // Linux (truncated to 16 chars by kernel)
}

// ─── mitmproxy detection ──────────────────────────────────────────────────────

export async function checkMitmproxyInstalled(): Promise<boolean> {
  try {
    await execFileP("which", ["mitmdump"]);
    return true;
  } catch {
    // On Windows, "which" doesn't exist, so try where.exe from System32.
    if (isWindows()) {
      try {
        await execFileP(windowsSystemTool("where.exe"), ["mitmdump"]);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

// ─── Network Extension status (macOS) ────────────────────────────────────────

/**
 * Status of mitmproxy's macOS Network Extension.
 *   "enabled"       — ready to use
 *   "waiting"       — installed but not approved by the user yet
 *   "not_installed" — mitmdump has never been run, or the extension was removed
 *   "unknown"       — we couldn't query systemextensionsctl
 */
export type NetworkExtensionStatus = "enabled" | "waiting" | "not_installed" | "unknown";

/**
 * Check the approval status of the mitmproxy macOS Network Extension.
 * No-op on Windows/Linux (returns "enabled").
 *
 * Parses `systemextensionsctl list` output, looking for the mitmproxy entry.
 * Status comes from the flags column:
 *   "* *"   → enabled + active
 *   "  *"   → active but waiting for user approval
 */
export async function getNetworkExtensionStatus(): Promise<NetworkExtensionStatus> {
  if (!isMacos()) return "enabled"; // Only macOS needs this check

  try {
    const { stdout } = await execFileP("systemextensionsctl", ["list"]);
    const mitmLine = stdout
      .split("\n")
      .find((l) => l.toLowerCase().includes("mitmproxy"));

    if (!mitmLine) return "not_installed";

    // systemextensionsctl flags are the first two columns; "*" means set.
    // Order is "enabled active" — both must be "*" for the extension to work.
    // Example strings seen in the wild:
    //   "*\t*\tS8XHQB96PW\torg.mitmproxy.macos-redirector..." → enabled
    //   "\t*\tS8XHQB96PW\torg.mitmproxy.macos-redirector..."  → waiting
    //
    // We also accept the human-readable "[activated enabled]" / "[activated waiting for user]"
    // suffix that newer macOS versions append.
    if (mitmLine.includes("[activated enabled]")) return "enabled";
    if (mitmLine.includes("waiting for user")) return "waiting";

    const cols = mitmLine.split("\t").map((s) => s.trim());
    const enabled = cols[0] === "*";
    const active = cols[1] === "*";
    if (enabled && active) return "enabled";
    if (!enabled && active) return "waiting";
    return "not_installed";
  } catch {
    return "unknown";
  }
}

/** Open the macOS "Login Items & Extensions" settings pane. Best-effort. */
export async function openNetworkExtensionSettings(): Promise<void> {
  if (!isMacos()) return;
  try {
    // The x-apple.systempreferences URL opens the right pane in System Settings.
    // Extensions pane is not directly deep-linkable, so we open the closest one.
    await execFileP("open", ["x-apple.systempreferences:com.apple.LoginItems-Settings.extension"]);
  } catch {
    // If that fails, fall back to opening plain System Settings
    await execFileP("open", ["/System/Applications/System Settings.app"]).catch(() => {});
  }
}

// ─── CA certificate ───────────────────────────────────────────────────────────

export function isCaCertInstalled(): boolean {
  return existsSync(CA_PATH);
}

/**
 * Run mitmdump briefly to generate the CA certificate at ~/.mitmproxy/.
 * It auto-generates on first launch.
 */
export async function generateCaCert(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("mitmdump", ["--mode", "regular", "--set", "listen_port=0"], {
      stdio: "ignore",
    });
    // Give it 3 seconds to generate the cert, then kill
    setTimeout(() => {
      child.kill("SIGTERM");
      if (existsSync(CA_PATH)) resolve();
      else reject(new Error("CA certificate was not generated"));
    }, 3_000);
    child.on("error", reject);
  });
}

/** What trusting the CA asks of the user on this platform, for prompts. */
export function caTrustPrivilegeNote(): string {
  return isWindows()
    ? "Windows asks you to confirm the certificate; no admin rights needed"
    : "asks for your admin password";
}

/** The commands installCaCert runs, for printing when it fails. */
export function manualCaInstallCommand(): string[] {
  if (isWindows()) return ['certutil -user -addstore root "%USERPROFILE%\\.mitmproxy\\mitmproxy-ca-cert.pem"'];
  if (isMacos()) {
    return [
      "sudo security add-trusted-cert -d -r trustRoot \\",
      "  -k /Library/Keychains/System.keychain \\",
      "  ~/.mitmproxy/mitmproxy-ca-cert.pem",
    ];
  }
  return [
    "sudo cp ~/.mitmproxy/mitmproxy-ca-cert.pem /usr/local/share/ca-certificates/mitmproxy.crt",
    "sudo update-ca-certificates",
  ];
}

/**
 * Install the mitmproxy CA certificate into the OS trust store.
 * macOS (System keychain) and Linux (/usr/local/share/ca-certificates) trust it
 * machine-wide and need sudo. Windows uses the current user's Root store: no
 * admin, but Windows asks the user to confirm the new root.
 * Returns true on success.
 */
export async function installCaCert(): Promise<boolean> {
  if (!existsSync(CA_PATH)) {
    await generateCaCert();
  }

  try {
    if (isMacos()) {
      // Uses `security` CLI — requires password via sudo
      await execFileP("sudo", [
        "security", "add-trusted-cert",
        "-d", "-r", "trustRoot",
        "-k", "/Library/Keychains/System.keychain",
        CA_PATH,
      ]);
    } else if (isWindows()) {
      // -user: CurrentUser\Root. Without it certutil targets LocalMachine,
      // which needs admin and trusts the root for every account.
      await execFileP(windowsSystemTool("certutil.exe"), ["-user", "-addstore", "root", CA_PATH]);
    } else {
      // Linux (Debian/Ubuntu)
      const destDir = "/usr/local/share/ca-certificates";
      const destFile = join(destDir, "mitmproxy.crt");
      await execFileP("sudo", ["cp", CA_PATH, destFile]);
      await execFileP("sudo", ["update-ca-certificates"]);
    }
    return true;
  } catch (e) {
    console.error(`CA install error: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Remove the mitmproxy CA certificate from the OS trust store: the reverse of
 * installCaCert, with the same privileges (sudo on macOS/Linux). Best-effort:
 * returns false if the platform tool fails (e.g. the cert was already removed).
 * Call this on full teardown/uninstall so a trusted root (whose private key
 * sits in ~/.mitmproxy) is not left behind.
 */
export async function removeCaCert(): Promise<boolean> {
  try {
    if (isMacos()) {
      // remove-trusted-cert needs the cert file to reference.
      if (!existsSync(CA_PATH)) return false;
      await execFileP("sudo", ["security", "remove-trusted-cert", "-d", CA_PATH]);
    } else if (isWindows()) {
      // Delete by subject CN ("mitmproxy") from the current user's Root store,
      // where installCaCert puts it, then from the machine store older
      // versions used (needs admin, so best effort).
      const removed = async (args: string[]) => execFileP(windowsSystemTool("certutil.exe"), args).then(() => true, () => false);
      const fromUser = await removed(["-user", "-delstore", "root", "mitmproxy"]);
      const fromMachine = await removed(["-delstore", "root", "mitmproxy"]);
      if (!fromUser && !fromMachine) throw new Error("certutil found no mitmproxy CA in the user or machine Root store");
    } else {
      const destFile = join("/usr/local/share/ca-certificates", "mitmproxy.crt");
      await execFileP("sudo", ["rm", "-f", destFile]);
      await execFileP("sudo", ["update-ca-certificates", "--fresh"]);
    }
    return true;
  } catch (e) {
    console.error(`CA removal error: ${(e as Error).message}`);
    return false;
  }
}

// ─── Addon script ─────────────────────────────────────────────────────────────

/**
 * The shipped template (see resolveAddonSourcePath) with the target URL and the
 * secret in place of its environment lookups. The file is the only source of
 * both: mitmdump may start without the variables (manual restarts, launchd), and
 * an auto-start entry written by an older version sets CC_ROUTER_SECRET to the
 * secret of that time. It is also the only place the OS service setup keeps the
 * secret.
 */
function renderAddonScript(target: string, secret?: string): string {
  // JSON string literals are valid Python string literals. The replacements
  // are functions: a replacement string would expand $&, $`, $' and $$ in
  // the value.
  return readFileSync(resolveAddonSourcePath(), "utf-8")
    .replace('os.environ.get("CC_ROUTER_TARGET", "http://localhost:3456")', () => JSON.stringify(target))
    .replace('os.environ.get("CC_ROUTER_SECRET", "")', () => JSON.stringify(secret ?? ""));
}

/** Write the redirect addon to ~/.cc-router/interceptor/addon.py. */
export function writeAddonScript(target: string, secret?: string): void {
  if (!existsSync(ADDON_DIR)) mkdirSync(ADDON_DIR, { recursive: true, mode: 0o700 });

  writeFileSync(ADDON_PATH, renderAddonScript(target, secret), { encoding: "utf-8", mode: 0o600 });
  // `mode` only applies when the file is created; tighten one an older version
  // left world-readable. A no-op for the permission bits on Windows.
  try { chmodSync(ADDON_PATH, 0o600); } catch { /* best effort */ }
}

/**
 * Bring an installed addon up to date with this version of cc-router. The proxy
 * calls it on startup: without a secret its request guard refuses Claude Desktop
 * requests with a foreign Origin unless the addon vouches for them, which addons
 * written by 0.13.1 and older do not. mitmdump reloads a script whose file
 * changes, so a running interceptor needs no restart.
 */
export function refreshInstalledAddon(client: ClientConfig | undefined): void {
  if (!client?.desktopEnabled || !existsSync(ADDON_PATH)) return;
  try {
    const current = readFileSync(ADDON_PATH, "utf-8");
    if (current !== renderAddonScript(client.remoteUrl, client.remoteSecret)) {
      writeAddonScript(client.remoteUrl, client.remoteSecret);
    }
  } catch (err) {
    console.warn(`⚠ Could not update the Claude Desktop interceptor: ${(err as Error).message}`);
    console.warn("  Run: cc-router client start-desktop");
  }
}

// ─── Interceptor lifecycle ────────────────────────────────────────────────────

/**
 * Start mitmdump in local mode, intercepting the Claude process and redirecting
 * api.anthropic.com traffic to CC-Router via the addon script.
 */
export async function startInterceptor(target: string, secret?: string): Promise<void> {
  // On macOS, verify the Network Extension is enabled before attempting to start.
  // If it's "waiting", mitmdump starts silently but captures zero traffic.
  if (isMacos()) {
    const status = await getNetworkExtensionStatus();
    if (status === "waiting") {
      throw new Error(
        "Mitmproxy Network Extension is installed but not yet approved.\n" +
        "  Open: System Settings → General → Login Items & Extensions → Network Extensions\n" +
        '  Toggle "Mitmproxy Redirector" ON and enter your admin password.\n' +
        "  Then re-run this command."
      );
    }
    if (status === "not_installed") {
      throw new Error(
        "Mitmproxy Network Extension is not installed.\n" +
        "  Run mitmdump once manually to trigger the installation:\n" +
        '    mitmdump --mode "local:Claude" --set connection_strategy=lazy\n' +
        "  macOS will prompt you to approve it in System Settings.\n" +
        "  Then re-run this command."
      );
    }
  }

  // Always (re)write the addon script so package updates and target-URL
  // changes are picked up automatically without requiring a fresh setup.
  writeAddonScript(target, secret);

  const processName = getProcessName();
  const args = [
    "--mode", `local:${processName}`,
    "-s", ADDON_PATH,
    "--set", "connection_strategy=lazy",
    "--quiet",
  ];

  const env: NodeJS.ProcessEnv = { ...process.env, CC_ROUTER_TARGET: target };
  if (secret) env["CC_ROUTER_SECRET"] = secret;

  const child = spawn("mitmdump", args, {
    detached: true,
    stdio: "ignore",
    env,
  });

  child.unref();

  if (child.pid) {
    if (!existsSync(ADDON_DIR)) mkdirSync(ADDON_DIR, { recursive: true });
    writeFileSync(PID_PATH, String(child.pid), "utf-8");
  }

  // Give it a moment to start and verify it's running
  await new Promise(r => setTimeout(r, 2_000));
  if (!await isInterceptorRunning()) {
    throw new Error("mitmdump started but exited immediately. Check mitmproxy installation and Network Extension approval.");
  }
}

type RunCommand = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

/**
 * Name and command line of a running process, or null when there is none (or
 * it cannot be looked up). Argument arrays only, no shell.
 *
 * - Windows: the image name from `tasklist /FI "PID eq <pid>" /FO CSV /NH`.
 *   No match prints a localized INFO line, which has no quoted CSV field.
 * - macOS/Linux: `ps -ww -p <pid> -o comm= -o args=`. The command line is
 *   needed because an interpreter-launched mitmdump (pip, Homebrew's Python
 *   virtualenv) can show the interpreter as its name; -ww keeps it whole.
 */
export async function lookupProcessCommand(
  pid: number,
  platform: Platform = detectPlatform(),
  run: RunCommand = (cmd, args) => execFileP(cmd, args),
): Promise<string | null> {
  try {
    if (platform === "windows") {
      const { stdout } = await run(windowsSystemTool("tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
      const row = stdout.split(/\r?\n/).find(line => line.startsWith("\""));
      return row ? /^"([^"]*)"/.exec(row)?.[1] ?? null : null;
    }
    const { stdout } = await run("ps", ["-ww", "-p", String(pid), "-o", "comm=", "-o", "args="]);
    return stdout.trim() || null;
  } catch {
    // ps exits 1 when the PID does not exist.
    return null;
  }
}

/** Whether a process name or command line belongs to mitmproxy's mitmdump. */
export function isMitmproxyProcess(command: string): boolean {
  return /mitmdump|mitmproxy/i.test(command);
}

export interface StopInterceptorDeps {
  lookupProcess?: (pid: number) => Promise<string | null>;
  kill?: (pid: number) => void;
}

/**
 * Stop the running mitmdump interceptor. The PID file can outlive the process
 * (a reboot, a crash) and the PID can then belong to an unrelated program, so
 * the process is only signalled when it still is mitmdump. Either way the PID
 * file is removed.
 */
export async function stopInterceptor(deps: StopInterceptorDeps = {}): Promise<void> {
  const pid = readPid();
  if (!pid) return;

  const lookupProcess = deps.lookupProcess ?? (candidate => lookupProcessCommand(candidate));
  const command = await lookupProcess(pid).catch(() => null);
  if (command !== null && isMitmproxyProcess(command)) {
    try {
      (deps.kill ?? (target => process.kill(target, "SIGTERM")))(pid);
    } catch {
      // Already dead
    }
  }

  try {
    unlinkSync(PID_PATH);
  } catch {
    // ignore
  }
}

/** Check if the mitmproxy interceptor is currently running. */
export async function isInterceptorRunning(): Promise<boolean> {
  const pid = readPid();
  if (!pid) return false;
  try {
    process.kill(pid, 0); // signal 0 = existence check
    return true;
  } catch {
    return false;
  }
}

function readPid(): number | null {
  if (!existsSync(PID_PATH)) return null;
  const raw = readFileSync(PID_PATH, "utf-8").trim();
  const pid = parseInt(raw, 10);
  return Number.isNaN(pid) ? null : pid;
}

// ─── Interceptor OS service (auto-start on boot) ────────────────────────────

/** Resolve the absolute path to mitmdump so launchd/systemd can find it. */
async function resolveMitmdumpPath(): Promise<string> {
  try {
    const cmd = isWindows() ? windowsSystemTool("where.exe") : "which";
    const { stdout } = await execFileP(cmd, ["mitmdump"]);
    // `where` lists every match, CRLF-terminated: keep the first, without \r.
    return stdout.trim().split(/\r?\n/)[0]!.trim();
  } catch {
    return "mitmdump"; // fallback — hope it's on PATH at boot time
  }
}

// The service definitions below never carry the proxy secret: the plist and the
// systemd unit are world-readable by default, and the addon written by
// writeAddonScript (owner-only) already embeds it.

/** mitmdump's arguments in the service definitions, after its own path. */
function interceptorArgs(): string[] {
  return ["--mode", `local:${getProcessName()}`, "-s", ADDON_PATH, "--set", "connection_strategy=lazy", "--quiet"];
}

// Every interpolated plist string is XML-escaped: a `&` or `<` in a path or
// in PATH made the plist invalid.
function buildInterceptorPlist(mitmdumpPath: string, target: string): string {
  const s = (value: string) => `<string>${xmlEscape(value)}</string>`;
  const programArguments = [mitmdumpPath, ...interceptorArgs()].map(arg => `        ${s(arg)}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    ${s(LAUNCHD_LABEL)}
    <key>ProgramArguments</key>
    <array>
${programArguments}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>StandardOutPath</key>
    ${s(LOG_PATH)}
    <key>StandardErrorPath</key>
    ${s(LOG_PATH)}
    <key>WorkingDirectory</key>
    ${s(os.homedir())}
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        ${s(process.env["PATH"] ?? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin")}
        <key>CC_ROUTER_TARGET</key>
        ${s(target)}
    </dict>
</dict>
</plist>
`;
}

// Every ExecStart word and Environment assignment is one double-quoted word
// (systemd.syntax(7)): unquoted, a space split a path or cut PATH, and `%`
// was read as a specifier.
function buildInterceptorSystemdUnit(mitmdumpPath: string, target: string): string {
  const execStart = [mitmdumpPath, ...interceptorArgs()].map(word => systemdQuote(word, true)).join(" ");
  const path = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
  return `[Unit]
Description=CC-Router Interceptor (mitmproxy for Claude Desktop)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=60
StartLimitBurst=5
Environment=${systemdQuote(`PATH=${path}`)}
Environment=${systemdQuote(`CC_ROUTER_TARGET=${target}`)}

[Install]
WantedBy=default.target
`;
}

/**
 * Install the mitmproxy interceptor as an OS service so it starts on boot.
 * Stops any existing detached mitmdump process first — the OS service takes over.
 */
export async function installInterceptorService(target: string, secret?: string): Promise<boolean> {
  // Ensure the addon script is up-to-date with the target URL and secret
  writeAddonScript(target, secret);

  // Stop any manually-spawned mitmdump — OS service will manage it now
  await stopInterceptor();

  const mitmdumpPath = await resolveMitmdumpPath();
  const platform = detectPlatform();

  switch (platform) {
    case "macos":  return installInterceptorMacOS(mitmdumpPath, target);
    case "linux":  return installInterceptorLinux(mitmdumpPath, target);
    case "windows": return installInterceptorWindows(mitmdumpPath, target);
  }
}

export async function uninstallInterceptorService(): Promise<void> {
  const platform = detectPlatform();
  switch (platform) {
    case "macos":  return uninstallInterceptorMacOS();
    case "linux":  return uninstallInterceptorLinux();
    case "windows": return uninstallInterceptorWindows();
  }
}

export function isInterceptorServiceInstalled(): boolean {
  const platform = detectPlatform();
  switch (platform) {
    case "macos":  return existsSync(LAUNCHD_PLIST);
    case "linux":  return existsSync(SYSTEMD_SERVICE);
    case "windows": return isInterceptorWindowsServiceInstalled();
  }
}

/**
 * True when the installed auto-start entry still carries the proxy secret, as
 * versions up to 0.13.1 wrote it. installInterceptorService replaces it.
 */
export function interceptorServiceHoldsSecret(): boolean {
  try {
    const definition = {
      macos: () => readFileSync(LAUNCHD_PLIST, "utf-8"),
      linux: () => readFileSync(SYSTEMD_SERVICE, "utf-8"),
      windows: () => queryInterceptorRunValue(),
    }[detectPlatform()]();
    return definition.includes("CC_ROUTER_SECRET");
  } catch {
    return false; // not installed
  }
}

// ─── macOS LaunchAgent ──────────────────────────────────────────────────────

async function installInterceptorMacOS(mitmdumpPath: string, target: string): Promise<boolean> {
  const launchAgentsDir = dirname(LAUNCHD_PLIST);
  if (!existsSync(launchAgentsDir)) mkdirSync(launchAgentsDir, { recursive: true });

  // Unload existing if present
  if (existsSync(LAUNCHD_PLIST)) {
    await interceptorLaunchctlUnload();
  }

  writeFileSync(LAUNCHD_PLIST, buildInterceptorPlist(mitmdumpPath, target), "utf-8");

  // Load — try modern `bootstrap` first, fallback to legacy `load`
  const uid = String(process.getuid?.() ?? 501);
  try {
    await execFileP("launchctl", ["bootstrap", `gui/${uid}`, LAUNCHD_PLIST]);
  } catch {
    try {
      await execFileP("launchctl", ["load", LAUNCHD_PLIST]);
    } catch (err) {
      console.log(`⚠ Could not auto-load the interceptor LaunchAgent: ${(err as Error).message}`);
      console.log(`  Load manually: launchctl load ${LAUNCHD_PLIST}`);
      return false;
    }
  }
  return true;
}

async function uninstallInterceptorMacOS(): Promise<void> {
  if (!existsSync(LAUNCHD_PLIST)) return;
  await interceptorLaunchctlUnload();
  try { unlinkSync(LAUNCHD_PLIST); } catch { /* ok */ }
}

async function interceptorLaunchctlUnload(): Promise<void> {
  const uid = String(process.getuid?.() ?? 501);
  try {
    await execFileP("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
  } catch {
    try {
      await execFileP("launchctl", ["unload", LAUNCHD_PLIST]);
    } catch { /* already unloaded */ }
  }
}

// ─── Linux systemd user service ─────────────────────────────────────────────

async function installInterceptorLinux(mitmdumpPath: string, target: string): Promise<boolean> {
  if (!existsSync(SYSTEMD_DIR)) mkdirSync(SYSTEMD_DIR, { recursive: true });

  writeFileSync(SYSTEMD_SERVICE, buildInterceptorSystemdUnit(mitmdumpPath, target), "utf-8");

  try {
    await execFileP("systemctl", ["--user", "daemon-reload"]);
    await execFileP("systemctl", ["--user", "enable", "cc-router-interceptor"]);
    await execFileP("systemctl", ["--user", "start", "cc-router-interceptor"]);
    return true;
  } catch (err) {
    console.log(`⚠ systemd setup issue: ${(err as Error).message}`);
    console.log("  Enable manually: systemctl --user enable --now cc-router-interceptor");
    return false;
  }
}

async function uninstallInterceptorLinux(): Promise<void> {
  if (!existsSync(SYSTEMD_SERVICE)) return;
  try {
    await execFileP("systemctl", ["--user", "stop", "cc-router-interceptor"]);
    await execFileP("systemctl", ["--user", "disable", "cc-router-interceptor"]);
  } catch { /* may already be stopped */ }
  try { unlinkSync(SYSTEMD_SERVICE); } catch { /* ok */ }
  try { await execFileP("systemctl", ["--user", "daemon-reload"]); } catch { /* ok */ }
}

// ─── Windows Registry ───────────────────────────────────────────────────────

async function installInterceptorWindows(mitmdumpPath: string, target: string): Promise<boolean> {
  const processName = getProcessName();
  // `set VAR=value && next` would keep the space before && in the value (see
  // buildWindowsAutostartCommand in daemon/service.ts), so && follows directly.
  const cmd = `cmd /c "set CC_ROUTER_TARGET=${target}&& "${mitmdumpPath}" --mode local:${processName} -s "${ADDON_PATH}" --set connection_strategy=lazy --quiet"`;

  try {
    await execFileP(windowsSystemTool("reg.exe"), [
      "add", WINDOWS_REG_KEY,
      "/v", WINDOWS_REG_NAME,
      "/t", "REG_SZ",
      "/d", cmd,
      "/f",
    ]);
    return true;
  } catch (err) {
    console.log(`⚠ Registry write failed: ${(err as Error).message}`);
    return false;
  }
}

async function uninstallInterceptorWindows(): Promise<void> {
  try {
    await execFileP(windowsSystemTool("reg.exe"), [
      "delete", WINDOWS_REG_KEY,
      "/v", WINDOWS_REG_NAME,
      "/f",
    ]);
  } catch { /* not installed */ }
}

/** `reg query` output for the Run value; throws when there is none. */
function queryInterceptorRunValue(): string {
  return execFileSync(windowsSystemTool("reg.exe"), ["query", WINDOWS_REG_KEY, "/v", WINDOWS_REG_NAME], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"], // reg prints an error for a missing value
  });
}

function isInterceptorWindowsServiceInstalled(): boolean {
  try {
    queryInterceptorRunValue();
    return true;
  } catch {
    return false;
  }
}
