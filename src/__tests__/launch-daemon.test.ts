import { describe, expect, it, vi } from "vitest";
import type { SpawnOptions } from "node:child_process";
import { launchDaemon, type LaunchDeps } from "../daemon/launcher.js";

function fakeDeps(overrides: Partial<LaunchDeps> = {}) {
  const spawned: Array<{ file: string; args: string[]; options: SpawnOptions }> = [];
  const order: string[] = [];
  const deps: LaunchDeps = {
    isProxyRunning: async () => false,
    findRunningInstance: async () => null,
    ensureConfigDir: () => {},
    rotateLog: path => { order.push(`rotate ${path}`); return false; },
    openLog: path => { order.push(`open ${path}`); return 42; },
    closeLog: () => {},
    spawn: (file, args, options) => {
      spawned.push({ file, args, options });
      return { pid: 4242, unref: () => {} };
    },
    writePid: vi.fn(),
    waitForHealth: async () => true,
    cliEntry: "/stable/cc-router/dist/cli/index.js",
    execPath: "/usr/bin/node",
    env: { PATH: "/usr/bin", CC_ROUTER_SERVICE: "1" },
    logPath: "/home/me/.cc-router/cc-router.log",
    log: () => {},
    ...overrides,
  };
  return { deps, spawned, order };
}

describe("launchDaemon", () => {
  it("starts a hidden, detached proxy that logs to the log file", async () => {
    const { deps, spawned } = fakeDeps();

    expect(await launchDaemon({ port: 4100 }, deps)).toBe(true);

    expect(spawned).toHaveLength(1);
    const [{ file, args, options }] = spawned;
    expect(file).toBe("/usr/bin/node");
    expect(args).toEqual(["/stable/cc-router/dist/cli/index.js", "start", "--foreground", "--port", "4100"]);
    expect(options).toMatchObject({ detached: true, windowsHide: true, stdio: ["ignore", 42, 42] });
    expect(deps.writePid).toHaveBeenCalledWith(4242, 4100);
  });

  it("marks the child as the daemon and never as a supervised service", async () => {
    // Nothing supervises a background daemon. With CC_ROUTER_SERVICE=1 (set by
    // the Windows Run key for the launcher) a self-update restart exits 1 and
    // waits for a service manager that does not exist.
    const { deps, spawned } = fakeDeps();

    await launchDaemon({ port: 4100, serverMode: true }, deps);

    const env = spawned[0]!.options.env!;
    expect(env["CC_ROUTER_DAEMON"]).toBe("1");
    expect(env["CC_ROUTER_SERVICE"]).toBeUndefined();
    expect(env["HOST"]).toBe("0.0.0.0");
    expect(env["PATH"]).toBe("/usr/bin");
  });

  it("rotates a large log before opening it", async () => {
    const { deps, order } = fakeDeps();

    await launchDaemon({ port: 4100 }, deps);

    expect(order).toEqual([
      "rotate /home/me/.cc-router/cc-router.log",
      "open /home/me/.cc-router/cc-router.log",
    ]);
  });

  it("reports success without spawning when the proxy already answers", async () => {
    const { deps, spawned } = fakeDeps({ isProxyRunning: async () => true });

    expect(await launchDaemon({ port: 4100 }, deps)).toBe(true);
    expect(spawned).toEqual([]);
  });

  it("refuses up front when another proxy holds the accounts file on another port", async () => {
    const lines: string[] = [];
    const { deps, spawned } = fakeDeps({
      findRunningInstance: async () => ({ pid: 777, port: 4200, startedAt: "2026-12-15T10:00:00.000Z" }),
      log: line => lines.push(line),
    });

    expect(await launchDaemon({ port: 3456 }, deps)).toBe(false);
    expect(spawned).toEqual([]);
    expect(lines.join("\n")).toContain("port 4200");
  });

  it("reports failure when the child never answers", async () => {
    const { deps } = fakeDeps({ waitForHealth: async () => false });

    expect(await launchDaemon({ port: 4100 }, deps)).toBe(false);
  });
});

describe("launchDaemon for the Windows Run key", () => {
  /**
   * The Run key runs `cmd /c "... start --background-service"`, and its
   * console window stays open while the launcher runs. Nothing waits for the
   * result, and the child checks the accounts lock itself (refusing in the
   * log), so the lock check (PowerShell, up to 5 s) and the 5 s health wait
   * only kept a window on screen at every login.
   */
  it("hands off at once: no lock check and no health wait", async () => {
    const findRunningInstance = vi.fn(async () => null);
    const waitForHealth = vi.fn(async () => true);
    const { deps, spawned } = fakeDeps({ findRunningInstance, waitForHealth });

    expect(await launchDaemon({ port: 4100, quickHandoff: true }, deps)).toBe(true);

    expect(spawned).toHaveLength(1);
    expect(deps.writePid).toHaveBeenCalledWith(4242, 4100);
    expect(findRunningInstance).not.toHaveBeenCalled();
    expect(waitForHealth).not.toHaveBeenCalled();
  });

  it("still leaves a proxy that already answers alone", async () => {
    const { deps, spawned } = fakeDeps({ isProxyRunning: async () => true });

    expect(await launchDaemon({ port: 4100, quickHandoff: true }, deps)).toBe(true);
    expect(spawned).toEqual([]);
  });
});
