import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageStore, UsageStoreLockedError } from "../usage/store.js";

const dirs: string[] = [];
const stores: UsageStore[] = [];
function directory() { const dir = mkdtempSync(join(tmpdir(), "usage-test-")); dirs.push(dir); return dir; }
function open(dir: string) { const store = UsageStore.open(dir); stores.push(store); return store; }
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("usage store", () => {
  it("replays cumulative observations and deduplicates revisions across restart", () => {
    const dir = directory(); const store = open(dir);
    const account = store.account("openai_subscription", "personal");
    const observation = { version: 1 as const, attemptId: "a", revision: 1, ts: "2026-01-01T00:00:00.000Z", accountKey: account.key, provider: account.provider, model: "fixture", complete: false,
      tokens: { input: 40, output: 0, cacheRead: 60, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 } };
    store.observe(observation); store.observe(observation); store.close();
    expect(UsageStore.read(dir).observations[0].tokens.input).toBe(40);
    const reopened = open(dir); reopened.observe(observation);
    reopened.observe({ ...observation, revision: 2, tokens: { ...observation.tokens, output: 20 }, complete: true });
    expect(reopened.snapshot().deltas.map(d => d.tokens.output)).toEqual([0, 20]);
    expect(reopened.snapshot().deltas.reduce((sum, d) => sum + d.tokens.input, 0)).toBe(40);
  });
});

import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import * as fs from "node:fs";
vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>() }));
import type { UsageObservation } from "../usage/types.js";
function observation(store: UsageStore, patch: Partial<UsageObservation> = {}): UsageObservation {
  const account = store.account("openai_subscription", "personal");
  return { version: 1, attemptId: "a", revision: 1, ts: "2026-01-01T00:00:00.000Z", accountKey: account.key, provider: account.provider, model: "fixture", complete: false,
    tokens: { input: 40, output: 0, cacheRead: 60, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, ...patch };
}
function journal(dir: string) { return join(dir, JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).journal); }
function tokenSum(store: UsageStore) { const s = store.snapshot(); return [...s.deltas, ...s.aggregates].reduce((sum, d) => sum + d.tokens.input + d.tokens.output, 0); }

