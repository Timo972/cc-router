import { existsSync, readdirSync, realpathSync } from "fs";
import { stablePnpmEntry, type PnpmLinkFs } from "../utils/install-path.js";

export interface CliEntryDeps extends PnpmLinkFs {
  /** process.argv[1]: the script path as the user's shell invoked it. */
  argv1: string | undefined;
  realpath: (path: string) => string;
  platform: NodeJS.Platform;
}

const defaultDeps = (): CliEntryDeps => ({
  argv1: process.argv[1],
  realpath: path => realpathSync.native(path),
  platform: process.platform,
  exists: existsSync,
  readdir: path => readdirSync(path),
});

/**
 * The CLI entry path to write into service definitions and to give the
 * background daemon.
 *
 * `currentEntry` comes from `import.meta.url`, which Node resolves to the
 * realpath. The path the process was started with (npm's bin link) survives
 * updates, so it wins whenever it is the same file. Anything else (a dev run,
 * a missing path) keeps `currentEntry`.
 *
 * pnpm's global bin shim starts a folder that belongs to one version, or with
 * pnpm 11 to one install. `pnpm add -g` replaces that folder, so the result is
 * mapped to the link pnpm moves along (see stablePnpmEntry) whenever it exists.
 */
export function resolveCliEntry(currentEntry: string, deps: CliEntryDeps = defaultDeps()): string {
  return stablePnpmEntry(sameFileEntry(currentEntry, deps), deps);
}

function sameFileEntry(currentEntry: string, deps: CliEntryDeps): string {
  const candidate = deps.argv1;
  if (!candidate || candidate === currentEntry) return currentEntry;
  try {
    const a = deps.realpath(candidate);
    const b = deps.realpath(currentEntry);
    const same = deps.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    return same ? candidate : currentEntry;
  } catch {
    return currentEntry;
  }
}
