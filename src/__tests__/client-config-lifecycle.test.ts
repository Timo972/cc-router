import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";

const TEST_STATE = vi.hoisted(() => {
  const tmp = process.env["TMPDIR"] ?? process.env["TEMP"] ?? "/tmp";
  return {
    dir: `${tmp}/cc-router-client-lifecycle-${process.pid}`,
    inputs: [] as string[],
    selects: [] as string[],
    confirms: [] as boolean[],
    onCheckMitmproxyInstalled: undefined as (() => void) | undefined,
    onInstallInterceptorService: undefined as (() => void) | undefined,
  };
});

vi.mock("../config/paths.js", () => ({
  CLAUDE_SETTINGS_PATH: `${TEST_STATE.dir}/settings.json`,
  CODEX_CONFIG_PATH: `${TEST_STATE.dir}/codex-config.toml`,
  CONFIG_DIR: TEST_STATE.dir,
  ACCOUNTS_PATH: `${TEST_STATE.dir}/accounts.json`,
  CONFIG_PATH: `${TEST_STATE.dir}/config.json`,
  PID_PATH: `${TEST_STATE.dir}/cc-router.pid`,
  LOG_PATH: `${TEST_STATE.dir}/cc-router.log`,
  PROXY_PORT: 3456,
  LITELLM_PORT: 4000,
  LITELLM_URL: undefined,
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: (candidate: import("node:fs").PathLike) =>
      String(candidate) === "/Applications/Claude.app" || actual.existsSync(candidate),
  };
});

vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return {
    ...actual,
    existsSync: (candidate: import("fs").PathLike) =>
      String(candidate) === "/Applications/Claude.app" || actual.existsSync(candidate),
  };
});

vi.mock("@inquirer/prompts", () => ({
  input: vi.fn(async () => TEST_STATE.inputs.shift() ?? ""),
  select: vi.fn(async () => TEST_STATE.selects.shift()),
  confirm: vi.fn(async () => TEST_STATE.confirms.shift() ?? false),
  password: vi.fn(async () => ""),
  number: vi.fn(async () => 1),
}));

vi.mock("../utils/platform.js", () => ({
  detectPlatform: () => "macos",
  isMacos: () => true,
  isWindows: () => false,
}));

vi.mock("../interceptor/mitmproxy-manager.js", () => ({
  checkMitmproxyInstalled: vi.fn(async () => {
    TEST_STATE.onCheckMitmproxyInstalled?.();
    return true;
  }),
  isCaCertInstalled: vi.fn(() => true),
  generateCaCert: vi.fn(async () => undefined),
  installCaCert: vi.fn(async () => true),
  writeAddonScript: vi.fn(),
  startInterceptor: vi.fn(async () => undefined),
  stopInterceptor: vi.fn(async () => undefined),
  isInterceptorRunning: vi.fn(async () => false),
  getProcessName: vi.fn(() => "Claude"),
  getNetworkExtensionStatus: vi.fn(async () => "enabled"),
  openNetworkExtensionSettings: vi.fn(async () => undefined),
  installInterceptorService: vi.fn(async () => {
    TEST_STATE.onInstallInterceptorService?.();
    return true;
  }),
  uninstallInterceptorService: vi.fn(async () => undefined),
  isInterceptorServiceInstalled: vi.fn(() => false),
}));

import * as fs from "node:fs";
import { Command } from "commander";
import { password } from "@inquirer/prompts";
import { registerClient } from "../cli/cmd-client.js";
import { registerConfigure } from "../cli/cmd-configure.js";
import { runSetupWizard } from "../cli/cmd-setup.js";
import { maybeSetupPassword } from "../cli/cmd-start.js";
import { readConfigStrict } from "../config/manager.js";
import { writeClaudeSettings } from "../utils/claude-config.js";
import { readCodexRouterConfig } from "../utils/codex-config.js";

const settingsPath = path.join(TEST_STATE.dir, "settings.json");
const configPath = path.join(TEST_STATE.dir, "config.json");
const codexPath = path.join(TEST_STATE.dir, "codex-config.toml");

function readJson(file: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, any>;
}