it("rejects competing writers but allows read-only snapshots", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store));
  expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i);
  expect(UsageStore.read(dir).deltas).toHaveLength(1);
  store.close(); expect(open(dir).snapshot().deltas).toHaveLength(1);
});
it("recovers demonstrably dead writer claims from this host, not live or foreign ones", () => {
  const dir = directory(); const store = open(dir); store.close();
  const claim = `writer.${Buffer.from(hostname()).toString("hex")}.2147483647.dead.lock`;
  mkdirSync(join(dir, claim));
  const recovered = open(dir); expect(recovered.snapshot().warnings.join(" ")).toMatch(/unclean|dead|recover/i); recovered.close();
  expect(readdirSync(dir).filter(entry => entry.startsWith("writer."))).toEqual([]);
  // A claim from before heartbeats cannot show that a live PID is a reused one, so it still blocks.
  const live = join(dir, `writer.${Buffer.from(hostname()).toString("hex")}.${process.ppid}.live.lock`); mkdirSync(live);
  expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i); rmSync(live, { recursive: true });
  // Another host's PIDs are not ours to probe, and such a claim has no heartbeat to judge: it blocks.
  // The error names the owner and the manual way out, because no later start can clear it.
  const foreign = join(dir, `writer.${Buffer.from("other-host").toString("hex")}.2147483647.foreign.lock`); mkdirSync(foreign);
  const refused = (() => { try { UsageStore.open(dir); } catch (error) { return error as Error; } throw new Error("opened"); })();
  expect(refused).toBeInstanceOf(UsageStoreLockedError); expect(refused.message).toContain('PID 2147483647 on host "other-host"'); expect(refused.message).toContain(`delete the directory ${foreign}`);
  rmSync(foreign, { recursive: true }); expect(() => open(dir)).not.toThrow();
});
it("offline reads never repair a torn tail; writer recovery is visible after restart", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store)); store.close();
  const path = journal(dir); appendFileSync(path, '{"version":1,"type":'); const bytes = readFileSync(path);
  const read = UsageStore.read(dir); expect(read.deltas).toHaveLength(1); expect(read.health.status).toBe("degraded");
  expect(readFileSync(path)).toEqual(bytes);
  const recovered = open(dir); expect(recovered.snapshot().warnings.join(" ")).toMatch(/torn/i);
  expect(readdirSync(dir).filter(entry => entry.startsWith("gap-"))).toEqual([]); expect(UsageStore.read(dir).health.status).toBe("ok"); recovered.close();
  expect(UsageStore.read(dir).warnings.join(" ")).toMatch(/torn/i);
});
it("refuses interior corruption without overwriting history", () => {
  const dir = directory(); const store = open(dir); store.close(); const path = journal(dir);
  writeFileSync(path, '{}\n{"broken":\n'); const bytes = readFileSync(path);
  expect(() => UsageStore.read(dir)).toThrow(/corrupt|invalid/i);
  expect(() => UsageStore.open(dir)).toThrow(/corrupt|invalid/i);
  expect(readFileSync(path)).toEqual(bytes);
});
it("rejects invalid and decreasing counters and changed identity or frozen rates", () => {
  const store = open(directory()); const first = observation(store, { rates: { input: 2, output: 8, source: "fixture", effectiveDate: "2026-01-01" } }); store.observe(first);
  for (const value of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => store.observe({ ...first, revision: 2, tokens: { ...first.tokens, input: value } })).toThrow();
  }
  expect(() => store.observe({ ...first, revision: 2, tokens: { ...first.tokens, input: 39 } })).toThrow(/decreas/i);
  expect(() => store.observe({ ...first, revision: 2, rates: { ...first.rates!, input: 3 } })).toThrow(/rates|immutable/i);
  expect(() => store.observe({ ...first, revision: 2, model: "other" })).toThrow(/identity|immutable/i);
  expect(() => store.observe({ ...first, revision: 2, tokens: { ...first.tokens, cacheWrite5m: 1 } })).toThrow();
  expect(() => store.observe({ ...first, revision: 1, tokens: { ...first.tokens, output: 1 } })).toThrow(/revision|conflict/i);
  expect(tokenSum(store)).toBe(40);
});
it("freezes unknown rates, rejects oversized/private fields, and detaches input and returned state", () => {
  const store = open(directory()); const first = observation(store); store.observe(first); first.tokens.input = 900;
  expect(store.snapshot().observations[0].tokens.input).toBe(40);
  expect(() => store.observe({ ...observation(store), revision: 2, rates: { input: 2, output: 8, source: "x", effectiveDate: "2026-01-01" } })).toThrow(/rates|immutable/i);
  expect(() => store.observe({ ...observation(store), model: "x".repeat(5000) })).toThrow();
  expect(() => store.observe({ ...observation(store), prompt: "private" } as UsageObservation)).toThrow();
  const snapshot = store.snapshot(); snapshot.accounts[0].alias = "mutated";
  expect(store.snapshot().accounts[0].alias).toBe("personal");
});
it("preserves rename, in-flight key, retirement costs, and separates alias reuse", () => {
  const store = open(directory()); const old = store.account("openai_subscription", "personal");
  store.setSubscription("personal", 31, "2026-01-01");
  expect(store.rename(old.provider, "personal", "renamed").key).toBe(old.key);
  store.observe({ ...observation(store), accountKey: old.key });
  store.retire(old.provider, "renamed");
  expect(store.snapshot().subscriptions[0].to).toBeUndefined();
  expect(store.account(old.provider, "renamed").key).not.toBe(old.key);
  expect(store.snapshot().subscriptions[0].accountKey).toBe(old.key);
});
it("compacts completed deltas once, retains active revisions and completed tombstones", () => {
  const dir = directory(); let store = open(dir); const a = observation(store);
  store.observe(a); store.observe({ ...a, attemptId: "b", complete: true });
  store.compact(); expect(store.snapshot().observations).toHaveLength(1); expect(store.snapshot().aggregates).toHaveLength(1);
  expect(tokenSum(store)).toBe(80); store.close(); store = open(dir);
  store.observe({ ...a, attemptId: "b", complete: true });
  expect(() => store.observe({ ...a, attemptId: "b", revision: 2, complete: true })).toThrow(/complete|final/i);
  store.observe({ ...a, revision: 2, complete: true, tokens: { ...a.tokens, output: 10 } });
  store.compact(); store.compact(); store.close();
  store = open(dir); expect(tokenSum(store)).toBe(90); expect(store.snapshot().observations).toHaveLength(0);
});
it("keeps old generation authoritative when manifest publication fails", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true }));
  const old = readFileSync(join(dir, "manifest.json"), "utf8");
  const original = fs.renameSync; const mock = vi.spyOn(fs, "renameSync").mockImplementation((a,b) => { if (String(b).endsWith("manifest.json")) throw new Error("disk full"); return original(a,b); });
  try { expect(() => store.compact()).toThrow(/disk full/); } finally { mock.mockRestore(); }
  expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(old);
  expect(UsageStore.read(dir).deltas).toHaveLength(1); expect(store.snapshot().health.status).toBe("degraded");
});
it("postpones a compaction while a scan has the manifest open, without waiting for it or failing the store", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true })); const manifest = readFileSync(join(dir, "manifest.json"), "utf8"); const files = readdirSync(dir).sort();
  const original = fs.renameSync; const busy = () => { throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }); };
  const wait = vi.spyOn(Atomics, "wait"); const rename = vi.spyOn(fs, "renameSync").mockImplementation(busy);
  try {
    store.compact(); expect(rename).toHaveBeenCalledOnce(); expect(wait).not.toHaveBeenCalled(); expect(store.snapshot().health.status).toBe("ok");
    expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(manifest); expect(readdirSync(dir).sort()).toEqual(files);
    store.observe(observation(store, { attemptId: "next", complete: true })); rename.mockImplementation(original); store.compact();
    expect(UsageStore.read(dir).aggregates[0]?.tokens.input).toBe(80);
    // A lock that outlasts several compactions is reported instead of growing the journal in silence.
    store.observe(observation(store, { attemptId: "last", complete: true })); rename.mockImplementation(busy);
    store.compact(); store.compact(); store.compact(); expect(store.snapshot().health.status).toBe("ok");
    expect(() => store.compact()).toThrow(/EBUSY/); expect(store.snapshot().health.status).toBe("degraded");
  } finally { rename.mockRestore(); wait.mockRestore(); }
});
it.skipIf(process.platform === "win32")("fails a compaction at once on a permission error, which no retry clears", () => {
  const store = open(directory()); store.observe(observation(store, { complete: true }));
  const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" }); });
  try { expect(() => store.compact()).toThrow(/EACCES/); expect(rename).toHaveBeenCalledOnce(); } finally { rename.mockRestore(); }
});
it("keeps an old generation that a scan has open after publication, without failing the store", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true })); const oldPath = journal(dir); const original = fs.unlinkSync;
  const mock = vi.spyOn(fs, "unlinkSync").mockImplementation(path => { if (String(path) === oldPath) throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" }); return original(path); });
  try { store.compact(); } finally { mock.mockRestore(); }
  expect(existsSync(oldPath)).toBe(true); expect(store.snapshot().health.status).toBe("ok"); expect(UsageStore.read(dir).aggregates[0]?.tokens.input).toBe(40);
});
it("ignores orphan generations after publication and does not double count retained old files", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true }));
  const oldPath = journal(dir); const old = readFileSync(oldPath); store.compact(); writeFileSync(oldPath, old);
  writeFileSync(join(dir, "state-orphan.json"), "corrupt orphan");
  expect(UsageStore.read(dir).aggregates[0].tokens.input).toBe(40);
  expect(UsageStore.read(dir).deltas).toHaveLength(0);
});
it("uses owner-only modes and read-only missing directories remain absent", () => {
  const dir = directory(); const missing = join(dir, "missing");
  expect(UsageStore.read(missing).trackingSince).toBeUndefined(); expect(readdirSync(dir)).toEqual([]);
  const store = open(missing); store.setSubscription(store.account("openai_subscription", "p").key, 0, "2026-01-01");
  if (process.platform !== "win32") {
    expect(statSync(missing).mode & 0o777).toBe(0o700);
    for (const path of readdirSync(missing)) expect(statSync(join(missing, path)).mode & 0o077).toBe(0);
  }
});
it("surfaces append errors and refuses subsequent writes on an uncertain journal", () => {
  const store = open(directory()); const record = observation(store);
  const mock = vi.spyOn(fs, "writeSync").mockImplementation(() => { throw new Error("disk full"); });
  try { expect(() => store.observe(record)).toThrow(/disk full/); } finally { mock.mockRestore(); }
  expect(store.snapshot().deltas).toHaveLength(0); expect(store.snapshot().health.status).toBe("degraded");
  expect(() => store.observe(record)).toThrow(/unhealthy|failed|reopen/i);
});

