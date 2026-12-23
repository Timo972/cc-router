/**
 * The path of this CLI that survives a pnpm update.
 *
 * pnpm's global bin shims start the versioned copy in its store:
 *   <global>/.pnpm/@timo972+cc-router@<version>/node_modules/@timo972/cc-router/dist/cli/index.js
 * `pnpm add -g` installs the new version next to it, moves the link
 *   <global>/node_modules/@timo972/cc-router
 * to the new copy, and later prunes the old one. A service definition or a
 * restart that names the versioned path keeps running the old version, and
 * stops working once it is pruned. The link path follows every update.
 *
 * Returns `scriptPath` unchanged when it is not inside a pnpm store or the
 * link does not exist.
 */
export function stablePnpmEntry(scriptPath: string, exists: (path: string) => boolean): string {
  const sep = scriptPath.includes("\\") ? "\\" : "/";
  const parts = scriptPath.split(/[\\/]/);
  const store = parts.lastIndexOf(".pnpm");
  // .pnpm / <id> / node_modules / <name or @scope> [ / <name> ] / ...
  if (store < 0 || parts[store + 2] !== "node_modules") return scriptPath;
  const nameStart = store + 3;
  const nameLength = parts[nameStart]?.startsWith("@") ? 2 : 1;
  if (parts.length <= nameStart + nameLength) return scriptPath;
  const stable = [
    ...parts.slice(0, store),
    "node_modules",
    ...parts.slice(nameStart),
  ].join(sep);
  const linkDir = [...parts.slice(0, store), "node_modules", ...parts.slice(nameStart, nameStart + nameLength)].join(sep);
  return exists(linkDir) && exists(stable) ? stable : scriptPath;
}