function seedClaudeSettings(): void {
  fs.writeFileSync(configPath, JSON.stringify({
    proxySecret: "local-secret",
    autoUpdate: false,
    futureSetting: { keep: true },
  }));
  fs.writeFileSync(settingsPath, JSON.stringify({
    env: {
      KEEP_ME: "yes",
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: "600000",
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: "900000",
    },
  }));
}

async function runClient(...args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerClient(program);
  await program.parseAsync(["node", "cc-router", "client", ...args]);
}

beforeEach(() => {
  fs.mkdirSync(TEST_STATE.dir, { recursive: true });
  TEST_STATE.inputs.length = 0;
  TEST_STATE.selects.length = 0;
  TEST_STATE.confirms.length = 0;
  TEST_STATE.onCheckMitmproxyInstalled = undefined;
  TEST_STATE.onInstallInterceptorService = undefined;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    status: "ok",
    accounts: [{ id: "one" }],
  }), { status: 200, headers: { "content-type": "application/json" } })));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(TEST_STATE.dir, { recursive: true, force: true });
});

describe("client config lifecycle", () => {
  it("preserves the watchdog backup through Desktop connect, disconnect, and a second cycle", async () => {
    seedClaudeSettings();
    TEST_STATE.confirms.push(true, false);

    await runClient("connect", "https://router.example", "--secret", "secret", "--desktop");

    let config = readJson(configPath);
    expect(config.client).toMatchObject({
      remoteUrl: "https://router.example",
      remoteSecret: "secret",
      desktopEnabled: true,
    });
    expect(config.claudeEnvBackup).toEqual({
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: { existed: true, value: "600000" },
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: { existed: true, value: "900000" },
    });
    expect(config).toMatchObject({
      proxySecret: "local-secret",
      autoUpdate: false,
      futureSetting: { keep: true },
    });

    await runClient("disconnect");

    config = readJson(configPath);
    expect(config.client).toBeUndefined();
    expect(config.claudeEnvBackup).toBeUndefined();
    expect(config).toMatchObject({
      proxySecret: "local-secret",
      autoUpdate: false,
      futureSetting: { keep: true },
    });
    let settings = readJson(settingsPath);
    expect(settings.env).toEqual({
      KEEP_ME: "yes",
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: "600000",
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: "900000",
    });

    TEST_STATE.confirms.push(true, false);
    await runClient("connect", "https://router.example", "--secret", "secret", "--desktop");
    await runClient("disconnect");

    config = readJson(configPath);
    expect(config.client).toBeUndefined();
    expect(config.claudeEnvBackup).toBeUndefined();
    settings = readJson(settingsPath);
    expect(settings.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS).toBe("600000");
    expect(settings.env.CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS).toBe("900000");
  });

  it("preserves the watchdog backup through setup-wizard Desktop configuration", async () => {
    seedClaudeSettings();
    TEST_STATE.selects.push("client");
    TEST_STATE.inputs.push("router.example", "secret");
    TEST_STATE.confirms.push(true, false);

    await runSetupWizard({ addMode: false });

    const config = readJson(configPath);
    expect(config.client).toMatchObject({
      remoteUrl: "http://router.example",
      remoteSecret: "secret",
      desktopEnabled: true,
    });
    expect(config.claudeEnvBackup).toEqual({
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: { existed: true, value: "600000" },
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: { existed: true, value: "900000" },
    });
    expect(config).toMatchObject({
      proxySecret: "local-secret",
      autoUpdate: false,
      futureSetting: { keep: true },
    });
  });

  it("merges standalone Desktop state with config changes made during awaited setup", async () => {
    seedClaudeSettings();
    const initial = readJson(configPath);
    initial.client = {
      remoteUrl: "https://router.example",
      remoteSecret: "secret",
    };
    fs.writeFileSync(configPath, JSON.stringify(initial));
    TEST_STATE.confirms.push(true, false, true);

    TEST_STATE.onCheckMitmproxyInstalled = () => {
      TEST_STATE.onCheckMitmproxyInstalled = undefined;
      writeClaudeSettings(0, "https://router.example", "secret");
      const concurrent = readJson(configPath);
      concurrent.concurrentBeforeDesktop = { keep: true };
      fs.writeFileSync(configPath, JSON.stringify(concurrent));
    };
    TEST_STATE.onInstallInterceptorService = () => {
      TEST_STATE.onInstallInterceptorService = undefined;
      const concurrent = readJson(configPath);
      concurrent.concurrentDuringService = { keep: true };
      concurrent.client.futureClientSetting = "keep";
      fs.writeFileSync(configPath, JSON.stringify(concurrent));
    };

    await runClient("start-desktop");

    const config = readJson(configPath);
    expect(config.claudeEnvBackup).toEqual({
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: { existed: true, value: "600000" },
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: { existed: true, value: "900000" },
    });
    expect(config.concurrentBeforeDesktop).toEqual({ keep: true });
    expect(config.concurrentDuringService).toEqual({ keep: true });
    expect(config.client).toMatchObject({
      remoteUrl: "https://router.example",
      remoteSecret: "secret",
      desktopEnabled: true,
      desktopAutoStart: true,
      futureClientSetting: "keep",
    });
  });
});

