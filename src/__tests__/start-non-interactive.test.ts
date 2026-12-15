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
}));

vi.mock("../proxy/server.js", () => ({ startServer: mocks.startServer }));
vi.mock("@inquirer/prompts", () => ({ select: mocks.select, confirm: mocks.confirm, password: mocks.select }));
vi.mock("../daemon/launcher.js", () => ({ launchDaemon: mocks.launchDaemon, waitForHealth: vi.fn() }));
vi.mock("../daemon/service.js", () => ({ installService: vi.fn() }));
vi.mock("../config/manager.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../config/manager.js")>()),
  accountsFileExists: () => true,
  readConfig: () => ({}),
  readConfigStrict: () => ({}),
  writeConfig: mocks.writeConfig,
}));

const { registerStart, canPromptForRunPreferences } = await import("../cli/cmd-start.js");

let stdinIsTTY: boolean | undefined;
let lines: string[];

beforeEach(() => {
  vi.clearAllMocks();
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
