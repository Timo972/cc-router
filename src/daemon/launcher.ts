import { spawn, type SpawnOptions } from "child_process";
import { openSync, closeSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import chalk from "chalk";
import { ACCOUNTS_PATH, LOG_PATH, PROXY_PORT } from "../config/paths.js";
import { ensureConfigDir, readConfig } from "../config/manager.js";
import { writePid, isProcessAlive, removePid, isProxyRunning, readPidRecord, type PidRecord } from "./pid.js";
import { isWindows } from "../utils/platform.js";
import { windowsSystemTool } from "../utils/windows-tools.js";
import { findRunningInstance, readShutdownToken, type InstanceRecord } from "./instance-lock.js";
import { rotateLogIfLarge } from "./log-rotation.js";
import { resolveCliEntry } from "./cli-entry.js";
import { isCcRouterProcess } from "./process-identity.js";
import { requestShutdown, type ShutdownReply } from "./shutdown.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CLI_ENTRY = join(__dirname, "..", "cli", "index.js");

export interface LaunchOptions {
  port?: number;
  litellmUrl?: string;
  accountsPath?: string;
  serverMode?: boolean;
  /**
   * Return once the child is spawned. For the Windows Run key, whose console
   * window stays open while this runs and whose result nobody reads: the
   * child checks the accounts lock itself (a refusal lands in the log), so
   * the up-front lock check (PowerShell) and the health wait are skipped.
   */
  quickHandoff?: boolean;
}

export interface LaunchDeps {
  isProxyRunning: (port: number) => Promise<boolean>;
  findRunningInstance: (accountsFile: string) => Promise<InstanceRecord | null>;
  ensureConfigDir: () => void;
  rotateLog: (path: string) => boolean;
  openLog: (path: string) => number;
  closeLog: (fd: number) => void;
  spawn: (file: string, args: string[], options: SpawnOptions) => { pid?: number; unref(): void };
  writePid: (pid: number, port: number) => void;
  waitForHealth: (port: number, timeoutMs: number) => Promise<boolean>;
  cliEntry: string;
  execPath: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  log: (line: string) => void;
}

const defaultLaunchDeps = (): LaunchDeps => ({
  isProxyRunning,
  findRunningInstance: accountsFile => findRunningInstance(accountsFile),
  ensureConfigDir,
  rotateLog: path => rotateLogIfLarge(path),
  openLog: path => openSync(path, "a"),
  closeLog: fd => closeSync(fd),
  spawn: (file, args, options) => spawn(file, args, options),
  writePid,
  waitForHealth,
  // The stable entry, so a self-update restart does not re-run a deleted path.
  cliEntry: resolveCliEntry(CLI_ENTRY),
  execPath: process.execPath,
  env: process.env,
  logPath: LOG_PATH,
  log: line => console.log(line),
});

/** Launch cc-router as a detached background process. */
export async function launchDaemon(
  opts: LaunchOptions = {},
  deps: LaunchDeps = defaultLaunchDeps(),
): Promise<boolean> {
  const port = opts.port ?? PROXY_PORT;

  // Already running?
  if (await deps.isProxyRunning(port)) {
    deps.log(chalk.green(`✓ CC-Router is already running on port ${port}`));
    deps.log(chalk.gray(`  Logs: cc-router logs  |  Stop: cc-router stop`));
    return true;
  }

  // Another proxy on this accounts file, on another port: the child would
  // only refuse inside the log, so say it here.
  const holder = opts.quickHandoff ? null : await deps.findRunningInstance(opts.accountsPath ?? ACCOUNTS_PATH);
  if (holder !== null) {
    deps.log(chalk.yellow(`⚠ CC-Router is already running on port ${holder.port} (PID ${holder.pid}) for these accounts.`));
    deps.log(chalk.gray(`  Stop it first: cc-router stop`));
    return false;
  }

  deps.ensureConfigDir();

  // Build args
  const args = [deps.cliEntry, "start", "--foreground", "--port", String(port)];
  if (opts.litellmUrl) args.push("--litellm", opts.litellmUrl);
  if (opts.accountsPath) args.push("--accounts", opts.accountsPath);

  // Build env. Nothing supervises a background daemon, so it must never look
  // like a service: under CC_ROUTER_SERVICE=1 (which the Windows Run key sets
  // for its launcher) a self-update restart exits and waits for a service
  // manager to start it again.
  const env: Record<string, string | undefined> = { ...deps.env, CC_ROUTER_DAEMON: "1" };
  delete env["CC_ROUTER_SERVICE"];
  if (opts.serverMode) env["HOST"] = "0.0.0.0";

  // Keep the log bounded, then open it (append mode) for stdout+stderr.
  deps.rotateLog(deps.logPath);
  let logFd: number;
  try {
    logFd = deps.openLog(deps.logPath);
  } catch (err) {
    console.error(chalk.red(`✗ Cannot open log file: ${deps.logPath}`));
    console.error(chalk.gray(`  ${(err as Error).message}`));
    return false;
  }

  const child = deps.spawn(deps.execPath, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env,
    windowsHide: true,
  });

  if (!child.pid) {
    deps.closeLog(logFd);
    console.error(chalk.red("✗ Failed to start background process"));
    return false;
  }

  deps.writePid(child.pid, port);
  child.unref();
  deps.closeLog(logFd);
  if (opts.quickHandoff) return true;

  // Wait for health endpoint to respond
  deps.log(chalk.gray("  Starting CC-Router in background..."));
  const healthy = await deps.waitForHealth(port, 5_000);

  if (healthy) {
    deps.log(chalk.green(`✓ CC-Router running in background on port ${port}`));
    return true;
  } else {
    deps.log(chalk.yellow(`⚠ Process started (PID ${child.pid}) but not yet responding.`));
    deps.log(chalk.gray(`  Check logs: cc-router logs`));
    return false;
  }
}