it("does not revert subscription configuration when its file goes missing after compaction", () => {
  const dir = directory(); const store = open(dir); store.account("openai_subscription", "personal");
  store.setSubscription("personal", 31, "2026-01-01"); store.compact(); store.setSubscription("personal", 62, "2026-02-01"); store.close();
  rmSync(join(dir, "subscriptions.json"));
  expect(() => UsageStore.read(dir)).toThrow(/subscription|missing/i);
});
it("keeps a persistence failure visible to read-only readers and across clean close/reopen", () => {
  const dir = directory(); const store = open(dir); const record = observation(store);
  const mock = vi.spyOn(fs, "writeSync").mockImplementation(() => { throw new Error("disk full"); });
  try { expect(() => store.observe(record)).toThrow(); } finally { mock.mockRestore(); }
  expect(UsageStore.read(dir).health.status).toBe("degraded");
  store.close(); const recovered = open(dir).snapshot(); expect(recovered.health.status).toBe("ok"); expect(recovered.gaps?.some(gap => gap.end)).toBe(true);
});
it("retries a reader whose old generation is retired after it read the manifest", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true }));
  const oldState = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).state;
  const original = fs.readFileSync; let raced = false;
  const mock = vi.spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(path).endsWith(oldState) && !raced) { raced = true; store.compact(); }
    return (original as (...args: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readFileSync);
  try { const read = UsageStore.read(dir); expect(read.aggregates[0].tokens.input).toBe(40); expect(read.deltas).toEqual([]); } finally { mock.mockRestore(); }
});
it("keeps published compaction authoritative when old-file retirement fails", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true }));
  const oldPath = journal(dir); const original = fs.unlinkSync;
  const mock = vi.spyOn(fs, "unlinkSync").mockImplementation(path => { if (String(path) === oldPath) throw new Error("cleanup interrupted"); return original(path); });
  try { expect(() => store.compact()).toThrow(/interrupted/); } finally { mock.mockRestore(); }
  const read = UsageStore.read(dir); expect(read.deltas).toEqual([]); expect(read.aggregates[0].tokens.input).toBe(40);
  store.close(); const reopened = open(dir); reopened.compact(); expect(tokenSum(reopened)).toBe(40);
});
it("rejects malformed persisted aggregate and cross-account delta identity", () => {
  const dir = directory(); const store = open(dir); const a = observation(store); store.observe(a);
  const b = store.account("openai_subscription", "other"); store.compact(); store.close();
  const path = join(dir, JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).state);
  const state = JSON.parse(readFileSync(path, "utf8")); state.deltas[0].accountKey = b.key; writeFileSync(path, JSON.stringify(state));
  expect(() => UsageStore.read(dir)).toThrow(/delta|identity|invalid/i);
});
it("rejects an oversized unterminated record instead of treating arbitrary data as torn tail", () => {
  const dir = directory(); const store = open(dir); store.close(); appendFileSync(journal(dir), "x".repeat(65537));
  expect(() => UsageStore.read(dir)).toThrow(/oversized|size/i);
});
it("reports interrupted shutdown when reading a dead writer without mutating its claim", () => {
  const dir = directory(); const store = open(dir); store.close();
  const claim = join(dir, `writer.${Buffer.from(hostname()).toString("hex")}.2147483647.dead.lock`); mkdirSync(claim);
  expect(UsageStore.read(dir).health.status).toBe("degraded"); expect(statSync(claim).isDirectory()).toBe(true);
});
it("does not clone historical state on each observation or identity write", () => {
  const store = open(directory()); const a = observation(store); store.observe({ ...a, complete: true }); store.compact();
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    store.observe({ ...a, attemptId: "b" }); store.account("openai_subscription", "new-account");
    expect(clone.mock.calls.some(([value]) => value && typeof value === "object" && "observations" in value)).toBe(false);
  } finally { clone.mockRestore(); }
});
it("handles over ten thousand completed attempts without history-sized work per callback", () => {
  const dir = directory(); const store = open(dir); const a = observation(store, { complete: true });
  // Keep real journal writes/replay/compaction; remove only device-specific fsync latency.
  const sync = vi.spyOn(fs, "fsyncSync").mockImplementation(() => {});
  const start = performance.now();
  try {
    for (let i = 0; i < 10001; i++) store.observe({ ...a, attemptId: `done-${i}` });
    store.compact();
    for (let i = 0; i < 10001; i++) store.observe({ ...a, attemptId: `done-${i}` });
    for (let i = 1; i <= 1000; i++) store.observe({ ...a, attemptId: "active", complete: false, revision: i, tokens: { ...a.tokens, output: i } });
    expect(tokenSum(store)).toBe(10002 * 40 + 1000);
    store.close(); const reopened = open(dir);
    expect(tokenSum(reopened)).toBe(10002 * 40 + 1000);
    console.info(`usage-core benchmark: 11001 persisted observations + 10001 compacted duplicate callbacks + compaction/restart: ${Math.round(performance.now() - start)}ms (fsync stubbed)`);
  } finally { sync.mockRestore(); }
}, 30000);
it("retries concurrent alias plus subscription publication instead of reporting false corruption", () => {
  const dir = directory(); const store = open(dir); const original = fs.readFileSync; let raced = false;
  const mock = vi.spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(path).endsWith("subscriptions.json") && !raced) {
      raced = true; store.account("openai_subscription", "new"); store.setSubscription("new", 31, "2026-01-01");
    }
    return (original as (...args: unknown[]) => unknown)(path, ...args);
  }) as typeof fs.readFileSync);
  try { const read = UsageStore.read(dir); expect(read.accounts).toHaveLength(1); expect(read.subscriptions).toHaveLength(1); } finally { mock.mockRestore(); }
});
it("keeps recovery loss visible if truncation succeeds but recovery sync fails", () => {
  const dir = directory(); const store = open(dir); store.close(); appendFileSync(journal(dir), '{"partial":');
  const originalSync = fs.fsyncSync; let failed = false;
  const sync = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => { if (!failed && fs.fstatSync(fd).isFile()) { failed = true; throw new Error("recovery sync failed"); } return originalSync(fd); });
  try { expect(() => UsageStore.open(dir)).toThrow(/recovery sync/); } finally { sync.mockRestore(); }
  expect(UsageStore.read(dir).health.status).toBe("degraded");
});
it("records repeated torn-tail recoveries as distinct bounded gaps and permits later healthy savings", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01")); const dir = directory(); let store = open(dir);
    store.account("openai_subscription", "personal"); store.setSubscription("personal", 31, "2026-01-01"); store.close();
    vi.setSystemTime(new Date("2026-01-02")); appendFileSync(journal(dir), '{"partial":'); store = open(dir); store.close();
    vi.setSystemTime(new Date("2026-01-03")); appendFileSync(journal(dir), '{"partial":');
    expect(UsageStore.read(dir).health.status).toBe("degraded");
    store = open(dir); const state = store.snapshot();
    expect(state.health.status).toBe("ok"); expect(state.gaps?.filter(gap => gap.id.startsWith("torn-"))).toHaveLength(2);
    expect(queryUsage(state, { period: "day", date: "2026-01-04" }, "2026-01-05").costs.savingsUsd).toBe(-1);
  } finally { vi.useRealTimers(); }
});
import { queryUsage } from "../usage/query.js";
it("bounds a compacted torn-tail gap from the last known hour start, not its future end", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01")); const dir = directory(); const store = open(dir);
    vi.setSystemTime(new Date("2026-01-01T10:01:00.000Z")); store.observe(observation(store, { complete: true, ts: new Date().toISOString() })); store.compact(); store.close();
    vi.setSystemTime(new Date("2026-01-01T10:05:00.000Z")); appendFileSync(journal(dir), '{"partial":');
    expect(UsageStore.read(dir).gaps?.find(g => g.id.startsWith("torn-"))?.start).toBe("2026-01-01T10:00:00.000Z");
  } finally { vi.useRealTimers(); }
});

