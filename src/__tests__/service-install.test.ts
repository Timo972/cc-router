import { describe, expect, it, vi } from "vitest";
import { installService, isStartupDisabledValue, type ServiceDeps } from "../daemon/service.js";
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
    isStartupDisabled: async () => false,
    uid: "501",
    sleep: async () => {},
    now: () => 0,
    log: () => {},
    ...overrides,
  };
  return { deps, events, files };
}

describe("installService on Windows", () => {
  it("writes the Run key and starts the proxy now instead of waiting for the next login", async () => {
    // It used to only write the Run key; `start` then waited 30 s for a proxy
    // nobody had started and exited 1 on every run until the next login.
    const { deps, events } = fakeDeps("windows");

    await installService(false, 4100, deps);

    const reg = events.find(e => e.startsWith(`${REG} add`));
    expect(reg).toBeDefined();
    expect(events.indexOf("launchDaemon")).toBeGreaterThan(events.indexOf(reg!));
    expect(deps.launchDaemon).toHaveBeenCalledWith({ port: 4100, serverMode: false });
  });

  it("makes the Run key start a hidden background daemon on the same port", async () => {
    const { deps, events } = fakeDeps("windows");

    await installService(true, 4100, deps);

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
    expect(deps.launchDaemon).toHaveBeenCalledWith({ port: 4100, serverMode: true });
  });

  it("warns when the entry is switched off in Task Manager instead of reporting success", async () => {
    // Windows then skips the Run key at login, and rewriting the key does not
    // switch it back on.
    const lines: string[] = [];
    const { deps } = fakeDeps("windows", { isStartupDisabled: async () => true, log: line => lines.push(line) });

    await installService(false, 4100, deps);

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

    await installService(false, 4100, deps);

    expect(deps.launchDaemon).toHaveBeenCalled();
    expect(lines.join("\n")).toContain("Access is denied.");
  });
});

describe("installService on macOS", () => {
  it("rotates the log, writes the plist with the port, then bootstraps it", async () => {
    const { deps, events, files } = fakeDeps("macos");

    await installService(false, 4100, deps);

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
    await installService(false, 4100, deps);
    events.length = 0;
    expect(files.size).toBe(1);

    await installService(false, 4100, deps);

    expect(events[0]).toBe("launchctl bootout gui/501/com.cc-router.proxy");
    expect(events[1]).toBe("rotate /home/me/.cc-router/cc-router.log");
  });
});

describe("installService on Linux", () => {
  it("writes the unit with the port, enables it and restarts it", async () => {
    // `systemctl start` does nothing for a unit that is already active, so a
    // rewritten unit (new port, new CLI path) was never applied.
    const { deps, events, files } = fakeDeps("linux");

    await installService(false, 4100, deps);

    const unitPath = [...files.keys()].find(p => p.endsWith("cc-router.service"))!;
    expect(files.get(unitPath)).toContain('"start" "--foreground" "--port" "4100"');
    expect(events.slice(1)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable cc-router",
      "systemctl --user restart cc-router",
    ]);
    expect(deps.launchDaemon).not.toHaveBeenCalled();
  });
});