export interface StopDeps {
  readPidRecord: () => PidRecord | null;
  removePid: () => void;
  isAlive: (pid: number) => boolean;
  /** Is `pid` a cc-router proxy, by its command line? */
  isCcRouter: (pid: number) => Promise<boolean>;
  /** POST /cc-router/shutdown. */
  requestShutdown: (port: number) => Promise<ShutdownReply>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  killByPort: (port: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  warn: (message: string) => void;
}

const defaultStopDeps = (): StopDeps => ({
  readPidRecord: () => readPidRecord(),
  removePid,
  isAlive: isProcessAlive,
  isCcRouter: pid => isCcRouterProcess(pid),
  // The configured secret may be newer than the one the proxy started with;
  // the per-run token from the lock is accepted either way.
  requestShutdown: port => requestShutdown(port, {
    secret: readConfig().proxySecret,
    token: readShutdownToken(ACCOUNTS_PATH, port),
  }),
  kill: (pid, signal) => process.kill(pid, signal),
  killByPort,
  sleep,
  now: Date.now,
  warn: message => console.log(chalk.yellow(message)),
});

/** How long a proxy gets to save its tokens and exit, per step. */
const GRACEFUL_STOP_MS = 5_000;

/**
 * `refused`: the proxy on the port answered the shutdown with 403, so it sees
 * this machine as remote (a container behind a published port). Nothing here
 * is signalled then: the listener is Docker's port forwarder, not cc-router.
 */
export type StopResult = "stopped" | "failed" | "refused";

/**
 * Stop the cc-router proxy on `port`.
 *
 * 1. Ask it over loopback HTTP to run its own shutdown. That is the only
 *    graceful path on Windows, where a "signal" is TerminateProcess.
 * 2. Otherwise signal the PID from the PID file, but only once it is proven
 *    to be cc-router: a PID file outlives its process and the OS reuses the
 *    number, so "alive" alone used to be enough to kill an unrelated program.
 * 3. Otherwise kill the cc-router proxies listening on the port, unless the
 *    proxy refused the request as not local (see StopResult).
 */
export async function stopDaemon(port = PROXY_PORT, deps: StopDeps = defaultStopDeps()): Promise<StopResult> {
  let pid: number | null = null;
  const record = deps.readPidRecord();
  if (record !== null) {
    if (deps.isAlive(record.pid) && await deps.isCcRouter(record.pid)) {
      pid = record.pid;
    } else {
      deps.removePid(); // dead, or a recycled PID: never signal it
    }
  }

  const reply = await deps.requestShutdown(port);
  if (reply.status === "accepted") {
    const ack = reply;
    if (await waitForExit(ack.pid, GRACEFUL_STOP_MS, deps)) {
      // The proxy removes its own PID file; clear what a crash would leave.
      const left = deps.readPidRecord();
      if (left !== null && (left.pid === ack.pid || !deps.isAlive(left.pid))) deps.removePid();
      return "stopped";
    }
    // Accepted but still there. The reply names a PID, but only its command
    // line proves what that number is here: a proxy in a container names its
    // own PID 1, which on the host is init.
    if (ack.pid === pid || await deps.isCcRouter(ack.pid)) {
      pid = ack.pid;
    } else {
      deps.warn(`  ⚠ The proxy named PID ${ack.pid}, which is not a cc-router process on this machine; not signalling it.`);
    }
  }

  if (pid === null) {
    if (reply.status === "forbidden") return "refused";
    // Fallback: kill by port (foreground processes, older proxies). Only
    // listeners proven to be cc-router are signalled.
    return await deps.killByPort(port) ? "stopped" : "failed";
  }

  try {
    deps.kill(pid, "SIGTERM");
  } catch {
    // Already dead
    deps.removePid();
    return "stopped";
  }

  // Wait for graceful shutdown
  if (!await waitForExit(pid, GRACEFUL_STOP_MS, deps)) {
    // Force kill
    try { deps.kill(pid, "SIGKILL"); } catch { /* already dead */ }
    // Verify it actually died
    await deps.sleep(POST_KILL_GRACE_MS);
    if (deps.isAlive(pid)) {
      deps.warn(`  ⚠ Could not kill process ${pid}`);
      return "failed"; // keep the PID file: the process is still alive
    }
  }
  deps.removePid();
  return "stopped";
}

async function waitForExit(
  pid: number,
  timeoutMs: number,
  deps: Pick<StopDeps, "isAlive" | "sleep" | "now">,
): Promise<boolean> {
  const deadline = deps.now() + timeoutMs;
  while (deps.isAlive(pid)) {
    if (deps.now() >= deadline) return false;
    await deps.sleep(DEATH_POLL_MS);
  }
  return true;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Poll the proxy's health endpoint until it answers or the budget runs out. */
export async function waitForHealth(port: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://localhost:${port}/cc-router/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.ok) return true;
    } catch { /* not ready yet */ }
    await sleep(300);
  }
  return false;
}