it("attributes an append failure across midnight to the lost observation's day", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z")); const dir = directory(); let store = open(dir);
    store.account("openai_subscription", "personal"); store.setSubscription("personal", 31, "2026-01-01");
    const record = observation(store, { ts: "2026-01-01T23:59:59.999Z", complete: true });
    vi.setSystemTime(new Date("2026-01-02T00:00:00.001Z"));
    const write = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => { throw new Error("boundary write failed"); });
    try { expect(() => store.observe(record)).toThrow(/boundary/); } finally { write.mockRestore(); }
    store.close(); vi.setSystemTime(new Date("2026-01-02T01:00:00.000Z")); store = open(dir);
    const previous = queryUsage(store.snapshot(), { period: "day", date: "2026-01-01" }, "2026-01-03");
    expect(previous.costs.coverage.trackingComplete).toBe(false); expect(previous.costs.savingsUsd).toBeNull();
    expect(queryUsage(store.snapshot(), { period: "day", date: "2026-01-03" }, "2026-01-04").costs.savingsUsd).toBe(-1);
  } finally { vi.useRealTimers(); }
});
it.each(["state-", "subscriptions.json", "manifest.json"])("recovers interrupted first %s publication without overwriting established history", failedFile => {
  const dir = directory(); const real = fs.renameSync;
  const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).split(/[\\/]/).at(-1)?.startsWith(failedFile)) throw new Error("initial publication failed");
    return real(from, to);
  });
  try { expect(() => UsageStore.open(dir)).toThrow(/initial publication/); } finally { rename.mockRestore(); }
  const recovered = open(dir); recovered.observe(observation(recovered, { complete: true })); recovered.close();
  expect(UsageStore.read(dir).deltas[0].tokens.input).toBe(40);
  fs.unlinkSync(join(dir, "manifest.json"));
  expect(() => UsageStore.open(dir)).toThrow(/manifest missing/);
});

