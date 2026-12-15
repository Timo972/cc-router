import { renameSync, statSync } from "fs";

/** A log above this size is moved aside when the daemon or service starts. */
export const LOG_ROTATE_BYTES = 10 * 1024 * 1024;

export interface LogRotationFs {
  statSync: (path: string) => { size: number };
  renameSync: (from: string, to: string) => void;
}

/**
 * Move an oversized log to `<log>.1` (replacing an older `.1`) before a start
 * opens it for appending. The daemon log gets a line per request and used to
 * grow forever. One generation is kept, so `cc-router logs` keeps reading the
 * live file. When the rename fails (Windows refuses while another process has
 * the file open) rotation is skipped and the next start tries again.
 */
export function rotateLogIfLarge(
  path: string,
  maxBytes: number = LOG_ROTATE_BYTES,
  fs: LogRotationFs = { statSync, renameSync },
): boolean {
  let size: number;
  try {
    size = fs.statSync(path).size;
  } catch {
    return false; // no log yet
  }
  if (size <= maxBytes) return false;
  try {
    fs.renameSync(path, `${path}.1`);
    return true;
  } catch {
    return false;
  }
}