export interface PortKillDeps {
  listPids: (port: number) => Promise<number[]>;
  /** Is `pid` a cc-router proxy, by its command line? */
  isCcRouter: (pid: number) => Promise<boolean>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  isAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * Terminate whatever holds `port` and wait until it is actually gone.
 *
 * The previous implementation returned `true` as soon as SIGTERM was sent, so
 * `cc-router stop` reported "✓ Proxy process stopped" while the process was
 * still shutting down. A `start` issued immediately afterwards then raced that
 * teardown. The PID-based path already waited (`waitForDeath`); this is the
 * fallback taken when no PID file exists, and it now waits too.
 *
 * Only listeners whose command line is a cc-router proxy are signalled: on a
 * published Docker port the listener is Docker Desktop's backend, and an SSH
 * tunnel or any other program may hold the port too.
 */
export async function killPortAndWait(
  port: number,
  deps: PortKillDeps,
  timeoutMs = 5_000,
): Promise<boolean> {
  const listeners = await deps.listPids(port);
  const verdicts = await Promise.all(listeners.map(pid => deps.isCcRouter(pid)));
  const pids = listeners.filter((_pid, index) => verdicts[index]);
  if (pids.length === 0) return false;

  for (const pid of pids) deps.kill(pid, "SIGTERM");

  const deadline = deps.now() + timeoutMs;
  const anyAlive = () => pids.some(pid => deps.isAlive(pid));

  while (anyAlive()) {
    if (deps.now() >= deadline) {
      for (const pid of pids) {
        if (deps.isAlive(pid)) deps.kill(pid, "SIGKILL");
      }
      await deps.sleep(POST_KILL_GRACE_MS);
      return !anyAlive();
    }
    await deps.sleep(DEATH_POLL_MS);
  }
  return true;
}

const DEATH_POLL_MS = 200;
const POST_KILL_GRACE_MS = 500;

export interface ListeningPidDeps {
  platform: NodeJS.Platform;
  /** Runs `file args` without a shell and resolves with its stdout. */
  run: (file: string, args: string[]) => Promise<string>;
  /** Never returned: killing by port must not target the caller. */
  selfPid: number;
  /** Linux only: what the last-resort lookup reads under /proc. */
  proc?: ProcFs;
}

/** The few read calls the Linux /proc lookup makes, so tests can fake them. */
export interface ProcFs {
  readFile: (path: string) => Promise<string>;
  readdir: (path: string) => Promise<string[]>;
  readlink: (path: string) => Promise<string>;
}

async function defaultProcFs(): Promise<ProcFs> {
  const fs = await import("fs/promises");
  return {
    readFile: path => fs.readFile(path, "utf8"),
    readdir: path => fs.readdir(path),
    readlink: path => fs.readlink(path),
  };
}

async function runCommand(file: string, args: string[]): Promise<string> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const { stdout } = await promisify(execFile)(file, args, { windowsHide: true });
  return stdout;
}

