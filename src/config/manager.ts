import { coordinateAccountWrite, withUsageRename } from "../usage/account-lifecycle.js";
import { dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, chmodSync, openSync, fsyncSync, closeSync, unlinkSync, ftruncateSync, lstatSync, realpathSync } from "fs";
import { randomBytes } from "crypto";
import { CONFIG_DIR, ACCOUNTS_PATH, CONFIG_PATH } from "./paths.js";
import { ConfigFileError } from "./config-file-error.js";
import type { Account, AccountRecord } from "../proxy/types.js";
import { DEFAULT_RATE_LIMITS, ACCOUNT_USER_DEFAULTS, clampPercent, withInheritedSettings } from "../proxy/types.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";

export const DEFAULT_PROXY_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** Owner-only permissions for files/dirs that hold OAuth tokens or the proxy secret. */
const SECRET_FILE_MODE = 0o600;
const SECRET_DIR_MODE = 0o700;

export function ensureConfigDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: SECRET_DIR_MODE });
    return;
  }
  // Tighten an existing dir that may predate this hardening. No-op on Windows.
  try { chmodSync(CONFIG_DIR, SECRET_DIR_MODE); } catch { /* best effort */ }
}

/** The fs calls writeFileSecureSync makes. Injectable so tests can fail them. */
export interface SecureWriteFs {
  writeFileSync: typeof writeFileSync;
  chmodSync: typeof chmodSync;
  openSync: typeof openSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
  ftruncateSync: typeof ftruncateSync;
}

export interface SecureWriteOptions {
  fs?: SecureWriteFs;
  sleep?: (ms: number) => void;
  /** Picks the retry schedule; tests set it. */
  platform?: NodeJS.Platform;
}

/**
 * Waits between rename attempts. Windows refuses to replace a file while an
 * editor, indexer or antivirus scanner has it open, and Defender or the
 * search indexer often hold it for longer than a moment, so Windows retries
 * for about 1.6 s in all. The sleep blocks the process, so elsewhere the
 * schedule stays at 150 ms: there these errors do not clear by waiting, and
 * an EBUSY (a bind-mounted file) is written in place right after.
 */
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 500, 500];
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80];
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
/**
 * Rename failures that mean the target can only be written in place. A
 * Docker single-file bind mount pins the target's inode, so a rename onto it
 * fails with EBUSY (or EXDEV) every time.
 */
const IN_PLACE_WRITE_CODES = new Set(["EBUSY", "EXDEV"]);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Write through a symlink (a dotfiles-managed settings.json) instead of replacing the link. */
function resolveSymlink(path: string): string {
  try {
    return lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
  } catch {
    return path;
  }
}

/**
 * Atomic + private write for credential files: write a temp file as 0600
 * (umask can clear bits, so chmod defensively), then rename it over the
 * target. rename preserves the source inode's mode, so the destination ends
 * up 0600 even if it previously existed world-readable. On Windows `mode` is
 * largely ignored; the file lives under the user profile and is protected by
 * the profile ACL.
 *
 * The temp name is unique per write, so two processes saving at once never
 * share one. A rename that fails for a moment is retried; one that can never
 * succeed onto a bind-mounted file falls back to rewriting it in place.
 */
export function writeFileSecureSync(path: string, data: string, options: SecureWriteOptions = {}): void {
  const io: SecureWriteFs = options.fs ?? {
    writeFileSync, chmodSync, openSync, fsyncSync, closeSync, renameSync, unlinkSync, ftruncateSync,
  };
  const sleep = options.sleep ?? sleepSync;
  const delays = (options.platform ?? process.platform) === "win32"
    ? WINDOWS_RENAME_RETRY_DELAYS_MS
    : RENAME_RETRY_DELAYS_MS;
  const target = resolveSymlink(path);
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    io.writeFileSync(tmp, data, { encoding: "utf-8", mode: SECRET_FILE_MODE });
    try { io.chmodSync(tmp, SECRET_FILE_MODE); } catch { /* best effort */ }
    const fd = io.openSync(tmp, "r");
    try { fsyncFileBestEffort(fd, io.fsyncSync); } finally { io.closeSync(fd); }
    renameWithRetry(io, tmp, target, sleep, delays);
  } catch (error) {
    try { io.unlinkSync(tmp); } catch { /* never created, or already gone */ }
    if (!IN_PLACE_WRITE_CODES.has(errnoCode(error) ?? "")) throw error;
    writeInPlace(io, target, data);
  }
  try { io.chmodSync(target, SECRET_FILE_MODE); } catch { /* best effort */ }
}

