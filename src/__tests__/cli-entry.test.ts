import { describe, expect, it } from "vitest";
import { resolveCliEntry, type CliEntryDeps } from "../daemon/cli-entry.js";

/**
 * `import.meta.url` is the realpath of the running module. Under a pnpm global
 * install that is the versioned store folder, which the next update deletes:
 * the plist, the systemd unit and the Run key then pointed at a missing file
 * and the service crash-looped at boot. The path the user's shell invoked
 * (process.argv[1]) is stable, and is preferred when it is the same file.
 */
const PNPM_STORE = "/Users/me/Library/pnpm/global/5/.pnpm/@timo972+cc-router@0.13.1/node_modules/@timo972/cc-router/dist/cli/index.js";
const PNPM_STABLE = "/Users/me/Library/pnpm/global/5/node_modules/@timo972/cc-router/dist/cli/index.js";

function deps(argv1: string | undefined, links: Record<string, string>, platform: NodeJS.Platform = "darwin"): CliEntryDeps {
  return {
    argv1,
    platform,
    realpath: path => {
      if (path in links) return links[path]!;
      if (Object.values(links).includes(path)) return path;
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
  };
}

describe("resolveCliEntry", () => {
  it("prefers the stable pnpm path over the versioned store path", () => {
    expect(resolveCliEntry(PNPM_STORE, deps(PNPM_STABLE, { [PNPM_STABLE]: PNPM_STORE }))).toBe(PNPM_STABLE);
  });

  it("prefers npm's bin link, which survives updates", () => {
    const real = "/usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js";
    expect(resolveCliEntry(real, deps("/usr/local/bin/cc-router", { "/usr/local/bin/cc-router": real }))).toBe("/usr/local/bin/cc-router");
  });

  it("follows a pnpm junction on Windows even when the drive letter case differs", () => {
    const store = "C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@timo972+cc-router@0.13.1\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const stable = "c:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const realpath = (path: string) => (path === stable ? store.toLowerCase() : path === store ? store : (() => { throw new Error("ENOENT"); })());

    expect(resolveCliEntry(store, { argv1: stable, platform: "win32", realpath })).toBe(stable);
    // The same comparison is case-sensitive elsewhere.
    expect(resolveCliEntry(store, { argv1: stable, platform: "linux", realpath })).toBe(store);
  });

  it("keeps the module path when argv[1] is another file (dev runs, node -e, a wrapper)", () => {
    expect(resolveCliEntry(PNPM_STORE, deps("/repo/src/cli/index.ts", { "/repo/src/cli/index.ts": "/repo/src/cli/index.ts", [PNPM_STORE]: PNPM_STORE })))
      .toBe(PNPM_STORE);
  });

  it("keeps the module path when argv[1] is missing or no longer exists", () => {
    expect(resolveCliEntry(PNPM_STORE, deps(undefined, {}))).toBe(PNPM_STORE);
    expect(resolveCliEntry(PNPM_STORE, deps("/gone/index.js", { [PNPM_STORE]: PNPM_STORE }))).toBe(PNPM_STORE);
  });
});
