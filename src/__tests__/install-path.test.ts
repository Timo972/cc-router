import { describe, expect, it } from "vitest";
import { stablePnpmEntry, type PnpmLinkFs } from "../utils/install-path.js";

/** pnpm up to 10 never needs a folder listing. */
const files = (exists: (path: string) => boolean): PnpmLinkFs => ({ exists, readdir: () => [] });

describe("stablePnpmEntry", () => {
  const windowsStore =
    "C:\\Users\\u\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@timo972+cc-router@0.13.1\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
  const windowsStable =
    "C:\\Users\\u\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";

  it("maps the versioned store path of a Windows pnpm install to the global link", () => {
    expect(stablePnpmEntry(windowsStore, files(() => true))).toBe(windowsStable);
  });

  it("maps a POSIX store path the same way", () => {
    const store = "/home/u/.local/share/pnpm/global/5/.pnpm/@timo972+cc-router@0.13.1/node_modules/@timo972/cc-router/dist/cli/index.js";
    expect(stablePnpmEntry(store, files(() => true)))
      .toBe("/home/u/.local/share/pnpm/global/5/node_modules/@timo972/cc-router/dist/cli/index.js");
  });

  it("keeps the path when the link is missing", () => {
    expect(stablePnpmEntry(windowsStore, files(path => !path.includes("\\global\\5\\node_modules\\")))).toBe(windowsStore);
  });

  it("leaves npm installs and checkouts alone", () => {
    const npm = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    expect(stablePnpmEntry(npm, files(() => true))).toBe(npm);
    expect(stablePnpmEntry("/src/cc-router/dist/cli/index.js", files(() => true))).toBe("/src/cc-router/dist/cli/index.js");
  });
});

// Layout of real installs with pnpm 11.0.0, 11.18.0, 11.29.1 and 12.30.1.
describe("stablePnpmEntry with pnpm 11 and later", () => {
  const HASH = "dd150f9b71164ebb6311712fbc514f32e1e3cf445cef7a7d0bf7d55d8395487c";
  const OTHER_HASH = "25bf10e97412e00d2e6cd4d055c1427a1ca03be964c1d4117183687fe89373dd";
  const INSTALL = "2f60-1a2a356301e-6fe05ba93fe71c8d";
  const rest = "node_modules/@timo972/cc-router/dist/cli/index.js";
  const posix = "/home/u/.local/share/pnpm/global/v11";
  const windows = "C:\\Users\\u\\AppData\\Local\\pnpm\\bin\\..\\global\\v11";
  const win = (path: string) => path.replaceAll("/", "\\");

  function layout(root: string, names: string[], existing: string[]): PnpmLinkFs {
    return {
      exists: path => existing.includes(path),
      readdir: path => {
        if (path !== root) throw new Error(`ENOENT: ${path}`);
        return names;
      },
    };
  }

  it("maps the install folder to the link that follows updates", () => {
    const link = `${posix}/${HASH}/${rest}`;
    expect(stablePnpmEntry(`${posix}/${INSTALL}/${rest}`, layout(posix, [INSTALL, HASH, "pnpm-lock.yaml"], [link]))).toBe(link);
    const winLink = `${windows}\\${HASH}\\${win(rest)}`;
    expect(stablePnpmEntry(`${windows}\\${INSTALL}\\${win(rest)}`, layout(windows, [INSTALL, HASH], [winLink]))).toBe(winLink);
  });

  it("finds the link after the update has deleted the old install folder", () => {
    const link = `${posix}/${HASH}/${rest}`;
    const updated = layout(posix, ["a918-1a2a35653e4-abb5710500cd018f", HASH], [link]);
    expect(stablePnpmEntry(`${posix}/${INSTALL}/${rest}`, updated)).toBe(link);
  });

  it("ignores the links of other global packages, and does not guess between two", () => {
    const script = `${posix}/${INSTALL}/${rest}`;
    const link = `${posix}/${HASH}/${rest}`;
    expect(stablePnpmEntry(script, layout(posix, [OTHER_HASH, HASH], [link]))).toBe(link);
    expect(stablePnpmEntry(script, layout(posix, [OTHER_HASH], []))).toBe(script);
    expect(stablePnpmEntry(script, layout(posix, [OTHER_HASH, HASH], [link, `${posix}/${OTHER_HASH}/${rest}`]))).toBe(script);
  });

  it("keeps a path that already goes through the link, and one in an unreadable folder", () => {
    const link = `${posix}/${HASH}/${rest}`;
    expect(stablePnpmEntry(link, layout(posix, [HASH], [link]))).toBe(link);
    expect(stablePnpmEntry(`${posix}/${INSTALL}/${rest}`, layout("/elsewhere", [], []))).toBe(`${posix}/${INSTALL}/${rest}`);
  });

  it("maps a store inside the install folder through both links", () => {
    const store = `${posix}/${INSTALL}/node_modules/.pnpm/@timo972+cc-router@0.13.1/${rest}`;
    const link = `${posix}/${HASH}/${rest}`;
    const linkDir = `${posix}/${INSTALL}/node_modules/@timo972/cc-router`;
    expect(stablePnpmEntry(store, layout(posix, [INSTALL, HASH], [linkDir, `${posix}/${INSTALL}/${rest}`, link]))).toBe(link);
  });

  it("does not mistake a Node version folder for a pnpm layout", () => {
    const nvm = "/home/u/node/v24/lib/node_modules/@timo972/cc-router/dist/cli/index.js";
    expect(stablePnpmEntry(nvm, layout("/home/u/node/v24", ["lib", "bin"], [nvm]))).toBe(nvm);
  });
});
