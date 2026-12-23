/** Credential-free coordination between accounts.json and the usage identity journal.
 * Import direction deliberately excludes config/manager and runtime. */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { UsageStore, UsageStoreLockedError } from "./store.js";
import { boundedString, object, usageProvider, type UsageProvider } from "./types.js";
import { renameWithRetry } from "../utils/rename-with-retry.js";

export interface AccountAlias { id: string; provider?: UsageProvider }
interface Transition {
  version: 1;
  before: AccountAlias[];
  after: AccountAlias[];
  /** Older transition files always came from an existing accounts.json. */
  previousFileExisted?: boolean;
  rename?: { oldId: string; newId: string };
}
/** An account was to be added, removed or renamed while another live cc-router runs on the same
 * accounts. That router keeps its accounts in memory and rewrites accounts.json from there with
 * its next token refresh, which would silently undo the change. */
export class AccountsInUseError extends Error {
  constructor(cause: UsageStoreLockedError) {
    super("Cannot add, remove or rename accounts: another cc-router seems to be running with them and would undo the change. Nothing was saved. "
      + "Stop it (cc-router stop --keep-config), or set the PORT environment variable to its port so that this command reaches it, then try again. "
      + cause.message, { cause });
    this.name = "AccountsInUseError";
  }
}
const writers = new Map<string, { store: UsageStore; failed?: () => void }>();
const renameHints = new Map<string, { oldId: string; newId: string }>();
export function usageDirectoryForAccounts(accountsPath: string): string { return process.env.USAGE_DIR ?? join(dirname(accountsPath), "usage"); }
export function registerUsageWriter(directory: string, store: UsageStore, failed?: () => void): () => void {
  const key = resolve(directory); const owner = { store, failed };
  if (writers.has(key)) throw new Error("Usage writer already registered");
  writers.set(key, owner); return () => { if (writers.get(key) === owner) writers.delete(key); };
}
function aliases(records: readonly { id: string; provider?: string }[]): AccountAlias[] {
  return records.filter(r => r.provider !== "openai_api_key").map(r => ({ id: boundedString(r.id, "account alias", 128), provider: usageProvider(r.provider ?? "anthropic_subscription") })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
const equal = (a: readonly { id: string; provider?: string }[], b: readonly { id: string; provider?: string }[]) => JSON.stringify(aliases(a)) === JSON.stringify(aliases(b));
/** Change detection on the raw id and provider strings. Validating them here let one hand-edited id
 * (such as "work ") fail every credential save, token refreshes included; validation belongs to
 * the usage bookkeeping, which a credential write never waits for. */
function identities(records: readonly { id: string; provider?: string }[]): string {
  const list: readonly ({ id?: unknown; provider?: unknown } | null)[] = Array.isArray(records) ? records : [];
  return JSON.stringify(list.filter(r => r?.provider !== "openai_api_key").map(r => JSON.stringify([r?.id, r?.provider ?? "anthropic_subscription"])).sort());
}
const sameIdentities = (a: readonly { id: string; provider?: string }[], b: readonly { id: string; provider?: string }[]) => identities(a) === identities(b);
function syncDirectory(directory: string): void { if (process.platform === "win32") return; const fd = openSync(directory, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function atomicPrivate(file: string, text: string): void {
  const tmp = `${file}.usage-tmp`; const fd = openSync(tmp, "w", 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameWithRetry(tmp, file); syncDirectory(dirname(file));
}
function clearTransition(directory: string): void { unlinkSync(join(directory, "account-transition.json")); syncDirectory(directory); }
function readTransition(directory: string): Transition | undefined {
  const file = join(directory, "account-transition.json"); if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8"); if (text.length > 4 * 1024 * 1024) throw new Error("Invalid account transition size");
  const raw = object(JSON.parse(text), ["version", "before", "after", "previousFileExisted", "rename"]);
  if (raw.version !== 1 || !Array.isArray(raw.before) || !Array.isArray(raw.after)) throw new Error("Invalid account transition");
  if (raw.previousFileExisted !== undefined && typeof raw.previousFileExisted !== "boolean") throw new Error("Invalid account transition");
  const parse = (list: unknown[]): AccountAlias[] => aliases(list.map(row => { const r = object(row, ["id", "provider"]); return { id: boundedString(r.id, "alias", 128), provider: usageProvider(r.provider) }; }));
  const result: Transition = {
    version: 1,
    before: parse(raw.before),
    after: parse(raw.after),
    ...(raw.previousFileExisted === false ? { previousFileExisted: false } : {}),
  };
  if (raw.rename !== undefined) { const r = object(raw.rename, ["oldId", "newId"]); result.rename = { oldId: boundedString(r.oldId, "old alias", 128), newId: boundedString(r.newId, "new alias", 128) }; }
  return result;
}
export function reconcileUsageAccounts(store: UsageStore, records: readonly AccountAlias[]): void {
  const current = aliases(records);
  for (const account of store.snapshot().accounts) {
    if (!account.retired && !current.some(r => r.id === account.alias && r.provider === account.provider)) store.retire(account.provider, account.alias);
  }
  for (const account of current) store.account(account.provider!, account.id);
}
/** The renamed account, or undefined when the rename does not fit the transition's alias sets. */
function renameSource(transition: Transition): AccountAlias | undefined {
  if (!transition.rename) return undefined;
  const { oldId, newId } = transition.rename;
  const source = transition.before.find(a => a.id === oldId);
  return source && transition.after.some(a => a.id === newId && a.provider === source.provider) ? source : undefined;
}
function applyRename(store: UsageStore, transition: Transition, committed: boolean): void {
  if (!transition.rename) return;
  const { oldId, newId } = transition.rename;
  const source = renameSource(transition); if (!source) throw new Error("Invalid rename transition");
  const from = committed ? oldId : newId; const to = committed ? newId : oldId;
  const accounts = store.snapshot().accounts;
  const old = accounts.find(a => !a.retired && a.provider === source.provider && a.alias === from);
  const next = accounts.find(a => !a.retired && a.provider === source.provider && a.alias === to);
  if (old && next && old.key !== next.key) throw new Error("Conflicting identity transition");
  if (old) store.rename(source.provider!, from, to);
  else if (!next) throw new Error("Missing identity for account transition");
}
export function recoverAccountTransition(store: UsageStore, directory: string, records: readonly AccountAlias[]): void {
  const transition = readTransition(directory); if (!transition) return;
  const committed = equal(records, transition.after);
  if (!committed && !equal(records, transition.before)) throw new Error("Account transition cannot be resolved against configured aliases");
  applyRename(store, transition, committed);
  reconcileUsageAccounts(store, records);
  clearTransition(directory);
}
/** Startup recovery always lets the writer start. A transition that can no longer be resolved
 * against the configured accounts (it outlived later account changes, or its file is damaged) is
 * dropped, the span since it was written becomes a collection gap, and the caller's reconciliation
 * retires and creates aliases from the configuration. A storage error still fails and keeps it. */
export function recoverAccountTransitionOnStart(store: UsageStore, directory: string, records: readonly AccountAlias[]): void {
  aliases(records); // An invalid configuration is not the transition's fault: it fails as before.
  try { recoverAccountTransition(store, directory, records); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== undefined) throw error; }
  const file = join(directory, "account-transition.json");
  store.addClosedGap(new Date(Math.min(statSync(file).mtimeMs, Date.now())).toISOString(), "Account changes could not be matched to usage history; account identities were reconciled from the configured accounts.");
  clearTransition(directory);
}
/** After a change the store could not journal, a pending transition must still describe
 * accounts.json, or every later start refuses it. The side the old file matched becomes the
 * aliases just saved, so the next start resolves the transition as it would have before this
 * change; a rename survives only while it still fits. A transition that matched neither side
 * stays as it is, for the startup safety net. */
function retargetPendingTransition(directory: string, previous: readonly { id: string; provider?: string }[], next: readonly { id: string; provider?: string }[]): void {
  const pending = readTransition(directory); if (!pending) return;
  const side = equal(previous, pending.after) ? "after" : equal(previous, pending.before) ? "before" : undefined;
  if (!side) return;
  const retargeted: Transition = side === "after" ? { ...pending, after: aliases(next) } : { ...pending, before: aliases(next) };
  if (side === "before") delete retargeted.previousFileExisted; // accounts.json exists now.
  if (retargeted.rename && !renameSource(retargeted)) delete retargeted.rename;
  const file = join(directory, "account-transition.json"); const { atime, mtime } = statSync(file);
  atomicPrivate(file, JSON.stringify(retargeted));
  utimesSync(file, atime, mtime); // A gap recorded for this transition starts when it was first written.
}
/** Supply explicit rename intent: never infer identity from tokens, profiles, or one add+delete. */
export function withUsageRename<T>(accountsPath: string, oldId: string, newId: string, persist: () => T): T {
  const key = resolve(accountsPath); if (renameHints.has(key)) throw new Error("Account rename already in progress");
  renameHints.set(key, { oldId, newId }); try { return persist(); } finally { renameHints.delete(key); }
}
export function coordinateAccountWrite(accountsPath: string, previous: readonly { id: string; provider?: string }[], next: readonly { id: string; provider?: string }[], persist: () => void): void {
  const directory = usageDirectoryForAccounts(accountsPath);
  // Writes that keep every account (tokens, settings) have no identity effects and never depend on
  // history availability, not even on who holds it. They usually carry a rotated refresh token whose
  // predecessor is already void: refusing one loses that login for certain.
  if (sameIdentities(previous, next) || !existsSync(directory)) { persist(); return; }
  // A store that another writer took over is no longer ours: ask who holds it now, like anyone else.
  const owner = writers.get(resolve(directory)); const registered = owner?.store.ownsClaim() ? owner : undefined;
  let store: UsageStore | undefined;
  let before: AccountAlias[]; let after: AccountAlias[];
  try {
    before = aliases(previous); after = aliases(next);
    store = registered?.store ?? UsageStore.open(directory);
    recoverAccountTransition(store, directory, before);
    reconcileUsageAccounts(store, before);
  } catch (error) {
    if (!registered) { try { store?.close(); } catch { /* The store keeps its own uncertainty markers. */ } }
    if (error instanceof UsageStoreLockedError) throw new AccountsInUseError(error);
    // Otherwise credential writes never wait for usage history (a damaged store, an unresolved
    // transition, an account id the history rejects). Nothing is journaled for this change; the
    // next router start reconciles the usage accounts with accounts.json, and a pending
    // transition is retargeted to the saved aliases for its recovery.
    console.warn(`Warning: usage history bookkeeping skipped for this account change (${error instanceof Error ? error.message : String(error)}); it is reconciled when the router next starts.`);
    persist();
    try { retargetPendingTransition(directory, previous, next); }
    catch { /* The next start drops a transition that no longer matches and records a gap. */ }
    return;
  }
  try {
    const previousFileExisted = existsSync(accountsPath);
    const transition: Transition = {
      version: 1,
      before,
      after,
      ...(previousFileExisted ? {} : { previousFileExisted: false }),
      ...(renameHints.has(resolve(accountsPath)) ? { rename: renameHints.get(resolve(accountsPath))! } : {}),
    };
    // Memory only. Credentials are never written into the transition sidecar.
    const previousText = previousFileExisted ? readFileSync(accountsPath, "utf8") : undefined;
    atomicPrivate(join(directory, "account-transition.json"), JSON.stringify(transition));
    try {
      applyRename(store, transition, true);
      persist();
      // Writers fsync the credentials file, not its directory, so the rename that publishes it is
      // still volatile. The alias journal below is fsync'd; retiring the sidecar before this sync
      // let a power loss keep the new alias while accounts.json reverted to the old entry.
      syncDirectory(dirname(accountsPath));
    } catch (error) {
      // A writer (or the directory fsync) can throw after publication. Restore credentials before the alias.
      try {
        if (existsSync(accountsPath) && sameIdentities(JSON.parse(readFileSync(accountsPath, "utf8")) as AccountAlias[], next)) {
          if (previousFileExisted) {
            atomicPrivate(accountsPath, previousText!);
          } else {
            unlinkSync(accountsPath);
            syncDirectory(dirname(accountsPath));
          }
        }
        if (store.snapshot().health.status !== "ok") throw new Error("Usage transition needs recovery");
        applyRename(store, transition, false);
        clearTransition(directory);
      } catch { registered?.failed?.(); /* Retain pending intent for deterministic restart recovery. */ }
      throw error;
    }
    // Credential publication is committed. Do not tell callers to roll their pools back if
    // retirement/addition fails: retain the pending record and expose unavailable history.
    try { reconcileUsageAccounts(store, after); clearTransition(directory); }
    catch { registered?.failed?.(); }
  } finally { if (!registered) store.close(); }
}
