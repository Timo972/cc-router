import { readFileSync } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { windowsPowerShell } from "../utils/windows-tools.js";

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
}

async function run(file: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(file, args, { windowsHide: true, timeout: 5_000 });
  return stdout;
}

export const defaultProcessIdentityDeps = (): ProcessIdentityDeps => ({
  platform: process.platform,
  run,
  readFile: path => readFileSync(path, "utf-8"),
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
      const out = await deps.run(windowsPowerShell(), [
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
 * This CLI's entry script, then the `start` command: what every way of
 * running the proxy puts on its command line. The daemon, the LaunchAgent,
 * the systemd unit and the Windows Run key all run `<node> <entry> start ...`;
 * a shell runs the npm bin link (`.../bin/cc-router start`) or a shim that
 * names `.../dist/cli/index.js`; Docker runs `node dist/cli/index.js start`
 * and a dev run `src/cli/index.ts start`. Other commands of the same CLI (the
 * `status` dashboard, `accounts`) and any other program, including tools
 * running inside a cc-router checkout, do not match.
 */
const PROXY_COMMAND =
  /(?:^|[\s"'\\/])(?:dist[\\/]cli[\\/]index\.js|src[\\/]cli[\\/]index\.ts|cc-router(?:\.js)?)["']?\s+start(?=\s|["']|$)/i;

/** Whether `commandLine` is a cc-router proxy (see PROXY_COMMAND). */
export function isProxyCommandLine(commandLine: string): boolean {
  return PROXY_COMMAND.test(commandLine);
}

/**
 * True when `pid` is a running cc-router proxy, judged by its command line
 * alone. A health answer on the recorded port proved nothing about the PID:
 * any proxy on that port (a foreground one, one in a container) answered for
 * a PID the OS had long given to another program.
 */
export async function isCcRouterProcess(
  pid: number,
  deps: ProcessIdentityDeps = defaultProcessIdentityDeps(),
): Promise<boolean> {
  const commandLine = await readCommandLine(pid, deps);
  return commandLine !== null && isProxyCommandLine(commandLine);
}
