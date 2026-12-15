import { describe, expect, it } from "vitest";
import { stablePnpmEntry } from "../utils/install-path.js";

describe("stablePnpmEntry", () => {
  const windowsStore =
    "C:\\Users\\u\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@timo972+cc-router@0.13.1\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
  const windowsStable =
    "C:\\Users\\u\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";

  it("maps the versioned store path of a Windows pnpm install to the global link", () => {
    expect(stablePnpmEntry(windowsStore, () => true)).toBe(windowsStable);
  });

  it("maps a POSIX store path the same way", () => {
    const store = "/home/u/.local/share/pnpm/global/5/.pnpm/@timo972+cc-router@0.13.1/node_modules/@timo972/cc-router/dist/cli/index.js";
    expect(stablePnpmEntry(store, () => true))
      .toBe("/home/u/.local/share/pnpm/global/5/node_modules/@timo972/cc-router/dist/cli/index.js");
  });

  it("keeps the path when the link is missing", () => {
    expect(stablePnpmEntry(windowsStore, path => !path.includes("\\global\\5\\node_modules\\"))).toBe(windowsStore);
  });

  it("leaves npm installs and checkouts alone", () => {
    const npm = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
    expect(stablePnpmEntry(npm, () => true)).toBe(npm);
    expect(stablePnpmEntry("/src/cc-router/dist/cli/index.js", () => true)).toBe("/src/cc-router/dist/cli/index.js");
  });
});