it("compacts settled incomplete attempts while retaining provider-scoped daily coverage gaps", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01")); const dir = directory(); const store = open(dir);
    store.account("openai_subscription", "personal"); store.account("anthropic_subscription", "claude");
    store.setSubscription("personal", 0, "2026-01-01"); store.setSubscription("claude", 0, "2026-01-01");
    const partial = observation(store, { ts: "2026-01-02T12:00:00.000Z", settled: true, complete: false });
    store.observe(partial); store.compact();
    expect(store.snapshot().observations).toHaveLength(0);
    expect(store.snapshot().aggregates[0].tokens.input).toBe(40);
    const selected = queryUsage(store.snapshot(), { period: "day", date: "2026-01-02", providers: ["openai_subscription"] }, "2026-01-03");
    expect(selected.costs.coverage.trackingComplete).toBe(false); expect(selected.costs.savingsUsd).toBeNull();
    expect(queryUsage(store.snapshot(), { period: "day", date: "2026-01-02", providers: ["anthropic_subscription"] }, "2026-01-03").costs.savingsUsd).toBe(0);
    expect(() => store.observe({ ...partial, revision: 2 })).toThrow(/complete|settled/);
    store.close(); expect(UsageStore.read(dir).gaps?.some(g => g.provider === "openai_subscription")).toBe(true);
  } finally { vi.useRealTimers(); }
});