const defaultListeningPidDeps = (): ListeningPidDeps => ({
  platform: process.platform,
  run: runCommand,
  selfPid: process.pid,
});

/**
 * PIDs that should die when the proxy on `port` is killed by port: the
 * process LISTENING on it, never connected clients. A bare `lsof -ti :port`
 * lists BOTH ends of every connection, which included the stop CLI itself
 * (its health-check fetch leaves a keep-alive socket open) and any live
 * Claude Code / Codex session talking to the proxy; `cc-router stop` then
 * SIGTERMed all of them, itself included (`zsh: terminated`).
 */
export async function listListeningPids(
  port: number,
  deps: ListeningPidDeps = defaultListeningPidDeps(),
): Promise<number[]> {
  let pids: number[] = [];
  if (deps.platform === "win32") {
    // `-p TCP` lists IPv4 only, so the IPv6 loopback listener needs its own
    // call. Each table is best effort: one failing must not hide the other.
    for (const proto of ["TCP", "TCPv6"]) {
      try {
        pids.push(...parseNetstatListeningPids(await deps.run(windowsSystemTool("netstat.exe"), ["-ano", "-p", proto]), port));
      } catch { /* this table is unavailable */ }
    }
  } else {
    try {
      const stdout = await deps.run("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"]);
      const lines = stdout.trim().split("\n").filter(Boolean);
      // Alpine's busybox lsof ignores the flags and lists every open file.
      if (!lines.every(line => /^\d+$/.test(line.trim()))) throw new Error("not a real lsof");
      pids = lines.map(Number);
    } catch {
      // Debian, Alpine and most container images ship without lsof (it also
      // exits 1 when nothing listens). macOS always has it.
      if (deps.platform !== "linux") return [];
      pids = await listLinuxListeningPids(port, deps);
    }
  }
  return [...new Set(pids)]
    .filter(pid => Number.isInteger(pid) && pid > 0)
    // Belt and braces: whatever the listing says, killing by port must
    // never target the process doing the killing.
    .filter(pid => pid !== deps.selfPid);
}

/** Remote-address column of a socket that is listening, not connected. */
const UNCONNECTED_REMOTES = new Set(["0.0.0.0:0", "[::]:0", "*:*"]);

/**
 * PIDs listening on exactly `port` in `netstat -ano -p TCP|TCPv6` output.
 *
 * Read by columns, not by words: the state column is localized ("ABHÖREN" on
 * German Windows, in the OEM code page), so a listener is recognised by its
 * unconnected remote address instead. The port must match exactly; a
 * substring test also matched :34560-:34569.
 */
