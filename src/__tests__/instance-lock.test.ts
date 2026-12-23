import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import {
  acquireInstanceLock,
  findRunningInstance,
  holdsInstanceLock,
  instanceLockPath,
  readInstanceOnPort,
  readInstanceRecord,
  type InstanceLockDeps,
} from "../daemon/instance-lock.js";
import { registerShutdownRoute } from "../daemon/shutdown.js";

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
    isHolder: async () => false,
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
    expect(readInstanceOnPort([accountsFile], 4200)?.shutdownToken).toBe("run-token");
    // Another port is another proxy: its token is not ours to send.
    expect(readInstanceOnPort([accountsFile], 4100)).toBeNull();
    result.lock.release();
    expect(readInstanceOnPort([accountsFile], 4200)).toBeNull();
  });

  it("finds the lock of a proxy that runs with its own accounts file", async () => {
    const work = join(dir, "work.json");
    await acquireInstanceLock(accountsFile, 4100, deps());
    await acquireInstanceLock(work, 4200, deps({ pid: 2000, newToken: () => "work-token" }));

    expect(readInstanceOnPort([accountsFile, work], 4200)).toMatchObject({ pid: 2000, shutdownToken: "work-token" });
  });

  it("records the address of a proxy that does not listen on localhost", async () => {
    const result = await acquireInstanceLock(accountsFile, 4100, deps(), "192.168.1.5");
    if (!result.acquired) throw new Error("not acquired");
    result.lock.setPort(4200);

    expect(readInstanceRecord(instanceLockPath(accountsFile))).toMatchObject({ port: 4200, host: "192.168.1.5" });
  });

  it("refuses a second instance while the first is alive and answering", async () => {
    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
    const isHolder = vi.fn(async () => true);

    const result = await acquireInstanceLock(accountsFile, 3456, deps({ isAlive: pid => pid === 2000, isHolder }));

    expect(result).toEqual({ acquired: false, holder: { pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" } });
    expect(isHolder).toHaveBeenCalledWith({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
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

    const result = await acquireInstanceLock(accountsFile, 3456, deps({ isAlive: () => true, isHolder: async () => false }));

    expect(result.acquired).toBe(true);
  });

  it("reclaims its own PID left behind by a previous run (container restart)", async () => {
    writeHolder({ pid: 1, port: 3456, startedAt: "2026-12-14T09:00:00.000Z" });
    const isHolder = vi.fn(async () => true);

    const result = await acquireInstanceLock(accountsFile, 3456, deps({ pid: 1, isAlive: () => true, isHolder }));

    expect(result.acquired).toBe(true);
    expect(isHolder).not.toHaveBeenCalled();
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
    const second = await acquireInstanceLock(other, 3457, deps({ pid: 2000, isAlive: () => true, isHolder: async () => true }));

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
  const record = { pid: 2000, port: 4100, startedAt: "", shutdownToken: "run-token" };

  // Windows reads the command line through PowerShell, which can take longer
  // than its time limit on a busy machine (right after login), and PM2 hides
  // it. Both were taken for a recycled PID: the live lock was removed and a
  // second proxy rotated the same refresh tokens.
  it.each([
    ["cannot be read", null],
    ["is the one of PM2's wrapper on Windows", "node C:\\npm\\node_modules\\pm2\\lib\\ProcessContainerFork.js start --foreground"],
  ])("asks the recorded address when the command line %s", async (_name, commandLine) => {
    for (const answer of [true, false]) {
      const answersAsHolder = vi.fn(async () => answer);
      expect(await holdsInstanceLock(record, { readCommandLine: async () => commandLine, answersAsHolder })).toBe(answer);
      expect(answersAsHolder).toHaveBeenCalledWith(record);
    }
  });

  it("needs no answer when the command line proves it, so a hung proxy keeps its lock", async () => {
    const answersAsHolder = vi.fn(async () => false);

    expect(await holdsInstanceLock(record, {
      readCommandLine: async () => "node /x/dist/cli/index.js start --foreground", answersAsHolder,
    })).toBe(true);
    expect(answersAsHolder).not.toHaveBeenCalled();
  });

  it("is not convinced by another proxy that answers on the port", async () => {
    // A recycled PID, and a proxy with other accounts on the recorded port.
    // It answers health, but it does not know this lock's token.
    const app = express();
    registerShutdownRoute(app, { onShutdown: () => {}, token: "another-run", pid: 3000 });
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise(resolve => server.once("listening", resolve));
      const { port } = server.address() as AddressInfo;
      const here = { ...record, port, host: "127.0.0.1" };

      expect(await holdsInstanceLock({ ...here })).toBe(false);
      expect(await holdsInstanceLock({ ...here, pid: 3000, shutdownToken: "another-run" })).toBe(true);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }, 20_000);
});

describe("findRunningInstance", () => {
  it("names the live proxy that holds the accounts file", async () => {
    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });

    expect(await findRunningInstance(accountsFile, deps({ isAlive: () => true, isHolder: async () => true })))
      .toEqual({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
  });

  it("ignores a stale lock: dead process, recycled PID, or no lock at all", async () => {
    expect(await findRunningInstance(accountsFile, deps())).toBeNull();

    writeHolder({ pid: 2000, port: 4100, startedAt: "2026-12-15T09:00:00.000Z" });
    expect(await findRunningInstance(accountsFile, deps({ isAlive: () => false, isHolder: async () => true }))).toBeNull();
    expect(await findRunningInstance(accountsFile, deps({ isAlive: () => true, isHolder: async () => false }))).toBeNull();
  });
});