function renameWithRetry(
  io: SecureWriteFs,
  from: string,
  to: string,
  sleep: (ms: number) => void,
  delays: readonly number[],
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      io.renameSync(from, to);
      return;
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !RENAME_RETRY_CODES.has(errnoCode(error) ?? "")) throw error;
      sleep(delay);
    }
  }
}

/** Not atomic, so only the last resort: the backup of accounts.json covers a torn write. */
function writeInPlace(io: SecureWriteFs, path: string, data: string): void {
  const fd = io.openSync(path, "r+");
  try {
    io.ftruncateSync(fd, 0);
    io.writeFileSync(fd, data, "utf-8");
    fsyncFileBestEffort(fd, io.fsyncSync);
  } finally {
    io.closeSync(fd);
  }
}

export function fsyncFileBestEffort(
  fd: number,
  sync: (fd: number) => void = fsyncSync,
): void {
  try { sync(fd); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EINVAL")) return;
    throw error;
  }
}

export function accountsFileExists(path?: string): boolean {
  return existsSync(path ?? ACCOUNTS_PATH);
}

export function readAccountsRaw(): unknown[] {
  return readRawFromPath(ACCOUNTS_PATH);
}

/** Notepad and PowerShell 5 save UTF-8 with a byte order mark, which JSON.parse rejects. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Describe a JSON.parse failure by position only. V8 quotes the offending
 * source text in its message, and in these files that text can be part of a
 * refresh token or the proxy secret, so it never reaches a terminal or a log.
 */
function describeJsonError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const where = /line \d+ column \d+/.exec(message)?.[0]
    ?? /position \d+/.exec(message)?.[0]
    ?? (/end of JSON input/.test(message) ? "unexpected end of file" : undefined);
  return where ? `it is not valid JSON (${where})` : "it is not valid JSON";
}

function isJsonObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function accountsBackupPath(path: string): string {
  return path + ".bak";
}

function unusableAccountsFile(path: string, detail: string, cause?: unknown): ConfigFileError {
  const backupPath = accountsBackupPath(path);
  return new ConfigFileError(path, detail, {
    ...(cause === undefined ? {} : { cause }),
    ...(existsSync(backupPath) ? { backupPath } : {}),
  });
}

/**
 * Read an accounts file. Only a missing file counts as empty. One that cannot
 * be read or parsed, or that is not an array of objects, throws: every write
 * is a read-modify-write of this one file, and treating it as empty made the
 * next save keep only its own records and delete every other account's
 * refresh token.
 */
function readAccountsFile(path: string): { records: AccountRecord[]; text?: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [] };
    throw unusableAccountsFile(path, `it cannot be read (${(error as Error).message})`, error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    // No `cause`: a logged cause would print V8's message, file excerpt included.
    throw unusableAccountsFile(path, describeJsonError(error));
  }
  if (!Array.isArray(parsed) || !parsed.every(isJsonObject)) {
    throw unusableAccountsFile(path, "it must contain a JSON array of account objects");
  }
  return { records: parsed as AccountRecord[], text };
}

function readRawFromPath(path: string): unknown[] {
  return readAccountsFile(path).records;
}

/** Deserialize Account[] from an explicit file path */
export function readAccountsFromPath(path: string): Account[] {
  return deserialize(readRawFromPath(path) as AccountRecord[]);
}

// Escritura atómica: escribe a .tmp y renombra — evita JSON corrupto si el proceso muere mid-write
export function writeAccountsAtomic(data: unknown[]): void {
  ensureConfigDir();
  writeAccountsAtomicToPath(ACCOUNTS_PATH, data);
}

function writeAccountsAtomicToPath(path: string, data: unknown[]): void {
  // Read again right before writing: a file that cannot be used throws here,
  // so neither it nor the usage history is ever rewritten from a bogus list.
  const previous = readAccountsFile(path);
  coordinateAccountWrite(
    path,
    previous.records,
    data as AccountRecord[],
    () => {
      if (previous.text !== undefined) backUpAccountsFile(path, previous.text);
      writeFileSecureSync(path, JSON.stringify(data, null, 2));
    },
  );
}

/**
 * Keep the last good version next to the file before replacing it. Best
 * effort: a backup that cannot be written must not block the save of a
 * rotated refresh token, which is lost for good if it never reaches disk.
 */
