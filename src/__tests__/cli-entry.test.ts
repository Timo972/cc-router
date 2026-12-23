import { describe, expect, it } from "vitest";
import { resolveCliEntry, type CliEntryDeps } from "../daemon/cli-entry.js";

/**
 * `import.meta.url` is the realpath of the running module. Under a pnpm global
 * install that is the versioned store folder, which `pnpm add -g` orphans and
 * later prunes: the plist, the systemd unit, the Run key and the daemon then
 * named a missing file and the service crash-looped at boot. pnpm's bin shim
 * passes that same store path as process.argv[1], so the stable link
 * `<global>/node_modules/@timo972/cc-router/...` has to be derived from it.
 */
const PNPM_STORE = "/Users/me/Library/pnpm/global/5/.pnpm/@timo972+cc-router@0.13.1/node_modules/@timo972/cc-router/dist/cli/index.js";
const PNPM_STABLE = "/Users/me/Library/pnpm/global/5/node_modules/@timo972/cc-router/dist/cli/index.js";
const PNPM_LINK = "/Users/me/Library/pnpm/global/5/node_modules/@timo972/cc-router";

function deps(
  argv1: string | undefined,
  links: Record<string, string>,
  options: { platform?: NodeJS.Platform; existing?: string[]; folder?: string[] } = {},
): CliEntryDeps {
  const existing = new Set(options.existing ?? []);
  return {
    argv1,
    platform: options.platform ?? "darwin",
    realpath: path => {
      if (path in links) return links[path]!;
      if (Object.values(links).includes(path)) return path;
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
    exists: path => existing.has(path),
    readdir: () => options.folder ?? [],
  };
}

describe("resolveCliEntry", () => {
  it("maps the versioned store path pnpm's shim starts to the stable link", () => {
    expect(resolveCliEntry(PNPM_STORE, deps(PNPM_STORE, { [PNPM_STORE]: PNPM_STORE }, { existing: [PNPM_LINK, PNPM_STABLE] })))
      .toBe(PNPM_STABLE);
  });

  it("keeps the store path when the stable link is gone", () => {
    expect(resolveCliEntry(PNPM_STORE, deps(PNPM_STORE, { [PNPM_STORE]: PNPM_STORE }))).toBe(PNPM_STORE);
  });

  it("maps a Windows pnpm store path too", () => {
    const store = "C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@timo972+cc-router@0.13.1\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const stable = "C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const link = "C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@timo972\\cc-router";

    expect(resolveCliEntry(store, deps(store, { [store]: store }, { platform: "win32", existing: [link, stable] }))).toBe(stable);
  });

  it("maps the install folder a pnpm 11 shim starts to the hash link that follows updates", () => {
    // Measured with pnpm 11.18: the shim starts global/v11/<install id>, which
    // `pnpm add -g` deletes, and the realpath is in the store. The service
    // definition has to name the link, or the next boot finds no file.
    const hash = "dd150f9b".repeat(8);
    const inFolder = (name: string) => `C:\\Users\\me\\AppData\\Local\\pnpm\\global\\v11\\${name}\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js`;
    const started = inFolder("a918-1a2a356301e");
    const store = "C:\\Users\\me\\AppData\\Local\\pnpm\\store\\v11\\links\\@timo972\\cc-router\\0.13.1\\5f3a\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const layout = { platform: "win32" as const, folder: ["a918-1a2a356301e", hash], existing: [inFolder(hash)] };

    expect(resolveCliEntry(store, deps(started, { [started]: store }, layout))).toBe(inFolder(hash));
    // Later pnpm 11 versions start the link itself.
    expect(resolveCliEntry(store, deps(inFolder(hash), { [inFolder(hash)]: store }, layout))).toBe(inFolder(hash));
  });

  it("prefers npm's bin link, which survives updates", () => {
    const real = "/usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js";
    expect(resolveCliEntry(real, deps("/usr/local/bin/cc-router", { "/usr/local/bin/cc-router": real }))).toBe("/usr/local/bin/cc-router");
  });

  it("matches argv[1] on Windows even when the drive letter case differs", () => {
    const real = "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const invoked = "c:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    const realpath = (path: string) => (path === invoked ? real.toLowerCase() : path === real ? real : (() => { throw new Error("ENOENT"); })());

    expect(resolveCliEntry(real, { argv1: invoked, platform: "win32", realpath, exists: () => false, readdir: () => [] })).toBe(invoked);
    // The same comparison is case-sensitive elsewhere.
    expect(resolveCliEntry(real, { argv1: invoked, platform: "linux", realpath, exists: () => false, readdir: () => [] })).toBe(real);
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
