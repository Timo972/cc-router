import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import { Command } from "commander";

/**
 * config.json holds the proxy secret, client mode and model routing. The
 * lenient reader turns a file it cannot parse into {} for display, and every
 * command that read it that way and then saved a change wrote that {} back,
 * dropping everything else the file held.
 */

const MOCK_DIR = vi.hoisted(() => {
  const tmp = process.env["TMPDIR"] ?? process.env["TEMP"] ?? "/tmp";
  return `${tmp}/cc-router-config-safety-${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
});

vi.mock("../config/paths.js", () => ({
  CONFIG_DIR: MOCK_DIR,
  ACCOUNTS_PATH: `${MOCK_DIR}/accounts.json`,
  CONFIG_PATH: `${MOCK_DIR}/config.json`,
  CLAUDE_SETTINGS_PATH: `${MOCK_DIR}/settings.json`,
  CODEX_CONFIG_PATH: `${MOCK_DIR}/codex-config.toml`,
  PROXY_PORT: 3456,
  LITELLM_PORT: 4000,
  LITELLM_URL: undefined,
}));

import { readConfig, readConfigStrict, writeConfig } from "../config/manager.js";
import { ConfigFileError } from "../config/config-file-error.js";
import { registerConfigure } from "../cli/cmd-configure.js";

const configPath = `${MOCK_DIR}/config.json`;
const BOM = "﻿";
const SECRET = "cc-rtr-0123456789abcdef0123456789abcdef";

beforeEach(() => {
  fs.mkdirSync(MOCK_DIR, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(MOCK_DIR, { recursive: true, force: true });
});

describe("config.json saved with a UTF-8 byte order mark", () => {
  beforeEach(() => {
    fs.writeFileSync(configPath, BOM + JSON.stringify({ proxySecret: SECRET, autoUpdate: false }), "utf-8");
  });

  it("is read by the strict reader", () => {
    expect(readConfigStrict()).toMatchObject({ proxySecret: SECRET, autoUpdate: false });
  });

  it("is read by the lenient reader without falling back to defaults", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(readConfig()).toMatchObject({ proxySecret: SECRET, autoUpdate: false });
    expect(warn).not.toHaveBeenCalled();
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });
});

describe("a config.json that cannot be used", () => {
  const broken = `{ "proxySecret": "${SECRET}", "autoUpdate": tru }`;

  beforeEach(() => {
    fs.writeFileSync(configPath, broken, "utf-8");
  });

  it("is reported by the strict reader with its path and without quoting the secret", () => {
    let caught: unknown;
    try { readConfigStrict(); } catch (error) { caught = error; }

    expect(caught).toBeInstanceOf(ConfigFileError);
    expect((caught as Error).message).toContain(configPath);
    expect((caught as Error).message).not.toContain(SECRET.slice(-12));
  });

  it("is reported when it holds something other than an object", () => {
    fs.writeFileSync(configPath, JSON.stringify([{ proxySecret: SECRET }]), "utf-8");

    expect(() => readConfigStrict()).toThrow(ConfigFileError);
  });

  it("is never replaced by writeConfig", () => {
    expect(() => writeConfig({ autoUpdate: true })).toThrow(ConfigFileError);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(broken);
  });

  it.each([
    ["--enable-auto-update"],
    ["--disable-auto-update"],
    ["--set-password", "new-secret-value"],
    ["--generate-password"],
    ["--remove-password"],
  ])("makes `configure %s` stop before changing anything", async (...args) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerConfigure(program);

    await expect(program.parseAsync(["node", "cc-router", "configure", ...args])).rejects.toBeInstanceOf(ConfigFileError);

    expect(fs.readFileSync(configPath, "utf-8")).toBe(broken);
    expect(fs.existsSync(`${MOCK_DIR}/settings.json`)).toBe(false);
    // The strict reader stopped it, not the lenient one that warns and
    // carries on with defaults.
    expect(warn).not.toHaveBeenCalled();
  });

  it("makes `configure models` stop before changing anything", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerConfigure(program);

    await expect(program.parseAsync([
      "node", "cc-router", "configure", "models", "--claude-model", "claude-sonnet-4-6",
    ])).rejects.toBeInstanceOf(ConfigFileError);

    expect(fs.readFileSync(configPath, "utf-8")).toBe(broken);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("a missing config.json", () => {
  it("still reads as empty and is created by the first write", () => {
    expect(readConfigStrict()).toEqual({});

    writeConfig({ proxySecret: SECRET });

    expect(JSON.parse(fs.readFileSync(configPath, "utf-8")).proxySecret).toBe(SECRET);
  });
});