function backUpAccountsFile(path: string, text: string): void {
  try {
    writeFileSecureSync(accountsBackupPath(path), text);
  } catch (error) {
    console.warn(`Warning: could not back up ${path}: ${(error as Error).message}`);
  }
}

/**
 * Replace the Anthropic records in an accounts file, leaving every other
 * provider's records in it untouched.
 *
 * `path` defaults to `ACCOUNTS_PATH`, but a server started with
 * `--accounts <path>` must write back to the file it read: sending rotated
 * refresh tokens to the default file instead loses them on the next restart
 * *and* overwrites a file describing a different pool. Mirrors
 * `saveOpenAIAccountsToPath`, which has always taken the path.
 */
export function writeAnthropicAccountsPreservingOtherProviders(
  data: AccountRecord[],
  path: string = ACCOUNTS_PATH,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: SECRET_DIR_MODE });
  // Read from the same file being written, or the merge would carry another
  // file's non-Anthropic records into this one.
  const existing = readRawFromPath(path) as AccountRecord[];
  const nonAnthropic = existing.filter(a =>
    a.provider !== undefined && a.provider !== "anthropic_subscription"
  );
  writeAccountsAtomicToPath(path, [...data, ...nonAnthropic]);
}

export function upsertAccountRecord(record: AccountRecord, path = ACCOUNTS_PATH): void {
  mkdirSync(dirname(path), { recursive: true, mode: SECRET_DIR_MODE });
  const existing = readRawFromPath(path) as AccountRecord[];
  // Compare normalised providers: a Claude record written before provider
  // tags existed has none, and a strict comparison appended a tagged
  // duplicate next to it instead of replacing it.
  const sameAccount = (a: AccountRecord) =>
    a.id === record.id && normalizeAccountProvider(a) === normalizeAccountProvider(record);
  const previous = existing.find(sameAccount);
  const next = [
    ...existing.filter(a => !sameAccount(a)),
    // A re-authentication replaces credentials, not the operator's settings.
    previous ? withInheritedSettings(record, previous) : record,
  ];
  writeAccountsAtomicToPath(path, next);
}

/**
 * Remove the record with `id`. With `provider`, only a record of that provider
 * matches, so a caller that manages one provider cannot delete another's.
 */
export function removeAccountRecordById(
  id: string,
  path = ACCOUNTS_PATH,
  provider?: AccountProvider,
): AccountRecord | null {
  mkdirSync(dirname(path), { recursive: true, mode: SECRET_DIR_MODE });
  const existing = readRawFromPath(path) as AccountRecord[];
  const matches = (a: AccountRecord) =>
    a.id === id && (provider === undefined || normalizeAccountProvider(a) === provider);
  const removed = existing.find(matches) ?? null;
  if (!removed) return null;

  writeAccountsAtomicToPath(path, existing.filter(a => !matches(a)));
  return removed;
}

/**
 * Rename a stored account record in place, keeping every other field. The
 * uniqueness check spans ALL providers — both live in one accounts.json and
 * one URL namespace, so two records sharing an id would be unaddressable.
 * Returns the renamed record, or null if no record has `oldId`.
 */
export function renameAccountRecordById(oldId: string, newId: string): AccountRecord | null {
  ensureConfigDir();
  const existing = readAccountsRaw() as AccountRecord[];
  const target = existing.find(a => a.id === oldId) ?? null;
  if (!target) return null;
  if (newId !== oldId && existing.some(a => a.id === newId)) {
    throw new Error(`An account named "${newId}" already exists`);
  }

  target.id = newId;
  withUsageRename(ACCOUNTS_PATH, oldId, newId, () => writeAccountsAtomicToPath(ACCOUNTS_PATH, existing));
  return target;
}

export type AccountProvider = "anthropic_subscription" | "openai_subscription" | "xai_subscription";

function normalizeAccountProvider(record: AccountRecord): AccountProvider {
  if (record.provider === "openai_subscription") return "openai_subscription";
  if (record.provider === "xai_subscription") return "xai_subscription";
  return "anthropic_subscription";
}

export function migrateLegacyAccountProviders(path = ACCOUNTS_PATH): boolean {
  const records = readRawFromPath(path) as AccountRecord[];
  let changed = false;
  const migrated = records.map(record => {
    if (record.provider !== undefined) return record;
    changed = true;
    return { ...record, provider: "anthropic_subscription" as const };
  });
  if (changed) writeAccountsAtomicToPath(path, migrated);
  return changed;
}