function tombstones(dir: string): string[] {
  const state = JSON.parse(readFileSync(join(dir, JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).state), "utf8"));
  return state.completedAttempts.map((entry: { attemptId: string }) => entry.attemptId);
}
it("deduplicates a late duplicate inside the tombstone window and prunes older tombstones without counting them again", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z")); const dir = directory(); let store = open(dir);
    const old = observation(store, { attemptId: "old", complete: true, ts: "2026-03-01T00:00:00.000Z" });
    store.observe(old); store.compact();
    vi.setSystemTime(new Date("2026-03-01T23:00:00.000Z"));
    const recent = { ...old, attemptId: "recent", ts: "2026-03-01T23:00:00.000Z" };
    store.observe(recent); store.compact();
    store.observe(old); expect(tokenSum(store)).toBe(80);
    vi.setSystemTime(new Date("2026-03-02T00:00:00.001Z")); store.compact();
    expect(tombstones(dir)).toEqual(["recent"]);
    store.observe(recent);
    expect(() => store.observe(old)).toThrow(/too old|deduplicat/i);
    expect(tokenSum(store)).toBe(80); expect(store.snapshot().health.status).toBe("ok");
    store.close(); store = open(dir);
    expect(() => store.observe(old)).toThrow(/too old|deduplicat/i);
    store.observe({ ...old, attemptId: "new", ts: "2026-03-02T00:00:00.001Z" }); expect(tokenSum(store)).toBe(120);
  } finally { vi.useRealTimers(); }
});
it("reads tombstones whose compaction time an older release never wrote and ages them from the next compaction", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z")); const dir = directory(); let store = open(dir);
    const done = observation(store, { complete: true }); store.observe(done); store.compact(); store.close();
    const path = join(dir, JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).state); const state = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(state.completedAttempts[0])).toEqual(["attemptId", "revision", "fingerprint"]);
    rmSync(path.replace("state-", "tombstones-"));
    vi.setSystemTime(new Date("2026-03-05T00:00:00.000Z")); store = open(dir); store.compact();
    expect(tombstones(dir)).toEqual(["a"]); store.observe(done); expect(tokenSum(store)).toBe(40);
    vi.setSystemTime(new Date("2026-03-06T00:00:00.001Z")); store.compact(); expect(tombstones(dir)).toEqual([]);
  } finally { vi.useRealTimers(); }
});
// 0.13.1 refuses a state file with any field it does not know ("Invalid usage field"). These are the
// fields of its parser (validateState, ledgerEntry and validateGap in src/usage/store.ts at 0.13.1).
const FIELDS_0_13_1 = {
  state: ["version", "trackingSince", "observations", "deltas", "aggregates", "accounts", "subscriptions", "warnings", "health", "completedAttempts", "gaps"],
  completedAttempts: ["attemptId", "revision", "fingerprint"],
  aggregates: ["accountKey", "provider", "model", "tokens", "rates", "start", "end"],
  deltas: ["accountKey", "provider", "model", "tokens", "rates", "attemptId", "ts"],
  gaps: ["id", "start", "end", "reason", "provider"],
};
it("writes history that 0.13.1 still reads after a downgrade, and keeps tombstone ages beside it", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z")); const dir = directory(); let store = open(dir);
    store.observe(observation(store, { attemptId: "pruned", complete: true, ts: "2026-03-01T00:00:00.000Z" })); store.compact();
    vi.setSystemTime(new Date("2026-03-02T12:00:00.000Z")); store.observe(observation(store, { attemptId: "active", ts: "2026-03-02T12:00:00.000Z" }));
    store.observe(observation(store, { attemptId: "kept", settled: true, ts: "2026-03-02T12:00:00.000Z" })); store.compact(); store.close();
    const path = join(dir, JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).state); const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const unknown = (value: object, known: string[]) => Object.keys(value).filter(key => !known.includes(key));
    expect(unknown(state, FIELDS_0_13_1.state)).toEqual([]);
    for (const name of ["completedAttempts", "aggregates", "deltas", "gaps"] as const) {
      const entries = state[name] as object[]; expect(entries.length, name).toBeGreaterThan(0);
      for (const entry of entries) expect(unknown(entry, FIELDS_0_13_1[name]), name).toEqual([]);
    }
    expect(JSON.parse(readFileSync(path.replace("state-", "tombstones-"), "utf8"))).toEqual({ version: 1, prunedThrough: "2026-03-01T00:00:00.000Z", compactedAt: [["kept", "2026-03-02T12:00:00.000Z"]] });
    // The ages survive the restart: "kept" is pruned on time, and "pruned" is still refused.
    store = open(dir); expect(() => store.observe(observation(store, { attemptId: "pruned", complete: true, ts: "2026-03-01T00:00:00.000Z" }))).toThrow(/too old|deduplicat/i);
    vi.setSystemTime(new Date("2026-03-03T12:00:00.001Z")); store.compact(); expect(tombstones(dir)).toEqual([]);
    expect(readdirSync(dir).filter(entry => entry.startsWith("tombstones-"))).toHaveLength(1);
    // A damaged file only costs the ages, never the history.
    store.close(); for (const entry of readdirSync(dir)) if (entry.startsWith("tombstones-")) writeFileSync(join(dir, entry), "{");
    expect(tokenSum(open(dir))).toBe(120);
  } finally { vi.useRealTimers(); }
});
it("still reads tombstone ages from the state file, where builds before the release kept them", () => {
  const dir = directory(); let store = open(dir); store.observe(observation(store, { complete: true })); store.compact(); store.close();
  const path = join(dir, JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).state); const state = JSON.parse(readFileSync(path, "utf8"));
  rmSync(path.replace("state-", "tombstones-")); state.prunedThrough = "2026-01-01T00:00:00.000Z"; state.completedAttempts[0].compactedAt = "2026-01-02T00:00:00.000Z"; writeFileSync(path, JSON.stringify(state));
  store = open(dir); store.compact(); expect(tombstones(dir)).toEqual([]); expect(tokenSum(store)).toBe(40);
});
it("names its claims so that 0.13.1 judges them by PID instead of refusing them for good", () => {
  const dir = directory(); open(dir);
  expect(writerClaims(dir)).toHaveLength(1);
  expect(/^writer\.([a-f0-9]+)\.(\d+)\.[a-zA-Z0-9-]+\.lock$/.exec(writerClaims(dir)[0]!)?.slice(1)).toEqual([Buffer.from(hostname()).toString("hex"), String(process.pid)]);
});
it("skips compaction when nothing changed since the last one", () => {
  const dir = directory(); const store = open(dir); store.observe(observation(store, { complete: true })); store.compact();
  const manifest = readFileSync(join(dir, "manifest.json"), "utf8"); const files = readdirSync(dir).sort();
  const clone = vi.spyOn(globalThis, "structuredClone"); const create = vi.spyOn(fs, "openSync");
  try { store.compact(); store.compact(); expect(clone).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); }
  finally { clone.mockRestore(); create.mockRestore(); }
  expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(manifest); expect(readdirSync(dir).sort()).toEqual(files);
  store.observe(observation(store, { attemptId: "next", complete: true })); store.compact();
  expect(readFileSync(join(dir, "manifest.json"), "utf8")).not.toBe(manifest); expect(tokenSum(store)).toBe(80);
});
it("group-commits observation fsyncs within 100 ms while identity writes and close sync at once", () => {
  vi.useFakeTimers(); const dir = directory(); const store = open(dir); const a = observation(store);
  const sync = vi.spyOn(fs, "fsyncSync");
  try {
    store.observe(a); store.observe({ ...a, revision: 2, tokens: { ...a.tokens, output: 5 } }); store.observe({ ...a, attemptId: "b" });
    expect(sync).not.toHaveBeenCalled(); expect(UsageStore.read(dir).observations).toHaveLength(2);
    vi.advanceTimersByTime(99); expect(sync).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(sync).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000); expect(sync).toHaveBeenCalledOnce();
    store.observe({ ...a, attemptId: "c" }); store.account("openai_subscription", "other"); expect(sync).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1000); expect(sync).toHaveBeenCalledTimes(2);
    store.observe({ ...a, attemptId: "d" }); store.close(); expect(sync).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1000); expect(sync).toHaveBeenCalledTimes(3);
  } finally { sync.mockRestore(); vi.useRealTimers(); }
  expect(UsageStore.read(dir).observations).toHaveLength(4);
});
it("fails the store and records the unsynced span when a deferred fsync fails", () => {
  vi.useFakeTimers(); const store = open(directory()); const a = observation(store);
  const sync = vi.spyOn(fs, "fsyncSync").mockImplementation(() => { throw new Error("EIO"); });
  try { store.observe(a); expect(() => vi.advanceTimersByTime(100)).not.toThrow(); } finally { sync.mockRestore(); vi.useRealTimers(); }
  expect(store.snapshot().health.status).toBe("degraded");
  expect(store.snapshot().gaps?.some(gap => gap.start === a.ts)).toBe(true);
  expect(() => store.observe({ ...a, attemptId: "b" })).toThrow(/failed|reopen/i);
});

