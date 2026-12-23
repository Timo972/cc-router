import * as fs from "node:fs";

/**
 * Waits between rename attempts. Windows refuses to replace a file while an
 * editor, indexer or antivirus scanner has it open, and Defender or the
 * search indexer often hold it for longer than a moment, so Windows retries
 * for about 1.6 s in all. The sleep blocks the process, so elsewhere the
 * schedule stays at 150 ms.
 */
const WINDOWS_DELAYS_MS = [10, 20, 40, 80, 160, 320, 500, 500];
const DELAYS_MS = [10, 20, 40, 80];

export interface RenameRetryOptions {
  rename?: typeof fs.renameSync;
  sleep?: (ms: number) => void;
  /** Picks the errors and the schedule; tests set it. */
  platform?: NodeJS.Platform;
}

/**
 * Whether a failed rename or delete can succeed by waiting. Windows reports a
 * file another program has open as EPERM, EACCES or EBUSY. Elsewhere EPERM and
 * EACCES are about permissions, which no wait changes.
 */
export function isTemporaryFileLock(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || (platform === "win32" && (code === "EPERM" || code === "EACCES"));
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Rename, retrying while another program has the file open. Blocks the process while it waits. */
export function renameWithRetry(from: string, to: string, options: RenameRetryOptions = {}): void {
  const { rename = fs.renameSync, sleep = sleepSync, platform = process.platform } = options;
  const delays = platform === "win32" ? WINDOWS_DELAYS_MS : DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !isTemporaryFileLock(error, platform)) throw error;
      sleep(delay);
    }
  }
}
