import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * On first run `start` asked how to run the proxy. Without a terminal on
 * stdin (Docker's `CMD ["start"]`, CI, scripts) that prompt cannot be
 * answered and the start failed. It now runs in the foreground with defaults
 * and says so in one line, without saving a choice.
 */
const mocks = vi.hoisted(() => ({
  startServer: vi.fn(async (_opts?: unknown) => {}),
  select: vi.fn(async () => { throw new Error("prompted without a terminal"); }),
  confirm: vi.fn(async () => { throw new Error("prompted without a terminal"); }),
  writeConfig: vi.fn(),
  launchDaemon: vi.fn(async () => true),
  accountsFileExists: vi.fn(() => true),
}));

vi.mock("../proxy/server.js", () => ({ startServer: mocks.startServer }));
vi.mock("@inquirer/prompts", () => ({ select: mocks.select, confirm: mocks.confirm, password: mocks.select }));
vi.mock("../daemon/launcher.js", () => ({ launchDaemon: mocks.launchDaemon, waitForHealth: vi.fn() }));
vi.mock("../daemon/service.js", () => ({ installService: vi.fn(), isServiceInstalled: () => true }));
vi.mock("../config/manager.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../config/manager.js")>()),
  accountsFileExists: mocks.accountsFileExists,
  readConfig: () => ({}),
  readConfigStrict: () => ({}),
  writeConfig: mocks.writeConfig,
}));

const { registerStart, canPromptForRunPreferences } = await import("../cli/cmd-start.js");

let stdinIsTTY: boolean | undefined;
let lines: string[];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accountsFileExists.mockReturnValue(true);
  stdinIsTTY = process.stdin.isTTY;
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
});
afterEach(() => {
  process.stdin.isTTY = stdinIsTTY as true;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("canPromptForRunPreferences", () => {
  it("asks only when stdin is a terminal", () => {
    expect(canPromptForRunPreferences(true)).toBe(true);
    expect(canPromptForRunPreferences(false)).toBe(false);
    expect(canPromptForRunPreferences(undefined)).toBe(false);
  });
});

describe("first start without a terminal", () => {
  it("runs in the foreground with defaults instead of prompting", async () => {
    process.stdin.isTTY = false as true;
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start", "--port", "4100"], { from: "user" });

    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.startServer).toHaveBeenCalledWith(expect.objectContaining({ port: 4100 }));
    expect(mocks.launchDaemon).not.toHaveBeenCalled();
    // Nothing is saved: a later start in a terminal still asks.
    expect(mocks.writeConfig).not.toHaveBeenCalled();
    const notice = lines.filter(line => line.includes("foreground"));
    expect(notice).toHaveLength(1);
  });

  it("does the same for --reconfigure, which would otherwise prompt", async () => {
    process.stdin.isTTY = false as true;
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start", "--reconfigure"], { from: "user" });

    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.startServer).toHaveBeenCalled();
  });
});

describe("start without accounts and without a terminal", () => {
  /**
   * A container started before `cc-router setup` ran: "Run the setup wizard
   * now?" hit the closed stdin, printed "Cancelled." and exited 130, and
   * `restart: unless-stopped` looped on it without saying what was missing.
   */
  it("says how to add accounts and exits 1 instead of prompting", async () => {
    process.stdin.isTTY = false as true;
    mocks.accountsFileExists.mockReturnValue(false);
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start"], { from: "user" });

    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.startServer).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("No accounts configured");
    expect(text).toContain("cc-router setup");
    expect(text).toContain("on the host");
  });
});

describe("start --background-service (the Windows Run key)", () => {
  it("hands off to the daemon without waiting, so the login console closes at once", async () => {
    const program = new Command();
    registerStart(program);

    await program.parseAsync(["start", "--background-service", "--port", "4100"], { from: "user" });

    expect(mocks.launchDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4100, quickHandoff: true }));
    expect(mocks.startServer).not.toHaveBeenCalled();
  });
});
