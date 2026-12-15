import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  writeClaudeSettings: vi.fn(),
  removeClaudeSettings: vi.fn(),
  readClaudeProxySettings: vi.fn((): { baseUrl?: string; authToken?: string } => ({})),
  readConfig: vi.fn((): Record<string, unknown> => ({})),
  writeConfig: vi.fn(),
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

  const autoUpdateLine = () => log.mock.calls.flat().map(String).find(line => line.includes("Auto-update:"));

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
