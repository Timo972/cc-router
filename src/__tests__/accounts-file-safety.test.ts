import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * Every account write is a read-modify-write of one shared accounts.json. When
 * the read treated an unparseable file as an empty list, the write that
 * followed saved only its own records and deleted every other account's
 * refresh token. These tests pin the opposite: an existing file that cannot be
 * used is reported with its path, and nothing is written.
 */

const MOCK_DIR = vi.hoisted(() => {
  const tmp = process.env["TMPDIR"] ?? process.env["TEMP"] ?? "/tmp";
  return `${tmp}/cc-router-accounts-safety-${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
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

import {
  loadAccounts,
  loadOpenAIAccounts,
  readAccountsFromPath,
  readAccountsRaw,
  upsertAccountRecord,
  removeAccountRecordById,
  renameAccountRecordById,
  writeAccountsAtomic,
  writeAnthropicAccountsPreservingOtherProviders,
  saveOpenAIAccountsToPath,
  migrateLegacyAccountProviders,
  setProviderAccountsEnabled,
} from "../config/manager.js";
import { ConfigFileError } from "../config/config-file-error.js";
import { createAnthropicPersister } from "../proxy/server.js";
import { UsageStore } from "../usage/store.js";
import type { AccountRecord } from "../proxy/types.js";

// Same spelling as the mocked ACCOUNTS_PATH, so messages can be matched verbatim.
const accountsPath = () => `${MOCK_DIR}/accounts.json`;
const BOM = "﻿";

const claudeA: AccountRecord = {
  id: "claude-a",
  provider: "anthropic_subscription",
  accessToken: "sk-ant-oat01-a",
  refreshToken: "sk-ant-ort01-a",
  expiresAt: 1_999_999_999_000,
  scopes: ["user:inference", "user:profile"],
};

const grok: AccountRecord = {
  id: "grok",
  provider: "xai_subscription",
  accessToken: "xai-access",
  refreshToken: "xai-refresh",
  expiresAt: 1_999_999_999_000,
  scopes: ["openid"],
  enabled: true,
};

const newcomer: AccountRecord = {
  id: "claude-new",
  provider: "anthropic_subscription",
  accessToken: "sk-ant-oat01-new",
  refreshToken: "sk-ant-ort01-new",
  expiresAt: 1_999_999_999_000,
  scopes: ["user:inference", "user:profile"],
};

beforeEach(() => {
  fs.mkdirSync(MOCK_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(MOCK_DIR, { recursive: true, force: true });
});

function readIds(file = accountsPath()): string[] {
  return (JSON.parse(fs.readFileSync(file, "utf-8")) as AccountRecord[]).map(record => record.id);
}

describe("accounts.json saved with a UTF-8 byte order mark", () => {
  // Notepad and PowerShell 5 (`Set-Content -Encoding UTF8`) both write one.
  beforeEach(() => {
    fs.writeFileSync(accountsPath(), BOM + JSON.stringify([claudeA, grok], null, 2), "utf-8");
  });

  it("is read like the same file without the mark", () => {
    expect(loadAccounts().map(a => a.id)).toEqual(["claude-a"]);
    expect(readAccountsFromPath(accountsPath()).map(a => a.id)).toEqual(["claude-a"]);
    expect(readAccountsRaw()).toHaveLength(2);
  });

  it("keeps every stored account when one more is added", () => {
    upsertAccountRecord(newcomer);

    expect(readIds()).toEqual(["claude-a", "grok", "claude-new"]);
  });
});

describe("an existing accounts.json that cannot be used", () => {
  const unusable: Array<[string, string]> = [
    ["invalid JSON", '[{"id": "claude-a",'],
    ["an empty file", ""],
    ["a JSON object instead of an array", JSON.stringify({ accounts: [claudeA] })],
    ["an array with a non-object entry", JSON.stringify([claudeA, "grok"])],
    ["an array with a null entry", JSON.stringify([claudeA, null])],
  ];

  const writers: Array<[string, () => unknown]> = [
    ["upsertAccountRecord", () => upsertAccountRecord(newcomer)],
    ["removeAccountRecordById", () => removeAccountRecordById("claude-a")],
    ["renameAccountRecordById", () => renameAccountRecordById("claude-a", "claude-b")],
    ["writeAccountsAtomic", () => writeAccountsAtomic([newcomer])],
    ["writeAnthropicAccountsPreservingOtherProviders", () => writeAnthropicAccountsPreservingOtherProviders([newcomer])],
    ["saveOpenAIAccountsToPath", () => saveOpenAIAccountsToPath([], accountsPath())],
    ["migrateLegacyAccountProviders", () => migrateLegacyAccountProviders()],
    ["setProviderAccountsEnabled", () => setProviderAccountsEnabled("xai_subscription", false)],
  ];

  describe.each(unusable)("holding %s", (_label, content) => {
    beforeEach(() => {
      fs.writeFileSync(accountsPath(), content, "utf-8");
    });

    it.each(writers)("%s refuses to write and names the file", (_name, write) => {
      let caught: unknown;
      try { write(); } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(ConfigFileError);
      expect((caught as Error).message).toContain(accountsPath());
      expect(fs.readFileSync(accountsPath(), "utf-8")).toBe(content);
    });

    it("is reported by the readers instead of looking empty", () => {
      expect(() => loadAccounts()).toThrow(ConfigFileError);
      expect(() => loadOpenAIAccounts()).toThrow(ConfigFileError);
      expect(() => readAccountsFromPath(accountsPath())).toThrow(ConfigFileError);
      expect(() => readAccountsRaw()).toThrow(ConfigFileError);
    });
  });

  it("is reported when it cannot be read at all", () => {
    // A directory where the file should be: what Docker leaves behind when it
    // bind-mounts a host path that did not exist yet.
    fs.mkdirSync(accountsPath());

    expect(() => loadAccounts()).toThrow(ConfigFileError);
    expect(() => upsertAccountRecord(newcomer)).toThrow(ConfigFileError);
    expect(fs.statSync(accountsPath()).isDirectory()).toBe(true);
  });

  it("is not rewritten by the running proxy's Anthropic persister, so disk-only xAI records survive", () => {
    const corrupt = "[" + JSON.stringify(claudeA) + "," + JSON.stringify(grok);
    fs.writeFileSync(accountsPath(), corrupt, "utf-8");

    const persist = createAnthropicPersister(accountsPath());

    expect(() => persist([])).toThrow(ConfigFileError);
    expect(fs.readFileSync(accountsPath(), "utf-8")).toBe(corrupt);
  });

  it("does not retire usage history accounts", () => {
    const usage = path.join(MOCK_DIR, "usage");
    const store = UsageStore.open(usage);
    store.account("anthropic_subscription", "claude-a");
    store.account("xai_subscription", "grok");
    store.close();
    fs.writeFileSync(accountsPath(), BOM + "{ not json", "utf-8");

    expect(() => upsertAccountRecord(newcomer)).toThrow(ConfigFileError);

    const accounts = UsageStore.read(usage).accounts;
    expect(accounts.map(a => a.alias).sort()).toEqual(["claude-a", "grok"]);
    expect(accounts.some(a => a.retired)).toBe(false);
  });
});

describe("a missing accounts.json", () => {
  it("still reads as empty and is created by the first write", () => {
    expect(loadAccounts()).toEqual([]);

    upsertAccountRecord(newcomer);

    expect(readIds()).toEqual(["claude-new"]);
    expect(fs.existsSync(`${accountsPath()}.bak`)).toBe(false);
  });
});

describe("backup of the last good accounts.json", () => {
  it("keeps the previous file next to it before every rewrite", () => {
    const original = BOM + JSON.stringify([claudeA, grok], null, 2);
    fs.writeFileSync(accountsPath(), original, "utf-8");

    upsertAccountRecord(newcomer);

    expect(fs.readFileSync(`${accountsPath()}.bak`, "utf-8")).toBe(original);
    expect(readIds()).toEqual(["claude-a", "grok", "claude-new"]);

    removeAccountRecordById("claude-new");

    expect(readIds(`${accountsPath()}.bak`)).toEqual(["claude-a", "grok", "claude-new"]);
    expect(readIds()).toEqual(["claude-a", "grok"]);
  });

  // File modes are not enforced on Windows; the profile ACL protects the file.
  it.skipIf(process.platform === "win32")("is owner-only like the file it copies", () => {
    fs.writeFileSync(accountsPath(), JSON.stringify([claudeA]), { mode: 0o644 });

    upsertAccountRecord(newcomer);

    expect(fs.statSync(`${accountsPath()}.bak`).mode & 0o777).toBe(0o600);
  });

  it("is never taken from a file that cannot be used", () => {
    fs.writeFileSync(`${accountsPath()}.bak`, JSON.stringify([claudeA, grok]), "utf-8");
    fs.writeFileSync(accountsPath(), "{ broken", "utf-8");

    expect(() => upsertAccountRecord(newcomer)).toThrow(ConfigFileError);

    expect(readIds(`${accountsPath()}.bak`)).toEqual(["claude-a", "grok"]);
  });

  it("is pointed to by the error when one exists", () => {
    fs.writeFileSync(`${accountsPath()}.bak`, JSON.stringify([claudeA]), "utf-8");
    fs.writeFileSync(accountsPath(), "{ broken", "utf-8");

    expect(() => loadAccounts()).toThrow(`${accountsPath()}.bak`);
  });
});
