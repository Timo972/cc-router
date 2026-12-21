import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireInstanceLock,
  findRunningInstance,
  holdsInstanceLock,
  instanceLockPath,
  readInstanceRecord,
  readShutdownToken,
  type InstanceLockDeps,
} from "../daemon/instance-lock.js";

let dir: string;
let accountsFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cc-router-lock-"));
  accountsFile = join(dir, "accounts.json");
  writeFileSync(accountsFile, "[]");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function deps(overrides: Partial<InstanceLockDeps> = {}): InstanceLockDeps {
  return {
    pid: 1000,
    now: () => new Date("2026-12-15T10:00:00.000Z"),
    isAlive: () => false,
    isCcRouter: async () => false,
    sleep: async () => {},
    newToken: () => "run-token",
    ...overrides,
  };
}

function writeHolder(record: unknown): void {
  writeFileSync(instanceLockPath(accountsFile), typeof record === "string" ? record : JSON.stringify(record));
}

describe("instance lock", () => {
  it("sits next to the accounts file it guards", () => {
    expect(instanceLockPath(accountsFile)).toBe(join(dir, "accounts.json.lock"));
  });

  it("is taken when nobody holds it, and records pid, port and start time", async () => {
    const result = await acquireInstanceLock(accountsFile, 4100, deps());

    expect(result.acquired).toBe(true);
    expect(readInstanceRecord(instanceLockPath(accountsFile)))
      .toEqual({ pid: 1000, port: 4100, startedAt: "2026-12-15T10:00:00.000Z", shutdownToken: "run-token" });
  });

  it("holds this run's shutdown token for `stop`, next to the port it belongs to", async () => {
    // The proxy checks the secret it started with; after `configure
    // --set-password` the CLI only knows the new one. The token in the
    // owner-only lock lets `stop` still take the graceful path.
    const result = await acquireInstanceLock(accountsFile, 4100, deps());
    if (!result.acquired) throw new Error("not acquired");

    expect(result.lock.shutdownToken).toBe("run-token");
    result.lock.setPort(4200);
    expect(readShutdownToken(accountsFile, 4200)).toBe("run-token");
    // Another port is another proxy: its token is not ours to send.
    expect(readShutdownToken(accountsFile, 4100)).toBeUndefined();
    result.lock.release();
    expect(readShutdownToken(accountsFile, 4200)).toBeUndefined();
  });

  it("refuses a second instance while the first is alive and answering", async () => {
    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
    const isCcRouter = vi.fn(async () => true);

    const result = await acquireInstanceLock(accountsFile, 3456, deps({ isAlive: pid => pid === 2000, isCcRouter }));

    expect(result).toEqual({ acquired: false, holder: { pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" } });
    expect(isCcRouter).toHaveBeenCalledWith(2000, 4100);
    // The holder's lock is left alone.
    expect(readInstanceRecord(instanceLockPath(accountsFile))?.pid).toBe(2000);
  });

  it("reclaims a lock whose process is gone", async () => {
    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });

    const result = await acquireInstanceLock(accountsFile, 3456, deps());

    expect(result.acquired).toBe(true);
    expect(readInstanceRecord(instanceLockPath(accountsFile))?.pid).toBe(1000);
  });

  it("reclaims a lock whose PID now belongs to another program", async () => {
    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });

    const result = await acquireInstanceLock(accountsFile, 3456, deps({ isAlive: () => true, isCcRouter: async () => false }));

    expect(result.acquired).toBe(true);
  });

  it("reclaims its own PID left behind by a previous run (container restart)", async () => {
    writeHolder({ pid: 1, port: 3456, startedAt: "2026-12-14T09:00:00.000Z" });
    const isCcRouter = vi.fn(async () => true);

    const result = await acquireInstanceLock(accountsFile, 3456, deps({ pid: 1, isAlive: () => true, isCcRouter }));

    expect(result.acquired).toBe(true);
    expect(isCcRouter).not.toHaveBeenCalled();
  });

  it("reclaims a lock it cannot parse once it stays unreadable", async () => {
    writeHolder("{garbage");

    const result = await acquireInstanceLock(accountsFile, 3456, deps());

    expect(result.acquired).toBe(true);
  });

  it("guards each accounts file on its own", async () => {
    const other = join(dir, "work.json");
    writeFileSync(other, "[]");

    const first = await acquireInstanceLock(accountsFile, 3456, deps({ pid: 1000 }));
    const second = await acquireInstanceLock(other, 3457, deps({ pid: 2000, isAlive: () => true, isCcRouter: async () => true }));

    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(true);
  });

  it("is released on shutdown, and only by its owner", async () => {
    const result = await acquireInstanceLock(accountsFile, 3456, deps());
    if (!result.acquired) throw new Error("expected the lock");

    // Someone else took over (our lock was judged stale): release must not
    // delete their lock.
    writeHolder({ pid: 3000, port: 3456, startedAt: "2026-12-15T11:00:00.000Z" });
    result.lock.release();
    expect(existsSync(instanceLockPath(accountsFile))).toBe(true);

    writeHolder({ pid: 1000, port: 3456, startedAt: "2026-12-15T10:00:00.000Z" });
    result.lock.release();
    expect(existsSync(instanceLockPath(accountsFile))).toBe(false);
  });

  it("records the port actually bound when started on port 0", async () => {
    const result = await acquireInstanceLock(accountsFile, 0, deps());
    if (!result.acquired) throw new Error("expected the lock");

    result.lock.setPort(51234);

    expect(JSON.parse(readFileSync(instanceLockPath(accountsFile), "utf-8"))).toMatchObject({ pid: 1000, port: 51234 });
  });

  it("starts anyway, with a warning, when the lock cannot be written at all", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await acquireInstanceLock(join(dir, "missing-dir", "accounts.json"), 3456, deps());
      expect(result.acquired).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("holdsInstanceLock", () => {
  // Windows reads the command line through PowerShell, which can take longer
  // than its time limit on a busy machine (right after login). "Could not
  // tell" was taken for "recycled PID": the live lock was removed and a second
  // proxy rotated the same refresh tokens.
  it("asks the recorded port when the command line cannot be read", async () => {
    const answersHealth = vi.fn(async (port: number) => port === 4100);

    expect(await holdsInstanceLock(2000, 4100, { readCommandLine: async () => null, answersHealth })).toBe(true);
    expect(await holdsInstanceLock(2000, 4200, { readCommandLine: async () => null, answersHealth })).toBe(false);
  });

  it("trusts a readable command line over whatever answers on the port", async () => {
    const answersHealth = vi.fn(async () => true);

    expect(await holdsInstanceLock(2000, 4100, { readCommandLine: async () => "notepad.exe", answersHealth })).toBe(false);
    expect(await holdsInstanceLock(2000, 4100, {
      readCommandLine: async () => "node /x/dist/cli/index.js start --foreground", answersHealth,
    })).toBe(true);
    expect(answersHealth).not.toHaveBeenCalled();
  });
});

describe("findRunningInstance", () => {
  it("names the live proxy that holds the accounts file", async () => {
    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });

    expect(await findRunningInstance(accountsFile, deps({ isAlive: () => true, isCcRouter: async () => true })))
      .toEqual({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
  });

  it("ignores a stale lock: dead process, recycled PID, or no lock at all", async () => {
    expect(await findRunningInstance(accountsFile, deps())).toBeNull();

    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
    expect(await findRunningInstance(accountsFile, deps({ isAlive: () => false, isCcRouter: async () => true }))).toBeNull();
    expect(await findRunningInstance(accountsFile, deps({ isAlive: () => true, isCcRouter: async () => false }))).toBeNull();
  });
});
