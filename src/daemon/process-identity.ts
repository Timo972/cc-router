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

/**
 * What PM2 turns that command line into on Linux and macOS. Its wrapper sets
 * `process.title = "node " + <script>` (ProcessContainerFork.js), which
 * overwrites argv: the whole line is then the script path, without `start`.
 * The path must end in cc-router's own entry, because `dist/cli/index.js`
 * alone could be any project, and nothing may follow it: `status` and the
 * other commands keep their arguments, and a bare `cc-router` only prints the
 * help. Windows keeps the command line of PM2's wrapper, which names no
 * script at all (see holdsInstanceLock).
 */
const PM2_TITLE =
  /^node\s+(?:.*[\\/])?(?:cc-router[\\/]dist[\\/]cli[\\/]index\.js|cc-router(?:\.js)?)$/i;

/** Whether `commandLine` is a cc-router proxy (see PROXY_COMMAND, PM2_TITLE). */
export function isProxyCommandLine(commandLine: string): boolean {
  return PROXY_COMMAND.test(commandLine) || PM2_TITLE.test(commandLine);
}

/** `unknown`: the command line could not be read, so nothing is proven either way. */
export type ProcessIdentity = "cc-router" | "other" | "unknown";

/**
 * What `pid` is, judged by its command line alone. A health answer on the
 * recorded port proved nothing about the PID: any proxy on that port (a
 * foreground one, one in a container) answered for a PID the OS had long
 * given to another program.
 */
export async function identifyProcess(
  pid: number,
  deps: ProcessIdentityDeps = defaultProcessIdentityDeps(),
): Promise<ProcessIdentity> {
  const commandLine = await readCommandLine(pid, deps);
  if (commandLine === null) return "unknown";
  return isProxyCommandLine(commandLine) ? "cc-router" : "other";
}

/** True only when `pid` is proven to be a cc-router proxy. */
export async function isCcRouterProcess(
  pid: number,
  deps: ProcessIdentityDeps = defaultProcessIdentityDeps(),
): Promise<boolean> {
  return await identifyProcess(pid, deps) === "cc-router";
}