export function setProviderAccountsEnabled(
  provider: AccountProvider,
  enabled: boolean,
  path = ACCOUNTS_PATH,
): number {
  const records = readRawFromPath(path) as AccountRecord[];
  let changed = 0;
  const next = records.map(record => {
    if (normalizeAccountProvider(record) !== provider) return record;
    changed++;
    return { ...record, provider: normalizeAccountProvider(record), enabled };
  });
  if (changed > 0) writeAccountsAtomicToPath(path, next);
  return changed;
}

/** Deserialize flat AccountRecord[] from the default path into runtime Account[] */
export function loadAccounts(): Account[] {
  return deserialize(readAccountsRaw() as AccountRecord[]);
}

/** Load OpenAI ChatGPT/Codex subscription accounts without mixing them into the Anthropic pool. */
export function loadOpenAIAccounts(path?: string): OpenAISubscriptionAccount[] {
  const records = readRawFromPath(path ?? ACCOUNTS_PATH) as AccountRecord[];
  return records
    .filter(a => a.provider === "openai_subscription")
    .map(a => ({
      id: a.id,
      provider: "openai_subscription" as const,
      accessToken: a.accessToken,
      // Refresh tokens are optional on the record only for Anthropic
      // `setup-token` credentials; OpenAI records always carry one.
      refreshToken: a.refreshToken ?? "",
      expiresAt: a.expiresAt,
      enabled: a.enabled !== false,
      // Without this the flag is lost on restart and the dead refresh token is
      // POSTed again from scratch — the whole point of persisting it.
      ...(a.authExpired === true ? { authExpired: true as const } : {}),
      ...(Array.isArray(a.scopes) ? { scopes: a.scopes } : {}),
      ...(a.sessionLimitPercent !== undefined ? { sessionLimitPercent: a.sessionLimitPercent } : {}),
      ...(a.weeklyLimitPercent !== undefined ? { weeklyLimitPercent: a.weeklyLimitPercent } : {}),
    }));
}

/** Persist OpenAI subscription accounts to an explicit accounts file, preserving
 *  every other provider's records already in that file. Shared by `saveOpenAIAccounts`
 *  (default path) and any caller bound to a custom `--accounts <path>`. */
export function saveOpenAIAccountsToPath(accounts: OpenAISubscriptionAccount[], path: string): void {
  ensureConfigDir();
  const existing = readRawFromPath(path) as AccountRecord[];
  const nonOpenAI = existing.filter(a => a.provider !== "openai_subscription");
  const records: AccountRecord[] = accounts.map(a => ({
    id: a.id,
    provider: "openai_subscription",
    accessToken: a.accessToken,
    refreshToken: a.refreshToken,
    expiresAt: a.expiresAt,
    scopes: a.scopes ?? ["openid", "profile", "email", "offline_access"],
    enabled: a.enabled,
    ...(a.authExpired ? { authExpired: true as const } : {}),
    ...(a.sessionLimitPercent !== undefined ? { sessionLimitPercent: a.sessionLimitPercent } : {}),
    ...(a.weeklyLimitPercent !== undefined ? { weeklyLimitPercent: a.weeklyLimitPercent } : {}),
  }));
  writeAccountsAtomicToPath(path, [...nonOpenAI, ...records]);
}

export function saveOpenAIAccounts(accounts: OpenAISubscriptionAccount[]): void {
  saveOpenAIAccountsToPath(accounts, ACCOUNTS_PATH);
}

export interface XaiSubscriptionAccount {
  id: string;
  provider: "xai_subscription";
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  enabled: boolean;
  scopes?: string[];
}

export function loadXaiAccounts(path?: string): XaiSubscriptionAccount[] {
  let records: AccountRecord[];
  try {
    records = readRawFromPath(path ?? ACCOUNTS_PATH) as AccountRecord[];
  } catch (error) {
    // The running proxy's health route reads this on every poll and has to
    // keep answering while the file is being repaired. Nothing is lost by
    // showing no xAI rows: every write re-reads the file and refuses to
    // replace one that cannot be used.
    if (error instanceof ConfigFileError) return [];
    throw error;
  }
  return records
    .filter(a => a.provider === "xai_subscription")
    .map(a => ({
      id: a.id,
      provider: "xai_subscription" as const,
      accessToken: a.accessToken,
      // See loadOpenAIAccounts: xAI records always carry a refresh token.
      refreshToken: a.refreshToken ?? "",
      expiresAt: a.expiresAt,
      enabled: a.enabled !== false,
      ...(Array.isArray(a.scopes) ? { scopes: a.scopes } : {}),
    }));
}

