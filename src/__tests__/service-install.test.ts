import { describe, expect, it, vi } from "vitest";
import { installService, isStartupDisabledValue, stopServiceJob, type ServiceDeps } from "../daemon/service.js";
import type { InstanceRecord } from "../daemon/instance-lock.js";
import type { PidRecord } from "../daemon/pid.js";
import { windowsSystemTool } from "../utils/windows-tools.js";

const REG = windowsSystemTool("reg.exe");

/**
 * Every platform branch of `installService`, with the platform, the file
 * system and every command injected: nothing touches launchd, systemd or the
 * registry of the machine running the tests.
 */
function fakeDeps(platform: ServiceDeps["platform"], overrides: Partial<ServiceDeps> = {}) {
  const events: string[] = [];
  const files = new Map<string, string>();
  const deps: ServiceDeps = {
    platform,
    unitEnv: () => ({
      execPath: platform === "windows" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node",
      cliEntry: platform === "windows"
        ? "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js"
        : "/usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js",
      logPath: "/home/me/.cc-router/cc-router.log",
      home: "/home/me",
      path: "/usr/bin:/bin",
    }),
    exists: path => files.has(path),
    mkdir: () => {},
    writeFile: (path, content) => { events.push(`write ${path}`); files.set(path, content); },
    rotateLog: path => { events.push(`rotate ${path}`); return false; },
    run: async (file, args) => {
      events.push([file, ...args].join(" "));
      // launchd forgets the label at once in this fake.
      if (file === "launchctl" && args[0] === "print") throw new Error("Could not find service");
    },
    launchDaemon: vi.fn(async () => { events.push("launchDaemon"); return true; }),
    readDaemon: () => null,
    findRunningInstance: async () => null,
    isProxyRunning: async () => false,
    stopDaemon: async port => { events.push(`stopDaemon ${port}`); return "stopped"; },
    isStartupDisabled: async () => false,
    uid: "501",
    sleep: async () => {},
    now: () => 0,
    log: () => {},
    ...overrides,
  };
  return { deps, events, files };
}

/** Proxies that already run: `daemon` has a PID file, `holder` the accounts lock. */
function running(options: { daemon?: PidRecord; holder?: { pid: number; port: number }; ports?: number[] }) {
  let { daemon, holder } = options;
  const ports = new Set(options.ports ?? []);
  const lines: string[] = [];
  const stopDaemon = vi.fn(async (port: number) => {
    if (daemon?.port === port) daemon = undefined;
    if (holder?.port === port) holder = undefined;
    ports.delete(port);
    return "stopped" as const;
  });
  const findRunningInstance = vi.fn(async (_accountsFile: string): Promise<InstanceRecord | null> =>
    holder ? { ...holder, startedAt: "2026-12-15T09:00:00.000Z" } : null);
  return {
    lines, stopDaemon, findRunningInstance,
    overrides: {
      readDaemon: () => daemon ?? null,
      findRunningInstance,
      isProxyRunning: async (port: number) => ports.has(port),
      stopDaemon,
      log: (line: string) => { lines.push(line); },
    } satisfies Partial<ServiceDeps>,
  };
}

describe("installService on Windows", () => {
  it("writes the Run key and starts the proxy now instead of waiting for the next login", async () => {
    // It used to only write the Run key; `start` then waited 30 s for a proxy
    // nobody had started and exited 1 on every run until the next login.
    const { deps, events } = fakeDeps("windows");

    await installService({ serverMode: false, port: 4100 }, deps);

    const reg = events.find(e => e.startsWith(`${REG} add`));
    expect(reg).toBeDefined();
    expect(events.indexOf("launchDaemon")).toBeGreaterThan(events.indexOf(reg!));
    expect(deps.launchDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4100, serverMode: false }));
  });

  it("makes the Run key start a hidden background daemon on the same port", async () => {
    const { deps, events } = fakeDeps("windows");

    await installService({ serverMode: true, port: 4100 }, deps);

    const reg = events.find(e => e.startsWith(`${REG} add`))!;
    expect(reg).toContain("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v CC-Router /t REG_SZ /d ");
    // The launcher runs `start --background-service`, which hands off to the
    // detached, windowless daemon and exits: no console window holds the proxy.
    expect(reg).toContain(
      'cmd /c "set HOST=0.0.0.0&& set CC_ROUTER_SERVICE=1&& "C:\\Program Files\\nodejs\\node.exe" '
      + '"C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js" '
      + 'start --background-service --port 4100"',
    );
    expect(reg).not.toContain("--foreground");
    expect(deps.launchDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4100, serverMode: true }));
  });

  it("warns when the entry is switched off in Task Manager instead of reporting success", async () => {
    // Windows then skips the Run key at login, and rewriting the key does not
    // switch it back on.
    const lines: string[] = [];
    const { deps } = fakeDeps("windows", { isStartupDisabled: async () => true, log: line => lines.push(line) });

    await installService({ serverMode: false, port: 4100 }, deps);

    expect(lines.join("\n")).toContain("Task Manager");
    expect(lines.join("\n")).not.toContain("✓ Auto-start");
    expect(deps.launchDaemon).toHaveBeenCalled();
  });

  it("reads the Task Manager switch from the first byte", () => {
    const row = (hex: string) => `\r\nHKEY_CURRENT_USER\\X\r\n    CC-Router    REG_BINARY    ${hex}\r\n\r\n`;
    expect(isStartupDisabledValue(row("030000000000000000000000"))).toBe(true);
    expect(isStartupDisabledValue(row("020000000000000000000000"))).toBe(false);
    expect(isStartupDisabledValue(row("060000000000000000000000"))).toBe(false);
    expect(isStartupDisabledValue("")).toBe(false);
  });

  it("still starts the proxy when the Run key cannot be written", async () => {
    const lines: string[] = [];
    const { deps } = fakeDeps("windows", {
      run: async () => { throw new Error("Access is denied."); },
      log: line => lines.push(line),
    });

    await installService({ serverMode: false, port: 4100 }, deps);

    expect(deps.launchDaemon).toHaveBeenCalled();
    expect(lines.join("\n")).toContain("Access is denied.");
  });
});

