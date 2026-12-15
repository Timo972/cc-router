import { readFileSync } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * Is a PID really cc-router? A PID file or lock file outlives its process
 * (kill -9, TerminateProcess, a reboot), and the OS hands the number to
 * something else. Signalling it then kills an unrelated program.
 */

export interface ProcessIdentityDeps {
  platform: NodeJS.Platform;
  /** Runs `file args` without a shell and resolves with its stdout. */
  run: (file: string, args: string[]) => Promise<string>;
  readFile: (path: string) => string;
  answersHealth: (port: number) => Promise<boolean>;
}

/** Whether a cc-router proxy answers its health endpoint on `port`. */
export async function answersHealth(port: number, timeoutMs = 1_000): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${port}/cc-router/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function run(file: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(file, args, { windowsHide: true, timeout: 5_000 });
  return stdout;
}

export const defaultProcessIdentityDeps = (): ProcessIdentityDeps => ({
  platform: process.platform,
  run,
  readFile: path => readFileSync(path, "utf-8"),
  answersHealth: port => answersHealth(port),
});

/** The command line of `pid`, or null when it cannot be read. */
export async function readCommandLine(
  pid: number,
  deps: ProcessIdentityDeps = defaultProcessIdentityDeps(),
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (deps.platform === "linux") {
      // NUL-separated argv; no subprocess, and present even in minimal images.
      return deps.readFile(`/proc/${pid}/cmdline`).split("\0").join(" ").trim() || null;
    }
    if (deps.platform === "win32") {
      const out = await deps.run("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
      ]);
      return out.trim() || null;
    }
    const out = await deps.run("ps", ["-o", "command=", "-p", String(pid)]);
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * True when `pid` is a cc-router process: the proxy answers on the port it
 * recorded, or the process's command line names cc-router.
 */
export async function isCcRouterProcess(
  pid: number,
  port: number | undefined,
  deps: ProcessIdentityDeps = defaultProcessIdentityDeps(),
): Promise<boolean> {
  if (port !== undefined && await deps.answersHealth(port)) return true;
  const commandLine = await readCommandLine(pid, deps);
  return commandLine !== null && /cc-router/i.test(commandLine);
}
