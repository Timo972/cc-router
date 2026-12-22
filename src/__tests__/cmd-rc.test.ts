import { EventEmitter } from "node:events";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompts = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@inquirer/prompts", () => prompts);

const settings = vi.hoisted(() => ({
  readClaudeProxySettings: vi.fn((): { baseUrl?: string; model?: string } => ({})),
  writeClaudeSettings: vi.fn(),
  removeClaudeSettings: vi.fn(),
}));
vi.mock("../utils/claude-config.js", () => settings);

import { buildRcArgs, registerRc } from "../cli/cmd-rc.js";
import { DIRECT_SETTINGS } from "../providers/anthropic/claude-direct.js";

const DIRECT = ["--settings", DIRECT_SETTINGS];
const READY = { loggedIn: true, authMethod: "claude.ai" };
const SIGNED_OUT = { loggedIn: false, authMethod: "none" };

type ExecCallback = (error: Error | null, stdout: string) => void;

/**
 * A fake Claude Code: `answers` are the successive `auth status` replies, and
 * every started process ends with the next of `exits`.
 */
function fakeClaude(answers: object[], exits: number[] = [0]) {
  const spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const execFile = vi.fn((_command: string, args: string[], a: ExecCallback | object, b?: ExecCallback) => {
    const cb = (b ?? a) as ExecCallback;
    if (args.includes("--version")) return cb(null, "2.1.355\n");
    cb(null, JSON.stringify(answers.length > 1 ? answers.shift() : answers[0]));
  }) as never;
  const spawn = vi.fn((_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    spawned.push({ args, env: options.env });
    const child = new EventEmitter();
    const code = exits.length > 1 ? exits.shift()! : exits[0]!;
    setImmediate(() => child.emit("exit", code, null));
    return child;
  }) as never;
  return { spawned, deps: { execFile, spawn, platform: "linux" as const, env: { HOME: "/home/me" } as NodeJS.ProcessEnv, interactive: true } };
}

type Fake = ReturnType<typeof fakeClaude>;

async function rc(fake: Fake, argv: string[], overrides: Partial<Fake["deps"]> = {}): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerRc(program, { ...fake.deps, ...overrides });
  await program.parseAsync(["node", "cc-router", "rc", ...argv]);
}

let output: string[];