describe("installService on macOS", () => {
  it("rotates the log, writes the plist with the port, then bootstraps it", async () => {
    const { deps, events, files } = fakeDeps("macos");

    await installService({ serverMode: false, port: 4100 }, deps);

    const plistPath = [...files.keys()].find(p => p.endsWith("com.cc-router.proxy.plist"))!;
    expect(plistPath).toBeDefined();
    const plist = files.get(plistPath)!;
    expect(plist).toMatch(/<string>--port<\/string>\s*<string>4100<\/string>/);
    expect(events).toEqual([
      "rotate /home/me/.cc-router/cc-router.log",
      `write ${plistPath}`,
      "launchctl print gui/501/com.cc-router.proxy",
      `launchctl bootstrap gui/501 ${plistPath}`,
    ]);
    expect(deps.launchDaemon).not.toHaveBeenCalled();
  });

  it("boots out a previous job before rotating its log", async () => {
    const { deps, events, files } = fakeDeps("macos");
    await installService({ serverMode: false, port: 4100 }, deps);
    events.length = 0;
    expect(files.size).toBe(1);

    await installService({ serverMode: false, port: 4100 }, deps);

    expect(events[0]).toBe("launchctl bootout gui/501/com.cc-router.proxy");
    // `bootout` returns at once; the proxy exits later and logs until then.
    expect(events[1]).toBe("launchctl print gui/501/com.cc-router.proxy");
    expect(events[2]).toBe("rotate /home/me/.cc-router/cc-router.log");
  });
});

describe("installService on Linux", () => {
  it("writes the unit with the port, enables it, and stops the old run before it starts", async () => {
    // `systemctl start` does nothing for a unit that is already active, so a
    // rewritten unit (new port, new CLI path) was never applied.
    const { deps, events, files } = fakeDeps("linux");

    await installService({ serverMode: false, port: 4100 }, deps);

    const unitPath = [...files.keys()].find(p => p.endsWith("cc-router.service"))!;
    expect(files.get(unitPath)).toContain('"start" "--foreground" "--port" "4100"');
    expect(events.slice(1)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable cc-router",
      "systemctl --user stop cc-router",
      "systemctl --user start cc-router",
    ]);
    expect(deps.launchDaemon).not.toHaveBeenCalled();
  });
});

/**
 * `start --autostart` with a background daemon running: the service found
 * the lock taken, exited 0 (so nothing restarts it), and the health check
 * was answered by the old daemon. It reported success, and after a crash of
 * that daemon nothing started the proxy again.
 */
