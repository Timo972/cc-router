import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import type { RunPreferences } from "../config/manager.js";

/**
 * With the saved mode "background" nothing starts the proxy after a reboot,
 * and `start` never said so. `stop` ends up there too: removing auto-start
 * switches the mode, and the next `start` silently stays without it.
 */
const mocks = vi.hoisted(() => ({
  config: {} as { runPreferences?: unknown },
  installed: false,
  installService: vi.fn(async (_settings: unknown) => true),
  uninstallService: vi.fn(async () => {}),
  launchDaemon: vi.fn(async (_opts?: unknown) => true),
  writeConfig: vi.fn((_cfg: unknown) => {}),
}));

vi.mock("../daemon/launcher.js", () => ({
  launchDaemon: mocks.launchDaemon,
  waitForHealth: async () => true,
  stopDaemon: async () => "stopped",
  manualStopHint: () => "",
}));
vi.mock("../daemon/pid.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../daemon/pid.js")>()),
  isProxyRunning: async () => true,
}));
vi.mock("../daemon/service.js", () => ({
  installService: mocks.installService,
  stopServiceJob: async () => {},
  uninstallService: mocks.uninstallService,
  isServiceInstalled: () => mocks.installed,
}));
vi.mock("../utils/claude-config.js", () => ({
  writeClaudeSettings: vi.fn(),
  removeClaudeSettings: vi.fn(),
  readClaudeProxySettings: () => ({}),
}));
vi.mock("../utils/codex-config.js", () => ({
  readCodexRouterConfig: () => ({ configured: false, path: "" }),
  removeCodexRouterConfig: () => {},
}));
vi.mock("../config/manager.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../config/manager.js")>()),
  accountsFileExists: () => true,
  readConfig: () => mocks.config,
  readConfigStrict: () => mocks.config,
  writeConfig: mocks.writeConfig,
}));

const { registerStart } = await import("../cli/cmd-start.js");
const { registerStop } = await import("../cli/cmd-stop.js");

const prefs = (mode: RunPreferences["mode"]): RunPreferences =>
  ({ mode, serverMode: false, port: 3456, configureClaudeCode: false });
let lines: string[];

async function run(...args: string[]): Promise<string> {
  const program = new Command();
  registerStart(program);
  registerStop(program);
  await program.parseAsync(args, { from: "user" });
  return lines.join("\n");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config = {};
  mocks.installed = false;
  for (const name of ["PORT", "ACCOUNTS_PATH", "LITELLM_URL"]) vi.stubEnv(name, undefined);
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line?: unknown) => { lines.push(String(line)); });
});
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("cc-router start --autostart", () => {
  it("switches saved background preferences to the service and installs it", async () => {
    mocks.config = { runPreferences: prefs("background") };

    await run("start", "--autostart", "--port", "4100");

    expect(mocks.installService).toHaveBeenCalledWith({ serverMode: false, port: 4100 });
    expect(mocks.launchDaemon).not.toHaveBeenCalled();
    expect(mocks.writeConfig).toHaveBeenCalledWith({ runPreferences: { ...prefs("service"), port: 4100 } });
  });

  it("works without a terminal and without saved preferences", async () => {
    await run("start", "--autostart", "--port", "4100");

    expect(mocks.installService).toHaveBeenCalledWith({ serverMode: false, port: 4100 });
    // Nobody was asked, so Claude Code's settings are left alone.
    expect(mocks.config.runPreferences).toMatchObject({ mode: "service", configureClaudeCode: false });
  });
});

/**
 * Every `start` in service mode rewrites the service definition. It left out
 * --accounts and --litellm, and a plain `start` later moved the service back
 * to the default port.
 */
describe("cc-router start in service mode", () => {
  const work = resolve("work.json");
  const settings = { serverMode: false, port: 4100, accountsPath: work, litellmUrl: "http://localhost:4000" };

  it("passes --accounts (absolute) and --litellm on, and uses all of them again next time", async () => {
    mocks.config = { runPreferences: prefs("service") };

    await run("start", "--port", "4100", "--accounts", "work.json", "--litellm", "http://localhost:4000");
    expect(mocks.installService).toHaveBeenLastCalledWith(settings);

    const output = await run("start");
    expect(mocks.installService).toHaveBeenCalledTimes(2);
    expect(mocks.installService).toHaveBeenLastCalledWith(settings);
    expect(output).toContain(`port 4100, accounts ${work}, LiteLLM http://localhost:4000`);
    expect(output).toContain("--reconfigure");
  });

  it("lets a typed value replace a saved one, the default included", async () => {
    mocks.config = { runPreferences: { ...prefs("service"), port: 4100, accountsPath: work } };

    await run("start", "--port", "3456");

    expect(mocks.installService).toHaveBeenLastCalledWith({ serverMode: false, port: 3456, accountsPath: work });
    expect(mocks.config.runPreferences).toMatchObject({ port: 3456, accountsPath: work });
  });

  it("writes nothing when nothing changed", async () => {
    mocks.config = { runPreferences: prefs("service") };

    expect(await run("start")).not.toContain("Saved settings");
    expect(mocks.writeConfig).not.toHaveBeenCalled();
  });

  it("exits 1 when another proxy keeps the service from starting", async () => {
    // Its health check answers, which used to count as success.
    mocks.config = { runPreferences: prefs("service") };
    mocks.installService.mockResolvedValueOnce(false);

    expect(await run("start")).not.toContain("✓");
    expect(process.exitCode).toBe(1);
  });
});

describe("cc-router start (background) and auto-start", () => {
  it("says that the proxy will not come back after a reboot, and how to change that", async () => {
    mocks.config = { runPreferences: prefs("background") };

    expect(await run("start")).toContain("cc-router start --autostart");
    expect(mocks.installService).not.toHaveBeenCalled();
  });

  it("says nothing when auto-start is installed", async () => {
    mocks.config = { runPreferences: prefs("background") };
    mocks.installed = true;

    expect(await run("start")).not.toContain("--autostart");
  });
});

describe("cc-router stop --full", () => {
  it("names the command that turns auto-start back on", async () => {
    mocks.config = { runPreferences: prefs("service") };
    mocks.installed = true;

    const output = await run("stop", "--full");

    expect(mocks.uninstallService).toHaveBeenCalled();
    expect(mocks.config.runPreferences).toMatchObject({ mode: "background" });
    expect(output).toContain("cc-router start --autostart");
  });
});
