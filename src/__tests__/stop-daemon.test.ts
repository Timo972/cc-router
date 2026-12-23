import { describe, expect, it, vi } from "vitest";
import { stopDaemon, type StopDeps } from "../daemon/launcher.js";
import type { InstanceRecord } from "../daemon/instance-lock.js";
import type { PidRecord } from "../daemon/pid.js";
import { SHUTDOWN_BUDGET_MS, type ShutdownReply } from "../daemon/shutdown.js";

const lock = (pid: number, port: number): InstanceRecord =>
  ({ pid, port, startedAt: "2026-12-15T09:00:00.000Z", shutdownToken: "run-token" });

/**
 * A fake process table. `exitsAfterMs` is how long a process takes to exit
 * after it was asked (HTTP or SIGTERM) to stop.
 */
function world(options: {
  record?: PidRecord | null;
  alive?: number[];
  ccRouter?: number[];
  /** Processes whose command line cannot be read. */
  unreadable?: number[];
  holder?: InstanceRecord | null;
  ack?: { pid: number } | null;
  /** The proxy answered 403: it saw a caller that is not on its machine. */
  forbidden?: boolean;
  exitsAfterMs?: number;
  /** Reacts to nothing but SIGKILL. */
  hung?: boolean;
  windows?: boolean;
  immortal?: boolean;
}) {
  const alive = new Set(options.alive ?? []);
  let record = options.record ?? null;
  const stoppingSince = new Map<number, number>();
  let clock = 0;
  const signals: Array<{ pid: number; signal: string }> = [];
  const lines: string[] = [];
  const stop = (pid: number) => { if (!stoppingSince.has(pid)) stoppingSince.set(pid, clock); };

  const deps: StopDeps = {
    readPidRecord: () => record,
    removePid: vi.fn(() => { record = null; }),
    isAlive: pid => {
      if (!alive.has(pid)) return false;
      const since = stoppingSince.get(pid);
      if (since !== undefined && !options.immortal && !options.hung && clock - since >= (options.exitsAfterMs ?? 0)) {
        alive.delete(pid);
        return false;
      }
      return true;
    },
    readHolder: vi.fn((_port: number) => options.holder ?? null),
    identify: vi.fn(async (pid: number) =>
      (options.unreadable ?? []).includes(pid) ? "unknown" as const
      : (options.ccRouter ?? []).includes(pid) ? "cc-router" as const
      : "other" as const),
    requestShutdown: vi.fn(async (): Promise<ShutdownReply> => {
      if (options.ack) {
        stop(options.ack.pid);
        return { status: "accepted", pid: options.ack.pid };
      }
      return { status: options.forbidden ? "forbidden" : "unavailable" };
    }),
    kill: vi.fn((pid: number, signal: NodeJS.Signals) => {
      signals.push({ pid, signal });
      stop(pid);
      if (signal === "SIGKILL" && !options.immortal) alive.delete(pid);
    }),
    signalsAreFinal: options.windows ?? false,
    killByPort: vi.fn(async (): Promise<"stopped" | "not-found"> => "not-found"),
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
    log: line => { lines.push(line); },
    warn: line => { lines.push(line); },
  };
  return { deps, signals, alive, record: () => record, waited: () => clock, output: () => lines.join("\n") };
}