// ─── Proxy config (password, future settings) ─────────────────────────────────

/**
 * Client mode config — when present, this machine is acting as a CLIENT to a
 * remote (or local) CC-Router instance instead of running its own proxy.
 * Claude Code's ANTHROPIC_BASE_URL points at `remoteUrl`; Claude Desktop
 * (optionally) is intercepted via mitmproxy and redirected to the same URL.
 */
export interface ClientConfig {
  /** Full URL of the CC-Router server, e.g. "http://192.168.1.50:3456" or "https://proxy.example.com" */
  remoteUrl: string;
  /** Optional Bearer secret for authenticating against the remote proxy */
  remoteSecret?: string;
  /** True once `cc-router client connect --desktop` has successfully provisioned mitmproxy */
  desktopEnabled?: boolean;
  /** True when the mitmproxy interceptor is installed as an OS service (auto-starts on boot) */
  desktopAutoStart?: boolean;
}

/** Persisted run preferences — asked once on first `cc-router start`, reused afterwards. */
export interface RunPreferences {
  /** How the proxy runs: foreground terminal, detached background, or OS-level auto-start service */
  mode: "foreground" | "background" | "service";
  /** Bind to 0.0.0.0 (true) vs 127.0.0.1 (false) — true when serving other devices on the network */
  serverMode: boolean;
  /** Port to listen on (default 3456) */
  port: number;
  /** Automatically configure Claude Code (~/.claude/settings.json) to use the proxy on start */
  configureClaudeCode?: boolean;
}

export interface ManagedClaudeEnvValueBackup {
  existed: boolean;
  value?: string;
}

export interface ManagedClaudeEnvBackup {
  CLAUDE_STREAM_IDLE_TIMEOUT_MS: ManagedClaudeEnvValueBackup;
  CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: ManagedClaudeEnvValueBackup;
}

export interface ProxyConfig {
  proxySecret?: string;
  /** Extra hostnames the proxy answers to besides localhost, 127.0.0.1 and [::1]
   *  (Host header, port ignored), and accepts as browser Origin. Read at startup.
   *  Mostly needed without a proxySecret, e.g. "host.docker.internal": with one,
   *  only the Origin check on /cc-router/* is left. */
  allowedHosts?: string[];
  /** Upstream proxy request timeout in milliseconds. Default: 300000 (5 minutes). */
  proxyRequestTimeoutMs?: number;
  /** Deprecated typo-compatible alias for proxyRequestTimeoutMs. */
  proxyRequesTime?: number;
  /** Auto-update on patch/minor releases. Default: false (notify-only). Set to true to
   *  opt in to unattended installs from the npm registry. */
  autoUpdate?: boolean;
  /** Router-side failover/retry of upstream 429/5xx responses before the first
   *  relayed byte. Default: true. Set to false to opt out — every upstream
   *  failure then passes through unchanged and the client owns all retries. */
  autoFailover?: boolean;
  /** Default and alias model routing for Claude and OpenAI subscription providers. */
  modelRouting?: ModelRoutingConfig;
  /** Present only when this machine is in "client" mode (connected to a remote CC-Router) */
  client?: ClientConfig;
  /** Run preferences — asked once on first start, reused on subsequent starts */
  runPreferences?: RunPreferences;
  /** Original Claude watchdog values saved while CC-Router manages them. */
  claudeEnvBackup?: ManagedClaudeEnvBackup;
}

function parseProxyConfig(raw: string): ProxyConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    // No `cause`: a logged cause would print V8's message, which quotes the
    // file and with it possibly the proxy secret.
    throw new ConfigFileError(CONFIG_PATH, describeJsonError(error));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigFileError(CONFIG_PATH, "it must contain a JSON object");
  }
  return parsed as ProxyConfig;
}

/**
 * Read config for a read-modify-write operation.
 *
 * Unlike readConfig(), this deliberately propagates read and parse failures so
 * callers cannot replace an unreadable or malformed user config with defaults.
 * Every command that changes config.json reads it through here.
 */