beforeEach(() => {
  vi.clearAllMocks();
  settings.readClaudeProxySettings.mockReturnValue({ baseUrl: "http://localhost:3456", model: "opus" });
  output = [];
  vi.spyOn(console, "log").mockImplementation((...parts) => { output.push(parts.join(" ")); });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("buildRcArgs", () => {
  it("starts a direct session with Remote Control on", () => {
    expect(buildRcArgs({ passthrough: [] })).toEqual([...DIRECT, "--remote-control"]);
  });

  it("puts optional values where they cannot swallow the next argument", () => {
    expect(buildRcArgs({ name: "My Project", resume: true, model: "default", passthrough: ["fix the bug"] }))
      .toEqual([...DIRECT, "--resume", "--model", "default", "--name", "My Project", "--remote-control", "My Project", "fix the bug"]);
  });

  it("passes a session id to --resume, and --continue on its own", () => {
    expect(buildRcArgs({ resume: "abc", passthrough: [] })).toEqual([...DIRECT, "--resume", "abc", "--remote-control"]);
    expect(buildRcArgs({ continue: true, passthrough: [] })).toEqual([...DIRECT, "--continue", "--remote-control"]);
  });
});

describe("cc-router rc: arguments", () => {
  it("takes the first argument as the name and hands the rest to Claude Code", async () => {
    const fake = fakeClaude([READY]);
    await rc(fake, ["Laptop", "--continue", "--", "--model", "sonnet"]);
    expect(fake.spawned[0]!.args).toEqual([...DIRECT, "--continue", "--name", "Laptop", "--remote-control", "Laptop", "--model", "sonnet"]);
  });

  it("works without `--`, which PowerShell removes before the script sees it", async () => {
    const fake = fakeClaude([READY]);
    await rc(fake, ["--model", "sonnet"]);
    expect(fake.spawned[0]!.args).toEqual([...DIRECT, "--remote-control", "--model", "sonnet"]);
  });

  it.each([[["--settings", "x.json"]], [["--settings=x.json"]]])("refuses %j, which would undo the override", async argv => {
    const fake = fakeClaude([READY]);
    await expect(rc(fake, argv)).rejects.toThrow(/--settings/);
    expect(fake.spawned).toEqual([]);
  });

  it("refuses --continue together with --resume", async () => {
    const fake = fakeClaude([READY]);
    await expect(rc(fake, ["--continue", "--resume"])).rejects.toThrow(/either/i);
    expect(fake.spawned).toEqual([]);
  });

  it("never asks Claude Code to skip permission checks", async () => {
    const fake = fakeClaude([READY]);
    await rc(fake, []);
    expect(fake.spawned[0]!.args.join(" ")).not.toMatch(/permission/);
  });
});

describe("cc-router rc: the session", () => {
  it("drops the router variables, passes the exit code on and leaves the settings alone", async () => {
    const fake = fakeClaude([READY], [3]);
    await rc(fake, [], { env: { HOME: "/home/me", ANTHROPIC_BASE_URL: "http://localhost:3456", ANTHROPIC_AUTH_TOKEN: "x" } });
    expect(fake.spawned[0]!.env).toEqual({ HOME: "/home/me" });
    expect(process.exitCode).toBe(3);
    expect(settings.writeClaudeSettings).not.toHaveBeenCalled();
    expect(settings.removeClaudeSettings).not.toHaveBeenCalled();
  });

  it("falls back to Claude Code's default when the settings name a router-only model", async () => {
    settings.readClaudeProxySettings.mockReturnValue({ model: "openai/default" });
    const fake = fakeClaude([READY]);
    await rc(fake, []);
    expect(fake.spawned[0]!.args).toEqual([...DIRECT, "--model", "default", "--remote-control"]);
    expect(output.join("\n")).toContain("openai/default");
  });

  it("falls back when ANTHROPIC_MODEL names one, although the settings are fine", async () => {
    const fake = fakeClaude([READY]);
    await rc(fake, [], { env: { ANTHROPIC_MODEL: "gpt-5.6-sol" } });
    expect(fake.spawned[0]!.args).toContain("default");
  });

  it.each([[["--model", "sonnet"]], [["--model=sonnet"]]])("lets %j win over the fallback", async argv => {
    settings.readClaudeProxySettings.mockReturnValue({ model: "openai/default" });
    const fake = fakeClaude([READY]);
    await rc(fake, argv);
    expect(fake.spawned[0]!.args).toEqual([...DIRECT, "--remote-control", ...argv]);
  });
});

describe("cc-router rc: the login check", () => {
  it("says in one sentence that Claude Code is missing", async () => {
    const fake = fakeClaude([READY]);
    const execFile = vi.fn((_c: string, _a: string[], cb: ExecCallback) => cb(new Error("ENOENT"), "")) as never;
    await expect(rc(fake, [], { execFile })).rejects.toThrow("Claude Code CLI not found on PATH. Install it first.");
  });

  it("offers the sign-in, runs it past the router and then starts", async () => {
    prompts.confirm.mockResolvedValue(true);
    const fake = fakeClaude([SIGNED_OUT, READY]);
    await rc(fake, []);
    expect(fake.spawned.map(call => call.args)).toEqual([
      [...DIRECT, "auth", "login", "--claudeai"],
      [...DIRECT, "--remote-control"],
    ]);
  });

  it("starts nothing when the operator declines", async () => {
    prompts.confirm.mockResolvedValue(false);
    const fake = fakeClaude([SIGNED_OUT]);
    await rc(fake, []);
    expect(fake.spawned).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("stops when the sign-in was cancelled", async () => {
    prompts.confirm.mockResolvedValue(true);
    const fake = fakeClaude([SIGNED_OUT], [1]);
    await expect(rc(fake, [])).rejects.toThrow(/not signed in/i);
    expect(fake.spawned).toHaveLength(1);
  });

  it("does not ask without a terminal and names the command instead", async () => {
    const fake = fakeClaude([SIGNED_OUT]);
    await expect(rc(fake, [], { interactive: false })).rejects.toThrow(/claude auth login/);
    expect(prompts.confirm).not.toHaveBeenCalled();
    expect(fake.spawned).toEqual([]);
  });

  it("names a credential that outranks the login", async () => {
    const fake = fakeClaude([{ loggedIn: true, authMethod: "api_key", apiKeySource: "ANTHROPIC_API_KEY" }]);
    await expect(rc(fake, [])).rejects.toThrow(/ANTHROPIC_API_KEY/);
    expect(fake.spawned).toEqual([]);
  });

  it("says to log out when the credential is a key saved by an earlier sign-in", async () => {
    const fake = fakeClaude([{ loggedIn: true, authMethod: "api_key", apiKeySource: "/login managed key" }]);
    await expect(rc(fake, [])).rejects.toThrow(/claude auth logout/);
  });

  it("starts anyway when the answer is unreadable: Claude Code reports the reason itself", async () => {
    const fake = fakeClaude([{}]);
    await rc(fake, []);
    expect(fake.spawned).toHaveLength(1);
  });
});