describe("stopDaemon", () => {
  it("asks the proxy to shut down over HTTP and waits for that PID to exit", async () => {
    const w = world({
      record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242],
      holder: lock(4242, 4100), ack: { pid: 4242 }, exitsAfterMs: 600,
    });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");

    expect(w.deps.requestShutdown).toHaveBeenCalledWith(4100, lock(4242, 4100));
    expect(w.waited()).toBeLessThan(1_000); // a normal stop is quick
    expect(w.output()).toBe("");
    expect(w.signals).toEqual([]); // no TerminateProcess on Windows, no SIGTERM
    expect(w.record()).toBeNull();
  });

  it("stops a foreground proxy without a PID file through the same route", async () => {
    const w = world({ alive: [5151], ack: { pid: 5151 }, exitsAfterMs: 200 });

    expect(await stopDaemon(3456, w.deps)).toBe("stopped");
    expect(w.signals).toEqual([]);
    expect(w.deps.killByPort).not.toHaveBeenCalled();
  });

  it("leaves a proxy alone for as long as its own shutdown may take, and says why", async () => {
    // It waits for a token refresh. SIGTERM after 5 s and SIGKILL after 10 s
    // ended it before the rotated token was on disk.
    for (const ccRouter of [[5151], []]) {
      const w = world({
        alive: [5151], ccRouter, unreadable: ccRouter.length ? [] : [5151],
        ack: { pid: 5151 }, exitsAfterMs: SHUTDOWN_BUDGET_MS - 1_000,
      });

      expect(await stopDaemon(3456, w.deps)).toBe("stopped");
      expect(w.signals).toEqual([]);
      expect(w.output()).toContain(`up to ${SHUTDOWN_BUDGET_MS / 1000} s`);
      expect(w.output()).toContain("token refresh");
    }
  });

  it("gives a proxy that only got SIGTERM the same time, because it runs the same shutdown", async () => {
    const w = world({
      record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], ack: null,
      exitsAfterMs: SHUTDOWN_BUDGET_MS - 1_000,
    });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");
    expect(w.signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
    expect(w.output()).toContain("token refresh");
  });

  it("kills the PID the proxy named when it accepted but is still there after its own limit", async () => {
    const w = world({ alive: [5151], ccRouter: [5151], ack: { pid: 5151 }, hung: true });

    expect(await stopDaemon(3456, w.deps)).toBe("killed");
    expect(w.deps.identify).toHaveBeenCalledWith(5151);
    expect(w.signals.map(s => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    // Not a second full wait on top of the first.
    expect(w.waited()).toBeLessThan(SHUTDOWN_BUDGET_MS + 10_000);
  });

  it("never signals a PID the proxy named that is not cc-router on this machine", async () => {
    // A proxy in a container (host networking) names its own PID 1, which on
    // the host is init. The reply is not proof of anything about that number.
    const w = world({ alive: [1], ack: { pid: 1 }, hung: true });

    await stopDaemon(3456, w.deps);

    expect(w.deps.identify).toHaveBeenCalledWith(1);
    expect(w.signals).toEqual([]);
    // Nor does it wait minutes for init to exit.
    expect(w.waited()).toBeLessThan(10_000);
  });

  it("falls back to SIGTERM for a verified PID when the route is unavailable (older proxy)", async () => {
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], ack: null, exitsAfterMs: 400 });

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
    expect(w.deps.identify).toHaveBeenCalledWith(4242);
    expect(w.deps.killByPort).toHaveBeenCalledWith(4100);
  });

  it("drops a PID file whose process is gone and kills by port", async () => {
    const w = world({ record: { pid: 4242 }, alive: [], ack: null });

    await stopDaemon(3456, w.deps);

    expect(w.deps.identify).not.toHaveBeenCalled();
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
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], forbidden: true, exitsAfterMs: 200 });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");
    expect(w.signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
  });

  it("reports what killing by port achieved", async () => {
    const w = world({});
    vi.mocked(w.deps.killByPort).mockResolvedValueOnce("stopped");

    expect(await stopDaemon(3456, w.deps)).toBe("stopped");
    expect(await stopDaemon(3456, w.deps)).toBe("not-found");
  });

  it("does not wait for a proxy of another user, which it may not signal", async () => {
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], ack: null });
    w.deps.kill = () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); };

    expect(await stopDaemon(4100, w.deps)).toBe("failed"); // it used to report "stopped"
    expect(w.waited()).toBe(0);
    expect(w.record()).not.toBeNull();
  });

  it("keeps the PID file when the process survives even SIGKILL", async () => {
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], ccRouter: [4242], ack: null, immortal: true });

    expect(await stopDaemon(4100, w.deps)).toBe("failed");
    expect(w.signals.map(s => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(w.record()).not.toBeNull();
  });
});

/**
 * `start` and `accounts` see the accounts lock and send the user to `stop`,
 * but `stop` only knew what answered on the port or had a PID file.
 */
describe("stopDaemon with a proxy that does not answer", () => {
  it("stops the verified holder of the accounts lock", async () => {
    // Started with --foreground, so there is no PID file; it hangs.
    const w = world({ holder: lock(5151, 4100), alive: [5151], ccRouter: [5151], ack: null, hung: true });

    expect(await stopDaemon(4100, w.deps)).toBe("killed");
    expect(w.signals).toEqual([{ pid: 5151, signal: "SIGTERM" }, { pid: 5151, signal: "SIGKILL" }]);
    expect(w.deps.killByPort).not.toHaveBeenCalled();
  });

  it("does not call it a clean stop on Windows, where SIGTERM saves nothing", async () => {
    const w = world({ holder: lock(5151, 4100), alive: [5151], ccRouter: [5151], ack: null, windows: true });

    expect(await stopDaemon(4100, w.deps)).toBe("killed");
    expect(w.signals).toEqual([{ pid: 5151, signal: "SIGTERM" }]);
  });

  it("never signals a holder whose PID went to another program", async () => {
    const w = world({ holder: lock(5151, 4100), alive: [5151], ccRouter: [], ack: null });

    expect(await stopDaemon(4100, w.deps)).toBe("not-found");
    expect(w.signals).toEqual([]);
  });

  it("never signals a holder it cannot identify, but does not claim that nothing runs", async () => {
    const w = world({ holder: lock(5151, 4100), alive: [5151], unreadable: [5151], ack: null });

    expect(await stopDaemon(4100, w.deps)).toBe("failed");
    expect(w.signals).toEqual([]);
    expect(w.output()).toContain("PID 5151 is probably the proxy, but it could not be identified");
  });

  it("does not stop the background proxy on another port in its place", async () => {
    // The daemon runs with --accounts work.json on 4200. The proxy on 4100
    // does not answer, and the PID file is not about that one.
    const w = world({
      record: { pid: 4242, port: 4200 }, holder: lock(5151, 4100),
      alive: [4242, 5151], ccRouter: [4242, 5151], ack: null,
    });

    expect(await stopDaemon(4100, w.deps)).toBe("stopped");
    expect(w.signals.map(s => s.pid)).toEqual([5151]);
    expect(w.record()).toEqual({ pid: 4242, port: 4200 });
  });

  it("keeps the PID file of a process it could not identify", async () => {
    // PowerShell timed out: that is no proof that the PID was recycled.
    const w = world({ record: { pid: 4242, port: 4100 }, alive: [4242], unreadable: [4242], ack: null });

    expect(await stopDaemon(4100, w.deps)).toBe("failed");
    expect(w.signals).toEqual([]);
    expect(w.record()).not.toBeNull();
  });
});
