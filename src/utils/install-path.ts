/** The file system calls this needs, passed in so it stays testable. */
export interface PnpmLinkFs {
  exists: (path: string) => boolean;
  /** Names in a folder. May throw when the folder cannot be read. */
  readdir: (path: string) => string[];
}

/** pnpm 11 and later name the link of a global package group after a SHA-256 hash. */
const GROUP_LINK = /^[0-9a-f]{64}$/;

/**
 * The path of this CLI that survives a pnpm update.
 *
 * pnpm's global bin shims start a copy that belongs to one version, and
 * `pnpm add -g` puts the new version next to it, moves a link and prunes the
 * old copy at once or later. A service definition or a restart that names the
 * old copy keeps running the old version, and stops working once it is gone.
 * The link follows every update:
 *
 * - up to pnpm 10:
 *   `<global>/5/.pnpm/@timo972+cc-router@<version>/node_modules/@timo972/cc-router/...`
 *   is linked from `<global>/5/node_modules/@timo972/cc-router`
 * - pnpm 11 and later:
 *   `<global>/v11/<install id>/node_modules/@timo972/cc-router/...`
 *   is linked from `<global>/v11/<hash>`, a link to the install folder. Early
 *   versions of pnpm 11 start the install folder, later ones the link.
 *
 * Returns `scriptPath` unchanged when it is in neither layout or the link does
 * not exist.
 */
export function stablePnpmEntry(scriptPath: string, fs: PnpmLinkFs): string {
  return groupLinkEntry(storeLinkEntry(scriptPath, fs), fs);
}

function storeLinkEntry(scriptPath: string, fs: PnpmLinkFs): string {
  const { sep, parts } = split(scriptPath);
  const store = parts.lastIndexOf(".pnpm");
  // .pnpm / <id> / node_modules / <name or @scope> [ / <name> ] / ...
  if (store < 0 || parts[store + 2] !== "node_modules") return scriptPath;
  const nameStart = store + 3;
  const nameLength = parts[nameStart]?.startsWith("@") ? 2 : 1;
  if (parts.length <= nameStart + nameLength) return scriptPath;
  // With pnpm 11 the store folder can itself be inside node_modules.
  const root = parts.slice(0, parts[store - 1] === "node_modules" ? store - 1 : store);
  const stable = [...root, "node_modules", ...parts.slice(nameStart)].join(sep);
  const linkDir = [...root, "node_modules", ...parts.slice(nameStart, nameStart + nameLength)].join(sep);
  return fs.exists(linkDir) && fs.exists(stable) ? stable : scriptPath;
}

function groupLinkEntry(scriptPath: string, fs: PnpmLinkFs): string {
  const { sep, parts } = split(scriptPath);
  const modules = parts.indexOf("node_modules");
  // v<layout version> / <install id> / node_modules / ...
  if (modules < 3 || !/^v\d+$/.test(parts[modules - 2]!) || GROUP_LINK.test(parts[modules - 1]!)) return scriptPath;
  const layout = parts.slice(0, modules - 1).join(sep);
  let names: string[];
  try {
    names = fs.readdir(layout);
  } catch {
    return scriptPath;
  }
  // The install folder may already be gone after an update, so the link is
  // found by what it contains. A package is in one group only.
  const linked = names
    .filter(name => GROUP_LINK.test(name))
    .map(name => [layout, name, ...parts.slice(modules)].join(sep))
    .filter(path => fs.exists(path));
  return linked.length === 1 ? linked[0]! : scriptPath;
}

function split(path: string): { sep: string; parts: string[] } {
  return { sep: path.includes("\\") ? "\\" : "/", parts: path.split(/[\\/]/) };
}