export function parseNetstatListeningPids(output: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || !/^TCP/i.test(cols[0]!)) continue;
    const local = cols[1]!;
    const remote = cols[2]!;
    if (local.slice(local.lastIndexOf(":") + 1) !== String(port)) continue;
    if (!UNCONNECTED_REMOTES.has(remote)) continue;
    const pid = Number(cols[cols.length - 1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/** Linux without lsof: iproute2's `ss`, else a scan of /proc. */
async function listLinuxListeningPids(port: number, deps: ListeningPidDeps): Promise<number[]> {
  try {
    return parseSsListeningPids(await deps.run("ss", ["-Hltnp", `sport = :${port}`]), port);
  } catch { /* no iproute2 either */ }
  try {
    return await listProcListeningPids(port, deps.proc ?? await defaultProcFs());
  } catch {
    return [];
  }
}

/**
 * PIDs in `ss -Hltnp` output for listeners on exactly `port`. The process
 * column reads `users:(("node",pid=4242,fd=21),...)`; ss leaves it out for
 * sockets of other users it may not inspect.
 */
export function parseSsListeningPids(output: string, port: number): number[] {
  const pids: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    // The local address is the first column that ends in `:<digits>`
    // (the queue columns are bare numbers, the peer ends in `:*`).
    const local = line.trim().split(/\s+/).find(col => /:\d+$/.test(col));
    if (!local || local.slice(local.lastIndexOf(":") + 1) !== String(port)) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) pids.push(Number(match[1]));
  }
  return pids;
}

/** Socket state 0A is TCP_LISTEN in /proc/net/tcp and /proc/net/tcp6. */
const PROC_TCP_LISTEN = "0A";

/** Inodes of LISTEN sockets on exactly `port` in a /proc/net/tcp(6) table. */
export function parseProcNetListenInodes(table: string, port: number): string[] {
  const inodes: string[] = [];
  for (const line of table.split(/\r?\n/)) {
    // sl, local_address, rem_address, st, tx:rx, tr:when, retrnsmt, uid, timeout, inode
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== PROC_TCP_LISTEN) continue;
    const localPort = parseInt(cols[1]!.slice(cols[1]!.lastIndexOf(":") + 1), 16);
    if (localPort !== port || cols[9] === "0" || !/^\d+$/.test(cols[9]!)) continue;
    inodes.push(cols[9]!);
  }
  return inodes;
}

/**
 * Pure-Node last resort: find the LISTEN socket inodes for `port`, then the
 * processes holding one of them as an open fd (`socket:[inode]`). Processes
 * of other users cannot be read and are skipped.
 */
async function listProcListeningPids(port: number, proc: ProcFs): Promise<number[]> {
  const inodes = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      for (const inode of parseProcNetListenInodes(await proc.readFile(table), port)) inodes.add(inode);
    } catch { /* no IPv6 table, or no /proc */ }
  }
  if (inodes.size === 0) return [];

  const pidDirs = (await proc.readdir("/proc")).filter(name => /^\d+$/.test(name));
  const holders = await Promise.all(pidDirs.map(async name => {
    let fds: string[];
    try {
      fds = await proc.readdir(`/proc/${name}/fd`);
    } catch {
      return null; // another user's process, or it just exited
    }
    for (const fd of fds) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(await proc.readlink(`/proc/${name}/fd/${fd}`));
        if (match && inodes.has(match[1]!)) return Number(name);
      } catch { /* fd closed meanwhile */ }
    }
    return null;
  }));
  return holders.filter((pid): pid is number => pid !== null);
}

/** What to type when `stop` could not end the proxy itself. */
export function manualStopHint(port: number, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return `Or stop it manually: netstat -ano -p TCP | findstr :${port}  then  taskkill /PID <pid> /F`;
  }
  const hint = `Or kill manually: kill $(lsof -ti tcp:${port} -sTCP:LISTEN)`;
  // Many Linux systems have no lsof; ss (iproute2) shows the PID as pid=N.
  return platform === "linux" ? `${hint}  (without lsof: ss -ltnp 'sport = :${port}')` : hint;
}

async function killByPort(port: number): Promise<boolean> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  try {
    return await killPortAndWait(port, {
      listPids: listListeningPids,
      isCcRouter: pid => isCcRouterProcess(pid),
      // Windows has no signals: taskkill /F is the only lever, so both the
      // graceful and forced step map onto it.
      kill: (pid, signal) => {
        if (isWindows()) {
          void execFileAsync(windowsSystemTool("taskkill.exe"), ["/PID", String(pid), "/F"]).catch(() => {});
          return;
        }
        try { process.kill(pid, signal); } catch { /* already gone */ }
      },
      isAlive: isProcessAlive,
      sleep,
      now: Date.now,
    });
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
