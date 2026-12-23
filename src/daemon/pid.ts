import { existsSync, readFileSync, writeFileSync, unlinkSync } from "fs";
import { resolve } from "path";
import { PID_PATH, PROXY_PORT } from "../config/paths.js";
import { ensureConfigDir } from "../config/manager.js";

/**
 * Whether this process owns the PID file — i.e. its lifetime is what `cc-router
 * stop` should act on.
 *
 * Both the background daemon (`CC_ROUTER_DAEMON`) and the OS service manager
 * (`CC_ROUTER_SERVICE`, set by the LaunchAgent/systemd unit) qualify. A service
 * instance used to leave no PID file, so `stop` fell through to killing by
 * port, which does not wait for the process to exit. A plain `--foreground` run
 * in a terminal owns nothing: it is the user's to Ctrl+C, and writing its PID
 * would let `stop` target the wrong process.
 */
export function managesPidFile(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["CC_ROUTER_DAEMON"] === "1" || env["CC_ROUTER_SERVICE"] === "1";
}

/**
 * What the PID file says about the managed proxy. `port` is missing in files
 * written before it was recorded (a plain PID number).
 */
export interface PidRecord {
  pid: number;
  port?: number;
  startedAt?: string;
  /** The `--accounts` file, when it is not the default one: `stop` finds the lock next to it. */
  accountsFile?: string;
}

/**
 * Write the PID file as `{ pid, port, startedAt }`. Without the port, `stop`,
 * `status` and `accounts` probed the default port and missed a proxy started
 * with `--port`.
 */
export function writePid(pid: number, port?: number, path: string = PID_PATH, accountsFile?: string): void {
  try {
    if (path === PID_PATH) ensureConfigDir();
    const record: PidRecord = {
      pid,
      ...(port !== undefined ? { port } : {}),
      startedAt: new Date().toISOString(),
      ...(accountsFile !== undefined ? { accountsFile: resolve(accountsFile) } : {}),
    };
    writeFileSync(path, JSON.stringify(record), "utf-8");
  } catch (err) {
    console.warn(`Warning: cannot write PID file ${path}: ${(err as Error).message}`);
    console.warn(`  Daemon is running as PID ${pid} but may not be stoppable via cc-router stop`);
  }
}

const isValidPort = (port: unknown): port is number =>
  Number.isInteger(port) && (port as number) > 0 && (port as number) <= 65_535;

/** Read the PID file, JSON or the older plain number. Null if missing or unreadable. */
export function readPidRecord(path: string = PID_PATH): PidRecord | null {
  let raw: string;
  try {
    if (!existsSync(path)) return null;
    raw = readFileSync(path, "utf-8").trim();
  } catch (err) {
    // File exists but can't be read: likely a permissions issue
    console.warn(`Warning: cannot read PID file ${path}: ${(err as Error).message}`);
    return null;
  }
  if (!raw.startsWith("{")) {
    const pid = parseInt(raw, 10);
    return Number.isNaN(pid) ? null : { pid };
  }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!Number.isInteger(value["pid"]) || (value["pid"] as number) <= 0) return null;
    return {
      pid: value["pid"] as number,
      ...(isValidPort(value["port"]) ? { port: value["port"] } : {}),
      ...(typeof value["startedAt"] === "string" ? { startedAt: value["startedAt"] } : {}),
      ...(typeof value["accountsFile"] === "string" ? { accountsFile: value["accountsFile"] } : {}),
    };
  } catch {
    return null;
  }
}

/** Read PID from file. Returns null if missing or unreadable. */
export function readPid(path: string = PID_PATH): number | null {
  return readPidRecord(path)?.pid ?? null;
}

/** Remove the PID file. */
export function removePid(): void {
  try {
    if (existsSync(PID_PATH)) unlinkSync(PID_PATH);
  } catch (err) {
    console.warn(`Warning: cannot remove PID file ${PID_PATH}: ${(err as Error).message}`);
  }
}

/**
 * Check if a process with the given PID is alive.
 * Uses signal 0 — doesn't actually kill the process, just checks existence.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process — it's dead
    // EPERM = exists but no permission — it's alive
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Read PID and verify the process is actually alive.
 * Cleans up stale PID files where the process has died.
 */
export function getRunningPid(): number | null {
  const pid = readPid();
  if (pid === null) return null;
  if (isProcessAlive(pid)) return pid;
  // Stale PID — process died without cleanup
  removePid();
  return null;
}

/**
 * Double-check: PID is alive AND health endpoint responds.
 * Prevents false positives from recycled PIDs (a different process
 * reusing the same PID number).
 */
export async function isProxyRunning(port = PROXY_PORT): Promise<boolean> {
  const pid = getRunningPid();
  if (pid !== null) {
    // PID exists — verify it's actually cc-router via health endpoint
    try {
      const res = await fetch(`http://localhost:${port}/cc-router/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
  // No PID file — try health endpoint directly (foreground/legacy processes)
  try {
    const res = await fetch(`http://localhost:${port}/cc-router/health`, {
      signal: AbortSignal.timeout(1_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
