import { existsSync, realpathSync } from "fs";
import { stablePnpmEntry } from "../utils/install-path.js";

export interface CliEntryDeps {
  /** process.argv[1]: the script path as the user's shell invoked it. */
  argv1: string | undefined;
  realpath: (path: string) => string;
  platform: NodeJS.Platform;
  exists: (path: string) => boolean;
}

const defaultDeps = (): CliEntryDeps => ({
  argv1: process.argv[1],
  realpath: path => realpathSync.native(path),
  platform: process.platform,
  exists: existsSync,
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
 * Under a pnpm global install both are the versioned store folder
 * (`.pnpm/@timo972+cc-router@<ver>/...`): pnpm's bin shim starts that path
 * directly. `pnpm add -g` orphans it and later prunes it, so the result is
 * mapped to pnpm's stable link (`<global>/node_modules/@timo972/cc-router/...`)
 * whenever that link exists.
 */
export function resolveCliEntry(currentEntry: string, deps: CliEntryDeps = defaultDeps()): string {
  return stablePnpmEntry(sameFileEntry(currentEntry, deps), deps.exists);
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