describe.each([
  ["linux", "systemctl --user start cc-router"],
  ["macos", "launchctl bootstrap"],
] as const)("installService with a proxy already running (%s)", (platform, started) => {
  const settings = { serverMode: false, port: 4100 };
  const isStarted = (events: string[]) => events.some(event => event.startsWith(started));

  it("replaces the background daemon, so that the service supervises the proxy", async () => {
    const world = running({ daemon: { pid: 4242, port: 4100 }, holder: { pid: 4242, port: 4100 }, ports: [4100] });
    const { deps, events } = fakeDeps(platform, world.overrides);
    let startedBeforeStop = false;
    world.stopDaemon.mockImplementationOnce(async port => {
      startedBeforeStop = isStarted(events);
      return world.stopDaemon.getMockImplementation()!(port);
    });

    expect(await installService(settings, deps)).toBe(true);

    expect(world.stopDaemon).toHaveBeenCalledExactlyOnceWith(4100);
    expect(startedBeforeStop).toBe(false);
    expect(isStarted(events)).toBe(true);
  });

  it("replaces it on another port too, where it holds the same accounts", async () => {
    const world = running({ daemon: { pid: 4242, port: 3456 }, holder: { pid: 4242, port: 3456 }, ports: [3456] });
    const { deps, events } = fakeDeps(platform, world.overrides);

    expect(await installService(settings, deps)).toBe(true);
    expect(world.stopDaemon).toHaveBeenCalledExactlyOnceWith(3456);
    expect(isStarted(events)).toBe(true);
  });

  it.each([
    ["holds the accounts (a terminal, PM2)", { holder: { pid: 5151, port: 3456 }, ports: [3456] }, "PID 5151"],
    ["answers on the port (a container)", { ports: [4100] }, "port 4100"],
    ["is not the daemon in the PID file", { daemon: { pid: 4242, port: 4200 }, holder: { pid: 5151, port: 4100 } }, "PID 5151"],
  ])("does not touch a proxy that %s, and does not claim success", async (_name, proxies, named) => {
    const world = running(proxies);
    const { deps, events } = fakeDeps(platform, world.overrides);

    expect(await installService(settings, deps)).toBe(false);

    expect(world.stopDaemon).not.toHaveBeenCalled();
    expect(isStarted(events)).toBe(false);
    expect(world.lines.join("\n")).toContain(named);
    expect(world.lines.join("\n")).not.toContain("✓");
  });

  it("notices a second proxy that has the new port once the daemon is gone", async () => {
    const world = running({ daemon: { pid: 4242, port: 3456 }, holder: { pid: 4242, port: 3456 }, ports: [3456, 4100] });
    const { deps, events } = fakeDeps(platform, world.overrides);

    expect(await installService(settings, deps)).toBe(false);
    expect(world.stopDaemon).toHaveBeenCalledExactlyOnceWith(3456);
    expect(isStarted(events)).toBe(false);
  });

  it("puts --accounts and --litellm into the definition and checks that accounts file", async () => {
    const world = running({});
    const { deps, files } = fakeDeps(platform, world.overrides);

    await installService({ ...settings, accountsPath: "/home/me/R&D/work.json", litellmUrl: "http://localhost:4000" }, deps);

    const [definition] = [...files.values()];
    expect(definition).toMatch(platform === "linux"
      ? /"--accounts" "\/home\/me\/R&D\/work\.json" "--litellm" "http:\/\/localhost:4000"/
      : /<string>--accounts<\/string>\s*<string>\/home\/me\/R&amp;D\/work\.json<\/string>\s*<string>--litellm<\/string>\s*<string>http:\/\/localhost:4000<\/string>/);
    expect(world.findRunningInstance).toHaveBeenCalledWith("/home/me/R&D/work.json");
  });
});

describe("installService on Windows with a proxy already running", () => {
  it("keeps a proxy on the same port: the Run key supervises nothing either way", async () => {
    const world = running({ daemon: { pid: 4242, port: 4100 }, holder: { pid: 4242, port: 4100 }, ports: [4100] });
    const { deps } = fakeDeps("windows", world.overrides);

    expect(await installService({ serverMode: false, port: 4100 }, deps)).toBe(true);
    expect(world.stopDaemon).not.toHaveBeenCalled();
  });

  it("moves the daemon to a new port", async () => {
    const world = running({ daemon: { pid: 4242, port: 3456 }, holder: { pid: 4242, port: 3456 }, ports: [3456] });
    const { deps } = fakeDeps("windows", world.overrides);

    expect(await installService({ serverMode: false, port: 4100 }, deps)).toBe(true);
    expect(world.stopDaemon).toHaveBeenCalledExactlyOnceWith(3456);
    expect(deps.launchDaemon).toHaveBeenCalled();
  });

  it("starts with --accounts and --litellm now, and keeps the Run key under its 260 characters", async () => {
    const accountsPath = `C:\\Users\\me\\${"deep\\".repeat(30)}work.json`;
    const { deps, events } = fakeDeps("windows");

    await installService({ serverMode: true, port: 4100, accountsPath, litellmUrl: "http://localhost:4000" }, deps);

    expect(deps.launchDaemon).toHaveBeenCalledWith({ port: 4100, serverMode: true, accountsPath, litellmUrl: "http://localhost:4000" });
    const command = /\/d (.*) \/f$/.exec(events.find(e => e.startsWith(`${REG} add`))!)![1]!;
    expect(command.length).toBeLessThanOrEqual(260);
  });
});

describe("stopServiceJob", () => {
  // `stop` calls it after a SIGKILL. To launchd and systemd that is a failed
  // run, which they answer by starting the proxy again.
  it.each([
    ["linux", "systemctl --user stop cc-router"],
    ["macos", "launchctl bootout gui/501/com.cc-router.proxy"],
  ] as const)("stops the installed service on %s and leaves it installed", async (platform, command) => {
    const { deps, events, files } = fakeDeps(platform, { exists: () => true });

    await stopServiceJob(deps);

    expect(events).toEqual([command]);
    expect(files.size).toBe(0);
  });

  it("does nothing without an installed service, or on Windows", async () => {
    for (const platform of ["linux", "macos", "windows"] as const) {
      const { deps, events } = fakeDeps(platform, platform === "windows" ? { exists: () => true } : {});
      await stopServiceJob(deps);
      expect(events).toEqual([]);
    }
  });
});
