import { describe, expect, it, vi } from "vitest";
import { stopDaemon, type StopDeps } from "../daemon/launcher.js";
import type { PidRecord } from "../daemon/pid.js";
import type { ShutdownReply } from "../daemon/shutdown.js";

/**
 * A fake process table. `exitsAfterPolls` is how many liveness checks a
 * process survives after it was asked (HTTP or SIGTERM) to stop.
 */
function world(options: {
  record?: PidRecord | null;
  alive?: number[];
  ccRouter?: number[];
  ack?: { pid: number } | null;
  /** The proxy answered 403: it saw a caller that is not on its machine. */
  forbidden?: boolean;
  exitsAfterPolls?: number;
  immortal?: boolean;
}) {
  const alive = new Set(options.alive ?? []);
  let record = options.record ?? null;
  let stopping = false;
  let polls = options.exitsAfterPolls ?? 0;
  let clock = 0;
  const signals: Array<{ pid: number; signal: string }> = [];

  const deps: StopDeps = {
    readPidRecord: () => record,
    removePid: vi.fn(() => { record = null; }),
    isAlive: pid => {
      if (!alive.has(pid)) return false;
      if (stopping && !options.immortal) {
        if (polls-- <= 0) { alive.delete(pid); return false; }
      }
      return true;
    },
    isCcRouter: vi.fn(async (pid: number) => (options.ccRouter ?? []).includes(pid)),
    requestShutdown: vi.fn(async (): Promise<ShutdownReply> => {
      if (options.ack) {
        stopping = true;
        return { status: "accepted", pid: options.ack.pid };
      }
      return { status: options.forbidden ? "forbidden" : "unavailable" };
    }),
    kill: vi.fn((pid: number, signal: NodeJS.Signals) => {
      signals.push({ pid, signal });
      stopping = true;
      if (signal === "SIGKILL" && !options.immortal) alive.delete(pid);
    }),
    killByPort: vi.fn(async () => false),
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
    warn: () => {},
  };
  return { deps, signals, alive, record: () => record };
}

describe("stopDaemon", () => {
  it("asks the proxy to shut down over HTTP and waits for that PID to exit", async () => {
    const w = world({
      record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242],
      ack: { pid: 4242 }, exitsAfterPolls: 3,
    });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");

    expect(w.deps.requestShutdown).toHaveBeenCalledWith(4100);
    expect(w.signals).toEqual([]); // no TerminateProcess on Windows, no SIGTERM
    expect(w.record()).toBeNull();
  });

  it("stops a foreground proxy without a PID file through the same route", async () => {
    const w = world({ alive: [5151], ack: { pid: 5151 }, exitsAfterPolls: 1 });

    expect(await stopDaemon(3456, w.deps)).toBe("stopped");
    expect(w.signals).toEqual([]);
    expect(w.deps.killByPort).not.toHaveBeenCalled();
  });

  it("signals the PID the proxy named when it accepted but did not exit in time", async () => {
    const w = world({ alive: [5151], ccRouter: [5151], ack: { pid: 5151 }, exitsAfterPolls: 10_000 });

    expect(await stopDaemon(3456, w.deps)).toBe("stopped");
    expect(w.deps.isCcRouter).toHaveBeenCalledWith(5151);
    expect(w.signals[0]).toEqual({ pid: 5151, signal: "SIGTERM" });
  });

  it("never signals a PID the proxy named that is not cc-router on this machine", async () => {
    // A proxy in a container (host networking) names its own PID 1, which on
    // the host is init. The reply is not proof of anything about that number.
    const w = world({ alive: [1], ack: { pid: 1 }, exitsAfterPolls: 10_000 });

    await stopDaemon(3456, w.deps);

    expect(w.deps.isCcRouter).toHaveBeenCalledWith(1);
    expect(w.signals).toEqual([]);
  });

  it("falls back to SIGTERM for a verified PID when the route is unavailable (older proxy)", async () => {
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], ack: null, exitsAfterPolls: 2 });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");
    expect(w.signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
    expect(w.record()).toBeNull();
  });

  it("never signals a recycled PID: the PID file is dropped as stale", async () => {
    // The daemon died without cleanup and the OS gave its PID to another
    // program. The old code only checked that the PID was alive, then killed it.
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [], ack: null });

    await stopDaemon(4100, w.deps);

    expect(w.signals).toEqual([]);
    expect(w.deps.removePid).toHaveBeenCalled();
    expect(w.deps.isCcRouter).toHaveBeenCalledWith(4242);
    expect(w.deps.killByPort).toHaveBeenCalledWith(4100);
  });

  it("drops a PID file whose process is gone and kills by port", async () => {
    const w = world({ record: { pid: 4242 }, alive: [], ack: null });

    await stopDaemon(3456, w.deps);

    expect(w.deps.isCcRouter).not.toHaveBeenCalled();
    expect(w.deps.removePid).toHaveBeenCalled();
    expect(w.deps.killByPort).toHaveBeenCalledWith(3456);
    expect(w.signals).toEqual([]);
  });

  it("never kills by port after the proxy refused a local shutdown (403)", async () => {
    // Compose stack: health answers through the published port, but the
    // container sees the Docker gateway, not loopback. Killing by port would
    // hit Docker Desktop's port forwarder on the host.
    const w = world({ forbidden: true });

    expect(await stopDaemon(3456, w.deps)).toBe("refused");
    expect(w.deps.killByPort).not.toHaveBeenCalled();
    expect(w.signals).toEqual([]);
  });

  it("still signals a verified PID from the PID file after a 403", async () => {
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], forbidden: true, exitsAfterPolls: 1 });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");
    expect(w.signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
  });

  it("reports what killing by port achieved", async () => {
    const w = world({});
    vi.mocked(w.deps.killByPort).mockResolvedValueOnce(true);

    expect(await stopDaemon(3456, w.deps)).toBe("stopped");
    expect(await stopDaemon(3456, w.deps)).toBe("failed");
  });

  it("keeps the PID file when the process survives even SIGKILL", async () => {
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], ack: null, immortal: true });

    expect(await stopDaemon(4100, w.deps)).toBe("failed");
    expect(w.signals.map(s => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(w.record()).not.toBeNull();
  });
});
