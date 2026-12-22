import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  DIRECT_SETTINGS,
  isRouterOnlyModel,
  readClaudeLogin,
  withoutRouterEnv,
} from "../providers/anthropic/claude-direct.js";
import { runClaudeInTerminal } from "../providers/anthropic/claude-cli.js";

const CLAUDE = { command: "claude", args: [] };

type ExecCallback = (error: Error | null, stdout: string) => void;

/** `claude auth status` answering with `output`; a non-zero `code` arrives as an exec error. */
function authStatus(output: string, code = 0) {
  const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const execFile = vi.fn((command: string, args: string[], options: { env: NodeJS.ProcessEnv }, cb: ExecCallback) => {
    calls.push({ command, args, env: options.env });
    cb(code === 0 ? null : Object.assign(new Error("exit"), { code }), output);
  }) as never;
  return { execFile, calls };
}

describe("DIRECT_SETTINGS", () => {
  it("overrides both router values: the URL alone would leave the router token active", () => {
    expect(JSON.parse(DIRECT_SETTINGS)).toEqual({
      env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_AUTH_TOKEN: "" },
    });
  });
});

describe("withoutRouterEnv", () => {
  it("drops both router variables in any case and leaves the input alone", () => {
    const env = { Path: "C:\\bin", Anthropic_Base_Url: "http://localhost:3456", ANTHROPIC_AUTH_TOKEN: "proxy-managed" };
    expect(withoutRouterEnv(env)).toEqual({ Path: "C:\\bin" });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-managed");
  });
});

describe("isRouterOnlyModel", () => {
  it.each(["openai/default", "anthropic/claude-opus-5-6", "claude/opus", "gpt-5.6-sol", "GPT-5"])("%s exists only in the router", model => {
    expect(isRouterOnlyModel(model)).toBe(true);
  });
  it.each([undefined, "", "opus", "opus[1m]", "claude-opus-5-6"])("%s works without the router", model => {
    expect(isRouterOnlyModel(model)).toBe(false);
  });
});

describe("readClaudeLogin", () => {
  it("asks with the override and without the router variables", async () => {
    const { execFile, calls } = authStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
    await readClaudeLogin({ command: "node", args: ["cli.js"] }, {
      execFile, env: { HOME: "/home/me", ANTHROPIC_BASE_URL: "http://localhost:3456", ANTHROPIC_AUTH_TOKEN: "x" },
    });
    expect(calls[0]).toEqual({
      command: "node",
      args: ["cli.js", "--settings", DIRECT_SETTINGS, "auth", "status"],
      env: { HOME: "/home/me" },
    });
  });

  it("is ready with a claude.ai login", async () => {
    const { execFile } = authStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
    await expect(readClaudeLogin(CLAUDE, { execFile })).resolves.toEqual({ state: "ready" });
  });

  it("reads the signed-out answer although the command exits 1", async () => {
    const { execFile } = authStatus(JSON.stringify({ loggedIn: false, authMethod: "none" }), 1);
    await expect(readClaudeLogin(CLAUDE, { execFile })).resolves.toEqual({ state: "signed_out" });
  });

  it.each([
    [{ authMethod: "api_key", apiKeySource: "ANTHROPIC_API_KEY" }, "ANTHROPIC_API_KEY"],
    [{ authMethod: "api_key", apiKeySource: "/login managed key" }, "/login managed key"],
    [{ authMethod: "api_key_helper", apiKeySource: "apiKeyHelper" }, "apiKeyHelper"],
    [{ authMethod: "oauth_token" }, "CLAUDE_CODE_OAUTH_TOKEN"],
    [{ authMethod: "third_party", apiProvider: "bedrock" }, "bedrock"],
  ])("names the credential that wins over the login: %j", async (answer, source) => {
    const { execFile } = authStatus(JSON.stringify({ loggedIn: true, ...answer }));
    await expect(readClaudeLogin(CLAUDE, { execFile })).resolves.toEqual({ state: "other_credential", source });
  });

  it.each(["", "not json", "[]", "null", "{}"])("reports unknown for unusable output %j", async output => {
    const { execFile } = authStatus(output, 1);
    await expect(readClaudeLogin(CLAUDE, { execFile })).resolves.toEqual({ state: "unknown" });
  });
});

describe("runClaudeInTerminal", () => {
  function child() {
    const emitter = new EventEmitter();
    const spawn = vi.fn(() => emitter);
    return { emitter, spawn };
  }

  it("hands over the terminal and passes the exit code on", async () => {
    const { emitter, spawn } = child();
    const env = { HOME: "/home/me" };
    const running = runClaudeInTerminal({ command: "node", args: ["cli.js"] }, ["--continue"], env, { spawn: spawn as never });
    emitter.emit("exit", 7, null);
    await expect(running).resolves.toBe(7);
    expect(spawn).toHaveBeenCalledWith("node", ["cli.js", "--continue"], { stdio: "inherit", env });
  });

  it("reports a child ended by a signal as 130", async () => {
    const { emitter, spawn } = child();
    const running = runClaudeInTerminal(CLAUDE, [], {}, { spawn: spawn as never });
    emitter.emit("exit", null, "SIGINT");
    await expect(running).resolves.toBe(130);
  });

  it("outlives Ctrl+C while the child runs, and only then", async () => {
    const before = process.listenerCount("SIGINT");
    const { emitter, spawn } = child();
    const running = runClaudeInTerminal(CLAUDE, [], {}, { spawn: spawn as never });
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    emitter.emit("exit", 0, null);
    await running;
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("removes the Ctrl+C listener when the child never starts", async () => {
    const before = process.listenerCount("SIGINT");
    const { emitter, spawn } = child();
    const running = runClaudeInTerminal(CLAUDE, [], {}, { spawn: spawn as never });
    emitter.emit("error", new Error("ENOENT"));
    await expect(running).rejects.toThrow("ENOENT");
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
