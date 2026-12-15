import { realpathSync } from "fs";

export interface CliEntryDeps {
  /** process.argv[1]: the script path as the user's shell invoked it. */
  argv1: string | undefined;
  realpath: (path: string) => string;
  platform: NodeJS.Platform;
}

const defaultDeps = (): CliEntryDeps => ({
  argv1: process.argv[1],
  realpath: path => realpathSync.native(path),
  platform: process.platform,
});

/**
 * The CLI entry path to write into service definitions and to give the
 * background daemon.
 *
 * `currentEntry` comes from `import.meta.url`, which Node resolves to the
 * realpath. Under a pnpm global install that is the versioned store folder
 * (`.pnpm/@timo972+cc-router@<ver>/...`), which the next update removes; the
 * plist, systemd unit and Run key then pointed at a deleted file. The path the
 * process was started with (npm's bin link, pnpm's non-versioned
 * `global/5/node_modules/...`) survives updates, so it wins whenever it is the
 * same file. Anything else (a dev run, a missing path) keeps `currentEntry`.
 */
export function resolveCliEntry(currentEntry: string, deps: CliEntryDeps = defaultDeps()): string {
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
