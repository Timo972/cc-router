import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  writeClaudeSettings: vi.fn(),
  removeClaudeSettings: vi.fn(),
  readClaudeProxySettings: vi.fn((): { baseUrl?: string; authToken?: string } => ({})),
  readConfig: vi.fn((): Record<string, unknown> => ({})),
  writeConfig: vi.fn(),
  writeCodexRouterConfig: vi.fn((opts: { tokenEnvKey?: string }) => ({ path: "/tmp/codex/config.toml", tokenEnvKey: opts.tokenEnvKey })),
  removeCodexRouterConfig: vi.fn(() => ({ path: "/tmp/codex/config.toml", removed: true })),
}));

// Never touch the developer's real ~/.codex/config.toml.
vi.mock("../utils/codex-config.js", () => ({
  writeCodexRouterConfig: mocks.writeCodexRouterConfig,
  writeCodexRouterConfigFromClient: vi.fn(),
  removeCodexRouterConfig: mocks.removeCodexRouterConfig,
  readCodexRouterConfig: vi.fn(() => ({ path: "/tmp/codex/config.toml", configured: false })),
  codexBaseUrlFromRouterUrl: (url: string) => `${url.replace(/\/+$/, "")}/v1`,
  CODEX_TOKEN_ENV_KEY: "CC_ROUTER_TOKEN",
}));

vi.mock("../utils/claude-config.js", () => ({
  writeClaudeSettings: mocks.writeClaudeSettings,
  removeClaudeSettings: mocks.removeClaudeSettings,
  readClaudeProxySettings: mocks.readClaudeProxySettings,
}));

vi.mock("../config/manager.js", () => ({
  readConfig: mocks.readConfig,
  writeConfig: mocks.writeConfig,
  generateProxySecret: () => "cc-rtr-generated",
}));

import { registerConfigure } from "../cli/cmd-configure.js";

function parse(argv: string[]): Promise<Command> {
  const program = new Command();
  program.exitOverride();
  registerConfigure(program);
  return program.parseAsync(["node", "cc-router", ...argv]);
}

describe("cc-router configure codex", () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  it("writes env_key and explains CC_ROUTER_TOKEN per shell when the proxy has a secret", async () => {
    mocks.readConfig.mockReturnValue({ proxySecret: "cc-rtr-local-secret" });
    await parse(["configure", "codex", "--port", "4567"]);
    expect(mocks.writeCodexRouterConfig).toHaveBeenCalledWith({
      baseUrl: "http://localhost:4567/v1",
      defaultModel: undefined,
      tokenEnvKey: "CC_ROUTER_TOKEN",
    });
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("env_key        = CC_ROUTER_TOKEN");
    expect(out).toContain("export CC_ROUTER_TOKEN=");
    expect(out).toContain("$env:CC_ROUTER_TOKEN = ");
    expect(out).toContain("set \"CC_ROUTER_TOKEN=");
    expect(out).not.toContain("cc-rtr-local-secret");
  });

  it("writes no env_key without a proxy secret, since Codex refuses to start on an unset env_key", async () => {
    mocks.readConfig.mockReturnValue({});
    await parse(["configure", "codex"]);
    expect(mocks.writeCodexRouterConfig.mock.calls[0]![0].tokenEnvKey).toBeUndefined();
    expect(log.mock.calls.flat().join("\n")).not.toContain("CC_ROUTER_TOKEN");
  });
});

describe("cc-router configure --show", () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CC_ROUTER_AUTO_UPDATE", undefined);
    vi.stubEnv("CC_ROUTER_NO_AUTO_UPDATE", undefined);
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    vi.unstubAllEnvs();
  });

  const autoUpdateLine = () => log.mock.calls.flat().map(String).find((line: string) => line.includes("Auto-update:"));

  it("reports auto-update as disabled when the setting is unset, as the server treats it", async () => {
    mocks.readConfig.mockReturnValue({});
    await parse(["configure", "--show"]);
    expect(autoUpdateLine()).toContain("disabled");
  });

  it("reports auto-update as enabled only after an explicit opt-in", async () => {
    mocks.readConfig.mockReturnValue({ autoUpdate: true });
    await parse(["configure", "--show"]);
    expect(autoUpdateLine()).toContain("enabled");
  });

  it("reports auto-update as disabled when it was switched off", async () => {
    mocks.readConfig.mockReturnValue({ autoUpdate: false });
    await parse(["configure", "--show"]);
    expect(autoUpdateLine()).toContain("disabled");
  });

  it("follows the same environment overrides as the server", async () => {
    mocks.readConfig.mockReturnValue({});
    vi.stubEnv("CC_ROUTER_AUTO_UPDATE", "1");
    await parse(["configure", "--show"]);
    expect(autoUpdateLine()).toContain("enabled");

    log.mockClear();
    mocks.readConfig.mockReturnValue({ autoUpdate: true });
    vi.stubEnv("CC_ROUTER_NO_AUTO_UPDATE", "1");
    await parse(["configure", "--show"]);
    expect(autoUpdateLine()).toContain("disabled");
  });
});