function claim(dir: string, pid: number, ageMs = 0, host = "other-host"): string {
  const path = join(dir, `writer.${Buffer.from(host).toString("hex")}.${pid}.${pid}-fixture-hb.lock`); mkdirSync(path);
  const at = new Date(Date.now() - ageMs); fs.utimesSync(path, at, at); return path;
}
const writerClaims = (dir: string) => readdirSync(dir).filter(entry => entry.startsWith("writer."));
it("treats a heartbeating claim from this host as stale once its PID is gone or its heartbeat is old", () => {
  const dir = directory(); open(dir).close(); const realKill = process.kill.bind(process); const here = hostname();
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid === 4242) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); return realKill(pid, signal);
  }) as typeof process.kill);
  try {
    claim(dir, 2147483647, 0, here); let store = open(dir); expect(store.snapshot().warnings.join(" ")).toMatch(/unclean/i); store.close();
    // EPERM: the PID belongs to another user, perhaps a reused one. It owns the claim only while it heartbeats.
    const inaccessible = claim(dir, 4242, 0, here); expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i);
    const old = new Date(Date.now() - 31_000); fs.utimesSync(inaccessible, old, old);
    expect(UsageStore.read(dir).health.status).toBe("degraded");
    open(dir).close(); expect(writerClaims(dir)).toEqual([]);
    // A live PID with an old heartbeat is a reused PID or a hung writer.
    claim(dir, process.ppid, 31_000, here); store = open(dir); expect(store.snapshot().warnings.join(" ")).toMatch(/unclean/i); store.close();
    claim(dir, process.ppid, 0, here); expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i);
  } finally { kill.mockRestore(); }
});
it("judges another host's claim by its heartbeat alone, never by whether its PID exists here", () => {
  // Docker Desktop: a Windows host cannot see a live container's PID, so probing it reads as dead.
  const dir = directory(); open(dir).close();
  const container = claim(dir, 2147483647, 0, "container-host"); expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i);
  const old = new Date(Date.now() - 31_000); fs.utimesSync(container, old, old);
  const store = open(dir); expect(store.snapshot().warnings.join(" ")).toMatch(/unclean/i); store.close(); expect(writerClaims(dir)).toEqual([]);
});
it.each(["-hb", ".hb", ""])("treats a leftover claim from this host carrying this process's own PID as stale (%s)", suffix => {
  // A container restarted by `restart: unless-stopped` runs node as PID 1 again, and its last
  // heartbeat is seconds old: the claim of the crashed run looks live without this rule.
  const dir = directory(); open(dir).close();
  const leftover = join(dir, `writer.${Buffer.from(hostname()).toString("hex")}.${process.pid}.${randomUUID()}${suffix}.lock`); mkdirSync(leftover);
  const store = open(dir); expect(store.snapshot().warnings.join(" ")).toMatch(/unclean/i); expect(writerClaims(dir)).toHaveLength(1);
  expect(existsSync(leftover)).toBe(false);
  // The claim this process does own stays live while its store is open.
  expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i);
});
it("refreshes the owner's heartbeat and fences the owner whose stale claim another writer took over", () => {
  vi.useFakeTimers();
  try {
    const dir = directory(); const owner = open(dir); const ownerClaim = join(dir, writerClaims(dir)[0]!);
    vi.advanceTimersByTime(60_000);
    expect(Date.now() - statSync(ownerClaim).mtimeMs).toBeLessThanOrEqual(10_000);
    expect(() => UsageStore.open(dir)).toThrow(/locked|writer/i);
    const stalled = new Date(Date.now() - 31_000); fs.utimesSync(ownerClaim, stalled, stalled);
    const successor = open(dir); successor.observe(observation(successor, { complete: true }));
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
    expect(owner.snapshot().health.status).toBe("degraded");
    expect(() => owner.observe(observation(owner, { attemptId: "late" }))).toThrow(/failed|reopen/i);
    expect(() => owner.close()).not.toThrow(); successor.close();
    expect(UsageStore.read(dir).deltas).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});
it("refuses to compact over the generation of a writer that took over its stale claim", () => {
  const dir = directory(); const owner = open(dir); owner.observe(observation(owner, { complete: true }));
  const ownerClaim = join(dir, writerClaims(dir)[0]!); const stalled = new Date(Date.now() - 31_000); fs.utimesSync(ownerClaim, stalled, stalled);
  const successor = open(dir); const manifest = readFileSync(join(dir, "manifest.json"), "utf8");
  expect(() => owner.compact()).toThrow(/failed|reopen/i); expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(manifest);
  successor.compact(); expect(UsageStore.read(dir).aggregates[0]?.tokens.input).toBe(40);
});
/** A stall: the wall clock moves on while the owner's timers do not run, as after a laptop sleep. */
function stall(ms: number) { vi.setSystemTime(Date.now() + ms); }
it("checks its claim before the first write after a stall, so nothing is accepted that the new writer never sees", () => {
  vi.useFakeTimers();
  try {
    const dir = directory(); const since: string[] = []; const owner = UsageStore.open(dir, at => since.push(at)); stores.push(owner); const lastBeat = new Date().toISOString();
    const first = observation(owner); owner.observe(first); stall(31_000);
    const successor = open(dir); expect(tokenSum(successor)).toBe(40);
    // No timer has run: the owner has not had its next heartbeat yet.
    expect(() => owner.observe({ ...first, attemptId: "late", ts: new Date().toISOString() })).toThrow(UsageStoreLockedError);
    expect(() => owner.account("openai_subscription", "late")).toThrow(UsageStoreLockedError);
    expect(owner.snapshot().observations.map(entry => entry.attemptId)).toEqual(["a"]); expect(since).toEqual([lastBeat]); expect(owner.ownsClaim()).toBe(false);
    expect(owner.snapshot().gaps?.some(gap => gap.start === lastBeat)).toBe(true);
    successor.observe({ ...first, attemptId: "new" }); successor.compact(); expect(tokenSum(successor)).toBe(80); successor.close(); expect(UsageStore.read(dir).observations).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});
it("does not write subscription costs over those of the writer that took over", () => {
  vi.useFakeTimers();
  try {
    const dir = directory(); const owner = open(dir); observation(owner); stall(31_000); const successor = open(dir); successor.setSubscription("personal", 31, "2026-01-01");
    expect(() => owner.setSubscription("personal", 1, "2026-01-01")).toThrow(UsageStoreLockedError); expect(UsageStore.read(dir).subscriptions.map(entry => entry.monthlyUsd)).toEqual([31]);
  } finally { vi.useRealTimers(); }
});
it("dates the gap of a takeover back to the observation that was refused", () => {
  vi.useFakeTimers();
  try {
    const dir = directory(); const owner = open(dir); const first = observation(owner, { ts: new Date(Date.now() - 5_000).toISOString() }); stall(31_000); open(dir);
    expect(() => owner.observe(first)).toThrow(UsageStoreLockedError); expect(owner.snapshot().gaps?.some(gap => gap.start === first.ts)).toBe(true);
  } finally { vi.useRealTimers(); }
});
it("starts a new journal on takeover, so a write the old owner was in the middle of cannot damage the history", () => {
  vi.useFakeTimers();
  try {
    const dir = directory(); const owner = open(dir); owner.observe(observation(owner)); const old = journal(dir); const realWrite = fs.writeSync; let successor: UsageStore | undefined;
    // The owner checked its claim, then stalled before the write reached the journal. Both add the same alias.
    const write = vi.spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof fs.writeSync>) => {
      if (!successor) { stall(31_000); successor = open(dir); successor.account("openai_subscription", "same"); }
      return (realWrite as (...args: unknown[]) => number)(...args);
    }) as typeof fs.writeSync);
    try { owner.account("openai_subscription", "same"); } finally { write.mockRestore(); }
    expect(journal(dir)).not.toBe(old); expect(existsSync(old)).toBe(false);
    expect(UsageStore.read(dir).accounts.map(account => account.alias)).toEqual(["personal", "same"]); expect(tokenSum(successor!)).toBe(40);
    expect(() => owner.observe(observation(owner, { attemptId: "late" }))).toThrow(UsageStoreLockedError);
    owner.close(); successor!.close(); expect(open(dir).snapshot().accounts).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});