describe("Codex config after a password change", () => {
  const USER_TOP = "# mine\napproval_policy = \"never\"\n";
  const USER_END = "[profiles.work]\nmodel = \"gpt-5-codex\"\n";
  const codex = () => fs.readFileSync(codexPath, "utf-8");
  const printed = () => vi.mocked(console.log).mock.calls.flat().join("\n");
  const hasEnvKey = () => codex().includes("env_key = \"CC_ROUTER_TOKEN\"");

  async function configure(...args: string[]): Promise<void> {
    const program = new Command();
    program.exitOverride();
    registerConfigure(program);
    await program.parseAsync(["node", "cc-router", "configure", ...args]);
  }

  /** Writes the block with the real command, then forgets what it printed. */
  async function seed(config: Record<string, unknown>, ...command: string[]): Promise<void> {
    fs.writeFileSync(configPath, JSON.stringify(config));
    fs.writeFileSync(codexPath, `${USER_TOP}\n${USER_END}`);
    if (command[0] === "client") await runClient(...command.slice(1));
    else await configure(...command);
    vi.mocked(console.log).mockClear();
  }

  it("adds env_key when a password is set after Codex was enabled", async () => {
    await seed({}, "codex", "--port", "4567", "--model", "openai/gpt-5-codex");
    expect(hasEnvKey()).toBe(false);

    await configure("--set-password", "new-password");

    expect(hasEnvKey()).toBe(true);
    expect(readCodexRouterConfig()).toMatchObject({
      baseUrl: "http://localhost:4567/v1",
      model: "openai/gpt-5-codex",
    });
    expect(codex()).toContain(USER_TOP);
    expect(codex()).toContain(USER_END);
    expect(printed()).toContain("export CC_ROUTER_TOKEN=");
    expect(printed()).not.toContain("new-password");
  });

  it("adds env_key for a generated password too", async () => {
    await seed({}, "codex");
    await configure("--generate-password");
    expect(hasEnvKey()).toBe(true);
    expect(printed()).toContain("export CC_ROUTER_TOKEN=");
  });

  it("reminds about CC_ROUTER_TOKEN and leaves the file alone when the password only changes", async () => {
    await seed({ proxySecret: "old-password" }, "codex");
    const before = codex();
    await configure("--set-password", "new-password");
    expect(codex()).toBe(before);
    expect(printed()).toContain("export CC_ROUTER_TOKEN=");
  });

  it("removes env_key with the password, since Codex refuses to start on an unset variable", async () => {
    await seed({ proxySecret: "old-password" }, "codex", "--port", "4567");
    expect(hasEnvKey()).toBe(true);

    await configure("--remove-password");

    expect(codex()).not.toContain("env_key");
    expect(readCodexRouterConfig().baseUrl).toBe("http://localhost:4567/v1");
    expect(codex()).toContain(USER_TOP);
    expect(codex()).toContain(USER_END);
    expect(printed()).not.toContain("export CC_ROUTER_TOKEN=");
  });

  it("says nothing about Codex, and creates no config, when Codex does not use the router", async () => {
    fs.writeFileSync(configPath, "{}");
    await configure("--set-password", "new-password");
    expect(fs.existsSync(codexPath)).toBe(false);
    expect(printed()).not.toMatch(/codex|CC_ROUTER_TOKEN/i);
  });

  it("keeps the new password and prints a hint when the Codex config cannot be updated", async () => {
    await seed({}, "codex");
    const broken = codex().replace("[profiles.work]", "[profiles.work");
    fs.writeFileSync(codexPath, broken);
    await configure("--set-password", "new-password");
    expect(readJson(configPath).proxySecret).toBe("new-password");
    expect(codex()).toBe(broken);
    expect(printed()).toContain("cc-router cli codex start");
  });

  it("adds env_key when `cc-router start` sets the server-mode password", async () => {
    await seed({}, "codex");
    TEST_STATE.selects.push("generate");
    await maybeSetupPassword(readConfigStrict());
    expect(hasEnvKey()).toBe(true);

    await seed({}, "codex");
    TEST_STATE.selects.push("manual");
    vi.mocked(password).mockResolvedValueOnce("typed-password");
    await maybeSetupPassword(readConfigStrict());
    expect(readJson(configPath).proxySecret).toBe("typed-password");
    expect(hasEnvKey()).toBe(true);
  });

  it("adds env_key when the setup wizard sets the password", async () => {
    await seed({}, "codex");
    // Paste a token pair, then: configure Claude Code, router elsewhere, generate a password.
    TEST_STATE.selects.push("manual", "remote", "generate");
    TEST_STATE.confirms.push(true, true);
    TEST_STATE.inputs.push("max-1", "https://router.example");
    vi.mocked(password).mockResolvedValueOnce("sk-ant-oat01-access").mockResolvedValueOnce("sk-ant-ort01-refresh");
    await runSetupWizard({ addMode: true });
    expect(readJson(configPath).proxySecret).toMatch(/./);
    expect(hasEnvKey()).toBe(true);
  });

  describe("on a client machine", () => {
    const REMOTE = "https://router.example";
    const client = (remoteSecret?: string) => ({ client: { remoteUrl: REMOTE, ...(remoteSecret ? { remoteSecret } : {}) } });

    it("follows the remote router's secret on a new `client connect`", async () => {
      await seed(client(), "client", "configure-codex");
      expect(hasEnvKey()).toBe(false);

      await runClient("connect", REMOTE, "--secret", "remote-password");
      expect(hasEnvKey()).toBe(true);
      expect(readCodexRouterConfig()).toMatchObject({ baseUrl: `${REMOTE}/v1`, model: "openai/default" });
      expect(printed()).toContain("export CC_ROUTER_TOKEN=");
      expect(printed()).not.toContain("remote-password");

      TEST_STATE.inputs.push("");
      await runClient("connect", REMOTE);
      expect(codex()).not.toContain("env_key");
      expect(codex()).toContain(USER_TOP);
      expect(codex()).toContain(USER_END);
    });

    it("follows it in the setup wizard's client mode after config.json was lost", async () => {
      await seed({ client: { remoteUrl: "http://router.example" } }, "client", "configure-codex");
      fs.rmSync(configPath);
      TEST_STATE.selects.push("client");
      TEST_STATE.inputs.push("router.example", "remote-password");
      await runSetupWizard({ addMode: false });
      expect(hasEnvKey()).toBe(true);
    });

    it("leaves the block alone and explains where the remote password belongs when the local one changes", async () => {
      await seed(client("remote-password"), "client", "configure-codex");
      const protectedBlock = codex();
      await configure("--remove-password");
      expect(codex()).toBe(protectedBlock);
      expect(printed()).toContain(`cc-router client connect ${REMOTE}`);

      await seed(client(), "client", "configure-codex");
      const openBlock = codex();
      await configure("--set-password", "local-password");
      expect(codex()).toBe(openBlock);
      expect(printed()).toContain(`cc-router client connect ${REMOTE}`);
      expect(printed()).not.toContain("CC_ROUTER_TOKEN");
    });

    it("still follows the local password when Codex uses the local router", async () => {
      await seed(client("remote-password"), "codex");
      expect(hasEnvKey()).toBe(false);
      await runClient("connect", REMOTE, "--secret", "other-password");
      expect(hasEnvKey()).toBe(false);
      await configure("--set-password", "local-password");
      expect(hasEnvKey()).toBe(true);
    });
  });
});