export function readConfigStrict(): ProxyConfig {
  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ConfigFileError(CONFIG_PATH, `it cannot be read (${(err as Error).message})`, { cause: err });
  }
  return parseProxyConfig(raw);
}

/** Lenient reader for display and runtime defaults. Never feed its result to writeConfig. */
export function readConfig(): ProxyConfig {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return readConfigStrict();
  } catch (err) {
    const detail = err instanceof ConfigFileError ? err.detail : (err as Error).message;
    console.warn(`Warning: cannot use ${CONFIG_PATH}: ${detail}`);
    try {
      const backupPath = CONFIG_PATH + ".bak";
      copyFileSync(CONFIG_PATH, backupPath);
      console.warn(`  Backup saved to ${backupPath}`);
    } catch { /* best-effort backup */ }
    console.warn(`  Using default configuration for this session.`);
    return {};
  }
}

export function getProxyRequestTimeoutMs(): number {
  const { proxyRequestTimeoutMs, proxyRequesTime } = readConfig();
  const timeoutMs = proxyRequestTimeoutMs ?? proxyRequesTime;
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_PROXY_REQUEST_TIMEOUT_MS;
}

/**
 * Whether the router may retry upstream 429/5xx failures itself. Enabled
 * unless the config explicitly says `"autoFailover": false` — a missing or
 * malformed value keeps the default on, matching how the other optional
 * proxy settings degrade.
 */
export function getAutoFailoverEnabled(): boolean {
  return readConfig().autoFailover !== false;
}

function normalizeProxyConfig(cfg: ProxyConfig): ProxyConfig {
  const { proxyRequesTime, ...normalized } = cfg;
  const timeoutMs = normalized.proxyRequestTimeoutMs ?? proxyRequesTime;
  normalized.proxyRequestTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_PROXY_REQUEST_TIMEOUT_MS;
  return normalized;
}

export function writeConfig(cfg: ProxyConfig): void {
  // A config.json that exists but cannot be parsed is never replaced: `cfg`
  // then came from defaults, and saving it would drop the proxy secret,
  // client mode and model routing the file still holds.
  readConfigStrict();
  ensureConfigDir();
  // config.json holds proxySecret and client.remoteSecret — owner-only.
  writeFileSecureSync(CONFIG_PATH, JSON.stringify(normalizeProxyConfig(cfg), null, 2));
}

export function generateProxySecret(): string {
  return "cc-rtr-" + randomBytes(16).toString("hex");
}

// ─── Accounts ─────────────────────────────────────────────────────────────────

export function deserialize(records: AccountRecord[]): Account[] {
  return records.filter(a => a.provider === undefined || a.provider === "anthropic_subscription").map(a => ({
    id: a.id,
    tokens: {
      accessToken: a.accessToken,
      refreshToken: a.refreshToken,
      expiresAt: a.expiresAt,
      scopes: a.scopes ?? ["user:inference", "user:profile"],
    },
    // An authExpired account must come back unhealthy. `needsRefresh()` skips
    // it, so the startup refresh that would otherwise fail and clear `healthy`
    // never runs — and TokenPool.hardBlock() gates only on `enabled && healthy`,
    // so defaulting to true here would route live traffic to a dead token.
    healthy: a.authExpired !== true,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    lastUsed: 0,
    lastRefresh: 0,
    consecutiveErrors: 0,
    authExpired: a.authExpired === true,
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    enabled: a.enabled !== false,                         // default true
    sessionLimitPercent: a.sessionLimitPercent !== undefined
      ? clampPercent(a.sessionLimitPercent)
      : ACCOUNT_USER_DEFAULTS.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent !== undefined
      ? clampPercent(a.weeklyLimitPercent)
      : ACCOUNT_USER_DEFAULTS.weeklyLimitPercent,
  }));
}

/** Serialize runtime Account[] back to the flat on-disk AccountRecord[] shape. */
export function serialize(accounts: Account[]): AccountRecord[] {
  return accounts.map(a => ({
    id: a.id,
    provider: "anthropic_subscription",
    accessToken: a.tokens.accessToken,
    ...(a.tokens.refreshToken ? { refreshToken: a.tokens.refreshToken } : {}),
    expiresAt: a.tokens.expiresAt,
    scopes: a.tokens.scopes,
    enabled: a.enabled,
    sessionLimitPercent: a.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent,
    ...(a.authExpired ? { authExpired: true } : {}),
  }));
}
