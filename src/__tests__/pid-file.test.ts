import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readPid, readPidRecord, writePid } from "../daemon/pid.js";
import { resolveProxyPort } from "../daemon/proxy-port.js";

let dir: string;
let pidPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cc-router-pid-"));
  pidPath = join(dir, "cc-router.pid");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("PID file", () => {
  it("records the port next to the PID", () => {
    writePid(4242, 4100, pidPath);

    const raw = JSON.parse(readFileSync(pidPath, "utf-8")) as Record<string, unknown>;
    expect(raw["pid"]).toBe(4242);
    expect(raw["port"]).toBe(4100);
    expect(typeof raw["startedAt"]).toBe("string");
    expect(readPidRecord(pidPath)).toMatchObject({ pid: 4242, port: 4100 });
    expect(readPid(pidPath)).toBe(4242);
  });

  it("records a custom accounts file as an absolute path, so stop finds its lock", () => {
    writePid(4242, 4100, pidPath, "work.json");
    expect(readPidRecord(pidPath)?.accountsFile).toBe(resolve("work.json"));
  });

  it("still reads the plain-number file older versions wrote", () => {
    // A daemon started by the previous release keeps its file until it stops;
    // `stop` after an upgrade must still find it.
    writeFileSync(pidPath, "31337\n", "utf-8");

    expect(readPidRecord(pidPath)).toEqual({ pid: 31337 });
    expect(readPid(pidPath)).toBe(31337);
  });

  it("treats a missing or garbled file as no PID", () => {
    expect(readPidRecord(pidPath)).toBeNull();
    writeFileSync(pidPath, "{not json", "utf-8");
    expect(readPidRecord(pidPath)).toBeNull();
    writeFileSync(pidPath, JSON.stringify({ pid: "abc", port: 1 }), "utf-8");
    expect(readPidRecord(pidPath)).toBeNull();
  });

  it("drops a port that cannot be a TCP port", () => {
    writeFileSync(pidPath, JSON.stringify({ pid: 7, port: 70_000 }), "utf-8");
    expect(readPidRecord(pidPath)).toEqual({ pid: 7 });
  });
});

describe("resolveProxyPort", () => {
  const alive = new Set<number>();
  const deps = (overrides: Partial<Parameters<typeof resolveProxyPort>[0]> = {}) => ({
    readPidRecord: () => readPidRecord(pidPath),
    readInstanceRecord: () => null,
    isAlive: (pid: number) => alive.has(pid),
    fallback: 3456,
    ...overrides,
  });

  beforeEach(() => { alive.clear(); });

  it("uses the port the running daemon recorded", () => {
    writePid(4242, 4100, pidPath);
    alive.add(4242);

    expect(resolveProxyPort(deps())).toBe(4100);
  });

  it("falls back to the default when the recorded process is gone", () => {
    writePid(4242, 4100, pidPath);

    expect(resolveProxyPort(deps())).toBe(3456);
  });

  it("falls back to the default for an old PID file without a port", () => {
    writeFileSync(pidPath, "4242", "utf-8");
    alive.add(4242);

    expect(resolveProxyPort(deps())).toBe(3456);
  });

  it("uses the instance lock when no daemon PID file names a port", () => {
    // A plain `start --foreground --port 4200` owns no PID file, but it does
    // hold the accounts-file lock, which records its port.
    alive.add(5151);
    const port = resolveProxyPort(deps({
      readInstanceRecord: () => ({ pid: 5151, port: 4200, startedAt: "2026-12-15T00:00:00.000Z" }),
    }));

    expect(port).toBe(4200);
  });

  it("prefers the instance lock over a PID file when both are alive", () => {
    // The lock is taken by the proxy itself and names the port it listens on.
    // A PID file can be left behind by an older daemon whose PID now belongs
    // to another live process, and would send the CLI to the wrong port.
    writePid(4242, 4100, pidPath);
    alive.add(4242);
    alive.add(5151);
    const port = resolveProxyPort(deps({
      readInstanceRecord: () => ({ pid: 5151, port: 4200, startedAt: "2026-12-15T00:00:00.000Z" }),
    }));

    expect(port).toBe(4200);
  });

  it("ignores an instance lock whose process is gone", () => {
    const port = resolveProxyPort(deps({
      readInstanceRecord: () => ({ pid: 5151, port: 4200, startedAt: "2026-12-15T00:00:00.000Z" }),
    }));

    expect(port).toBe(3456);
  });
});
