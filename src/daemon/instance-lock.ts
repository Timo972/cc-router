import { readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { isProcessAlive } from "./pid.js";
import { isProxyCommandLine, readCommandLine } from "./process-identity.js";
import { confirmsIdentity, createShutdownToken } from "./shutdown.js";

/**
 * One proxy per accounts file.
 *
 * Two proxies on the same accounts.json both run the refresh loop: each
 * rotates the same refresh tokens, so one of them always holds a token the
 * other already burned, and accounts break. The usage-store lock only warns,
 * so nothing used to stop a second `start` (for example after `start --port`
 * was forgotten by `stop`). The lock sits next to the accounts file, so a
 * proxy started with `--accounts other.json` is not affected.
 */

export interface InstanceRecord {
  pid: number;
  port: number;
  /** The proxy's HOST, when it is set: `stop` has to connect there. */
  host?: string;
  startedAt: string;
  /**
   * This run's shutdown token (see SHUTDOWN_TOKEN_HEADER). The lock file is
   * created owner-only (0600), so only this user's `stop` can read it.
   */
  shutdownToken?: string;
}

export interface InstanceLock {
  readonly path: string;
  /** The token the shutdown route accepts from `stop` during this run. */
  readonly shutdownToken: string;
  /** Record the port actually bound (it differs when started on port 0). */
  setPort(port: number): void;
  /** Remove the lock if this process still owns it. Safe to call twice. */
  release(): void;
}

export type InstanceLockResult =
  | { acquired: true; lock: InstanceLock }
  /** `holder` is null when another process is creating the lock right now. */
  | { acquired: false; holder: InstanceRecord | null };

export interface InstanceLockDeps {
  pid: number;
  now: () => Date;
  isAlive: (pid: number) => boolean;
  /** Is the live process `record.pid` the proxy that wrote `record`? */
  isHolder: (record: InstanceRecord) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  newToken: () => string;
}

const defaultDeps = (): InstanceLockDeps => ({
  pid: process.pid,
  now: () => new Date(),
  isAlive: isProcessAlive,
  isHolder: record => holdsInstanceLock(record),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  newToken: createShutdownToken,
});

/** Does the proxy at the recorded address know the lock's token and run as its PID? */
async function answersAsHolder(record: InstanceRecord): Promise<boolean> {
  return record.shutdownToken !== undefined && confirmsIdentity(record, record.shutdownToken, record.pid);
}

/**
 * Whether the live process `record.pid` is the proxy that wrote `record`.
 *
 * The command line proves it at once. It cannot disprove it: it may be
 * unreadable (on Windows the lookup starts PowerShell, which can exceed its
 * time limit on a busy machine, for example right after login), or hidden by
 * a wrapper such as PM2's. Taking such a holder for a recycled PID removed a
 * live lock and let a second proxy rotate the same tokens. So the process at
 * the recorded address is asked next, and counts when it knows this lock's
 * token: only the proxy that wrote the lock does.
 */
export async function holdsInstanceLock(
  record: InstanceRecord,
  deps: {
    readCommandLine: (pid: number) => Promise<string | null>;
    answersAsHolder: (record: InstanceRecord) => Promise<boolean>;
  } = { readCommandLine: id => readCommandLine(id), answersAsHolder },
): Promise<boolean> {
  const commandLine = await deps.readCommandLine(record.pid);
  if (commandLine !== null && isProxyCommandLine(commandLine)) return true;
  return deps.answersAsHolder(record);
}

/** Where the lock for `accountsFile` lives. */
export function instanceLockPath(accountsFile: string): string {
  return `${accountsFile}.lock`;
}

function parseRecord(raw: string): InstanceRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<InstanceRecord>;
    if (!Number.isInteger(value.pid) || (value.pid as number) <= 0) return null;
    if (!Number.isInteger(value.port) || (value.port as number) < 0 || (value.port as number) > 65_535) return null;
    return {
      pid: value.pid as number,
      port: value.port as number,
      ...(typeof value.host === "string" && value.host ? { host: value.host } : {}),
      startedAt: String(value.startedAt ?? ""),
      ...(typeof value.shutdownToken === "string" && value.shutdownToken ? { shutdownToken: value.shutdownToken } : {}),
    };
  } catch {
    return null;
  }
}