it("keeps the dead writer's gap when a takeover fails before it is published, and does not publish over a third writer", () => {
  vi.useFakeTimers();
  try {
    const dir = directory(); const owner = open(dir); owner.observe(observation(owner)); const manifest = readFileSync(join(dir, "manifest.json"), "utf8"); const lastBeat = new Date().toISOString(); stall(31_000);
    // Linux rounds a directory's time down, by up to a millisecond.
    const atLastBeat = (gap: { start: string }) => Math.abs(Date.parse(gap.start) - Date.parse(lastBeat)) <= 1;
    const original = fs.renameSync; const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to).endsWith("manifest.json")) throw new Error("disk full"); return original(from, to); });
    try { expect(() => UsageStore.open(dir)).toThrow(/disk full/); } finally { rename.mockRestore(); }
    expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(manifest); expect(writerClaims(dir)).toEqual([]); expect(UsageStore.read(dir).gaps?.some(gap => gap.id.startsWith("dead-") && atLastBeat(gap) && !gap.end)).toBe(true);
    // The second try stalls while it writes the new generation, and a third writer takes over from it.
    const create = fs.openSync; let third: UsageStore | undefined;
    const opened = vi.spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      if (!third && /tombstones-/.test(String(path))) { opened.mockImplementation(create); stall(31_000); third = open(dir); }
      return (create as (...args: unknown[]) => number)(path, ...rest);
    }) as typeof fs.openSync);
    try { expect(() => UsageStore.open(dir)).toThrow(UsageStoreLockedError); } finally { opened.mockRestore(); }
    third!.observe(observation(third!, { attemptId: "third" })); third!.close(); expect(UsageStore.read(dir).observations.map(entry => entry.attemptId)).toEqual(["a", "third"]);
    expect(UsageStore.read(dir).gaps?.some(gap => gap.id.startsWith("dead-") && gap.end && atLastBeat(gap))).toBe(true); expect(readdirSync(dir).filter(entry => /^(writer|revoked)\./.test(entry))).toEqual([]);
  } finally { vi.useRealTimers(); }
});
it("spends no file system call on its claim while the last heartbeat is recent", () => {
  vi.useFakeTimers(); const store = open(directory()); const first = observation(store); const touched = vi.spyOn(fs, "utimesSync"); const looked = vi.spyOn(fs, "statSync");
  try {
    for (let i = 0; i < 500; i++) store.observe({ ...first, attemptId: `a-${i}` });
    expect(touched).not.toHaveBeenCalled(); expect(looked).not.toHaveBeenCalled();
    stall(10_001); for (let i = 0; i < 500; i++) store.observe({ ...first, attemptId: `b-${i}` });
    expect(touched).toHaveBeenCalledOnce();
  } finally { touched.mockRestore(); looked.mockRestore(); vi.useRealTimers(); }
});
