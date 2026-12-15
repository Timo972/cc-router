import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../utils/platform.js";

/**
 * The interceptor manager runs mitmdump, OS services and certificate tools.
 * Every process call is faked here and HOME points at a temporary directory,
 * so nothing touches the real ~/.cc-router, services, registry or trust store.
 */

const state = vi.hoisted(() => ({
  platform: "linux" as Platform,
  calls: [] as Array<{ cmd: string; args: string[] }>,
  respond: (_cmd: string, _args: string[]): { stdout: string; stderr: string } | Error => ({ stdout: "", stderr: "" }),
}));

vi.mock("../utils/platform.js", () => ({
  detectPlatform: () => state.platform,
  isWindows: () => state.platform === "windows",
  isMacos: () => state.platform === "macos",
}));

vi.mock("child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("child_process")>();
  const execFile = (cmd: string, args: string[], ...rest: unknown[]) => {
    const callback = rest.find(arg => typeof arg === "function") as (error: Error | null, result?: unknown) => void;
    state.calls.push({ cmd, args });
    const result = state.respond(cmd, args);
    queueMicrotask(() => result instanceof Error ? callback(result) : callback(null, result));
  };
  const execFileSync = (cmd: string, args: string[]) => {
    state.calls.push({ cmd, args });
    return "";
  };
  const spawn = () => { throw new Error("spawn is not expected in these tests"); };
  return { ...actual, default: { ...actual, execFile, execFileSync, spawn }, execFile, execFileSync, spawn };
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shippedAddon = join(repoRoot, "src", "interceptor", "addon.py");
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home: string;
let manager: typeof import("../interceptor/mitmproxy-manager.js");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "cc-router-interceptor-"));
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows; the module
  // derives every path from it on import.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  manager = await import("../interceptor/mitmproxy-manager.js");
});

afterAll(() => {
  process.env.HOME = savedEnv.HOME;
  process.env.USERPROFILE = savedEnv.USERPROFILE;
  if (savedEnv.HOME === undefined) delete process.env.HOME;
  if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  state.calls = [];
  state.respond = () => ({ stdout: "", stderr: "" });
  rmSync(join(home, ".cc-router"), { recursive: true, force: true });
});

const addonPath = () => join(home, ".cc-router", "interceptor", "addon.py");
const pidPath = () => join(home, ".cc-router", "interceptor", "mitmdump.pid");

describe("writeAddonScript", () => {
  it("writes the shipped addon.py with the target and secret embedded", () => {
    manager.writeAddonScript("http://localhost:4567", "s3cret");
    const expected = readFileSync(shippedAddon, "utf-8")
      .replace('"http://localhost:3456"', '"http://localhost:4567"')
      .replace('os.environ.get("CC_ROUTER_SECRET", "")', 'os.environ.get("CC_ROUTER_SECRET", "s3cret")');
    expect(readFileSync(addonPath(), "utf-8")).toBe(expected);
  });

});

describe("resolveAddonSourcePath", () => {
  it("finds addon.py next to the module when running from src/", () => {
    expect(manager.resolveAddonSourcePath(join(repoRoot, "src", "interceptor"))).toBe(shippedAddon);
  });

  it("finds the shipped src/interceptor/addon.py when running from dist/", () => {
    // tsc never copies .py files, so dist/interceptor has no addon.py.
    expect(manager.resolveAddonSourcePath(join(repoRoot, "dist", "interceptor"))).toBe(shippedAddon);
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as { files: string[] };
    expect(pkg.files).toContain("dist/");
    expect(pkg.files).toContain("src/interceptor/addon.py");
  });

  it("fails loudly instead of writing a stale copy when the addon is missing", () => {
    const empty = mkdtempSync(join(tmpdir(), "cc-router-no-addon-"));
    try {
      expect(() => manager.resolveAddonSourcePath(join(empty, "dist", "interceptor"))).toThrow(/addon/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
