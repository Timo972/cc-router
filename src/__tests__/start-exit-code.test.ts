import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `cc-router start && claude` must not go on when the background proxy did
 * not come up: a busy port made launchDaemon return false while start still
 * exited 0.
 */
const mocks = vi.hoisted(() => ({
  launchDaemon: vi.fn(async (_opts?: unknown) => false),
}));

vi.mock("../daemon/launcher.js", () => ({
  launchDaemon: mocks.launchDaemon,
  waitForHealth: vi.fn(async () => true),
}));
vi.mock("../daemon/service.js", () => ({ installService: vi.fn(async () => true), isServiceInstalled: () => true }));
vi.mock("../utils/claude-config.js", () => ({
  writeClaudeSettings: vi.fn(),
  readClaudeProxySettings: () => ({ baseUrl: "http://localhost:3456" }),
}));
const { runPreferences } = vi.hoisted(() => ({
  runPreferences: { mode: "background", serverMode: false, port: 3456, configureClaudeCode: false } as Record<string, unknown>,
}));
vi.mock("../config/manager.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../config/manager.js")>()),
  accountsFileExists: () => true,
  readConfig: () => ({ runPreferences }),
  readConfigStrict: () => ({ runPreferences }),
  writeConfig: vi.fn(),
}));

const { registerStart } = await import("../cli/cmd-start.js");

beforeEach(() => {
  mocks.launchDaemon.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("cc-router start (background)", () => {
  it("exits non-zero when the daemon did not come up", async () => {
    mocks.launchDaemon.mockResolvedValueOnce(false);
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start", "--port", "4100"], { from: "user" });

    expect(mocks.launchDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4100 }));
    expect(process.exitCode).toBe(1);
  });

  it("exits 0 when the daemon is up", async () => {
    mocks.launchDaemon.mockResolvedValueOnce(true);
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start"], { from: "user" });

    expect(process.exitCode).toBeUndefined();
  });
});

describe("cc-router start --background-service (Windows Run key)", () => {
  it("hands off to the background daemon on the given port and exits", async () => {
    mocks.launchDaemon.mockResolvedValueOnce(true);
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start", "--background-service", "--port", "4100"], { from: "user" });

    expect(mocks.launchDaemon).toHaveBeenCalledTimes(1);
    // quickHandoff: the Run key launcher returns at once instead of waiting for health.
    expect(mocks.launchDaemon).toHaveBeenCalledWith({ port: 4100, accountsPath: undefined, quickHandoff: true });
    expect(process.exitCode).toBeUndefined();
  });

  it("takes --accounts and --litellm from the saved preferences: the Run key has no room for them", async () => {
    Object.assign(runPreferences, { accountsPath: "D:\\work.json", litellmUrl: "http://localhost:4000" });
    try {
      mocks.launchDaemon.mockResolvedValueOnce(true);
      const program = new Command();
      registerStart(program);

      await program.parseAsync(["start", "--background-service", "--port", "4100"], { from: "user" });

      expect(mocks.launchDaemon).toHaveBeenCalledWith({
        port: 4100, accountsPath: "D:\\work.json", litellmUrl: "http://localhost:4000", quickHandoff: true,
      });
    } finally {
      delete runPreferences["accountsPath"];
      delete runPreferences["litellmUrl"];
    }
  });

  it("exits non-zero when the daemon did not come up", async () => {
    mocks.launchDaemon.mockResolvedValueOnce(false);
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start", "--background-service", "--port", "4100"], { from: "user" });

    expect(process.exitCode).toBe(1);
  });

  it("is not advertised in --help", () => {
    const program = new Command();
    registerStart(program);
    const help = program.commands.find(c => c.name() === "start")!.helpInformation();

    expect(help).not.toContain("--background-service");
  });
});