function readRaw(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/** The record in a lock file, or null when there is none or it is unreadable. */
export function readInstanceRecord(path: string): InstanceRecord | null {
  const raw = readRaw(path);
  return raw === null ? null : parseRecord(raw);
}

/**
 * The lock of the proxy on `port`, if it is one of `accountsFiles`' locks. A
 * lock that names another port belongs to another proxy: its token must not be
 * sent to `port`, nor its PID signalled for it.
 */
export function readInstanceOnPort(accountsFiles: string[], port: number): InstanceRecord | null {
  for (const accountsFile of accountsFiles) {
    const record = readInstanceRecord(instanceLockPath(accountsFile));
    if (record?.port === port) return record;
  }
  return null;
}

/**
 * The proxy that holds `accountsFile`'s lock, if it is alive and really
 * cc-router. Lets `start` say "already running on port N" up front instead
 * of spawning a daemon that only refuses inside the log.
 */
export async function findRunningInstance(
  accountsFile: string,
  deps: Pick<InstanceLockDeps, "pid" | "isAlive" | "isHolder"> = defaultDeps(),
): Promise<InstanceRecord | null> {
  const holder = readInstanceRecord(instanceLockPath(accountsFile));
  if (holder === null || holder.pid === deps.pid || !deps.isAlive(holder.pid)) return null;
  return await deps.isHolder(holder) ? holder : null;
}

/** How often a contested lock is re-examined before giving up. */
const ACQUIRE_ATTEMPTS = 3;
/** A lock that does not parse may be mid-write: look once more after this. */
const UNREADABLE_RECHECK_MS = 200;

export async function acquireInstanceLock(
  accountsFile: string,
  port: number,
  deps: InstanceLockDeps = defaultDeps(),
  host?: string,
): Promise<InstanceLockResult> {
  const path = instanceLockPath(accountsFile);
  const shutdownToken = deps.newToken();
  const record: InstanceRecord = {
    pid: deps.pid,
    port,
    ...(host ? { host } : {}),
    startedAt: deps.now().toISOString(),
    shutdownToken,
  };
  let holder: InstanceRecord | null = null;

  for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt++) {
    try {
      writeFileSync(path, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      return { acquired: true, lock: ownedLock(path, record, shutdownToken) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        // Fail open: a directory we cannot write to must not keep the proxy
        // down. The refresh loop will report its own write errors.
        console.warn(`Warning: cannot create the instance lock ${path}: ${(err as Error).message}`);
        console.warn("  A second cc-router on the same accounts file would not be detected.");
        return { acquired: true, lock: { path, shutdownToken, setPort: () => {}, release: () => {} } };
      }
    }

    let raw = readRaw(path);
    if (raw === null) continue; // released between our create and our read
    holder = parseRecord(raw);
    if (holder === null) {
      await deps.sleep(UNREADABLE_RECHECK_MS);
      raw = readRaw(path);
      if (raw === null) continue;
      holder = parseRecord(raw);
    }

    // Our own PID in the lock is a leftover of an earlier run that had the
    // same PID (PID 1 in a restarted container): it cannot be alive.
    if (holder !== null && holder.pid !== deps.pid && deps.isAlive(holder.pid)
      && await deps.isHolder(holder)) {
      return { acquired: false, holder };
    }

    // Stale. Remove it only if it is still the file we judged, so a lock
    // another starter created in the meantime survives.
    if (readRaw(path) === raw) {
      try { unlinkSync(path); } catch { /* already gone */ }
    }
  }
  return { acquired: false, holder };
}

function ownedLock(path: string, record: InstanceRecord, shutdownToken: string): InstanceLock {
  const ownsIt = (): boolean => readInstanceRecord(path)?.pid === record.pid;
  return {
    path,
    shutdownToken,
    setPort(port: number): void {
      if (!ownsIt()) return;
      record.port = port;
      // Replace, not rewrite in place: a reader must never see a half-written
      // file. Windows can refuse the rename while a reader has the file open.
      const temp = `${path}.${record.pid}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
        renameSync(temp, path);
      } catch {
        try { unlinkSync(temp); } catch { /* not created */ }
        try { writeFileSync(path, JSON.stringify(record), { mode: 0o600 }); } catch { /* best effort */ }
      }
    },
    release(): void {
      if (!ownsIt()) return;
      try { unlinkSync(path); } catch { /* already gone */ }
    },
  };
}
