import type { InstanceRecord } from "./instance-lock.js";

/**
 * Exit code when the proxy cannot start because another one already has the
 * port or the accounts file.
 *
 * Under a service manager it is 0: launchd (`KeepAlive` with
 * `SuccessfulExit=false`) and systemd (`Restart=on-failure`) restart only a
 * failed job, and restarting cannot resolve this conflict, so a non-zero code
 * made them respawn the proxy every few seconds for as long as the other one
 * ran. Everywhere else it is 1, so `cc-router start && claude` stops.
 */
export function startupConflictExitCode(env: NodeJS.ProcessEnv = process.env): number {
  return env["CC_ROUTER_SERVICE"] === "1" ? 0 : 1;
}

/** Lines explaining that another proxy holds the accounts file. */
export function describeInstanceConflict(accountsFile: string, holder: InstanceRecord | null): string[] {
  if (holder === null) {
    return [
      `✗ Another CC-Router is starting for ${accountsFile} right now.`,
      "  Wait a moment, then check: cc-router status",
    ];
  }
  return [
    `✗ CC-Router is already running for ${accountsFile} on port ${holder.port} (PID ${holder.pid}).`,
    "  Two proxies on one accounts file would rotate the same refresh tokens and break the accounts.",
    "  Stop it first: cc-router stop",
  ];
}

/**
 * Lines explaining that the port is taken. `pids` are the listeners found on
 * it (empty when they cannot be listed). The error code stays in the text so
 * a log search for EADDRINUSE still finds it.
 */
export function describePortInUse(port: number, pids: number[]): string[] {
  const holder = pids.length > 0 ? ` by PID ${pids.join(", ")}` : "";
  return [
    `✗ Port ${port} is already in use${holder} (EADDRINUSE).`,
    "  Use --port <port> to pick another one, or run: cc-router stop",
  ];
}

/**
 * Lines explaining any other listen failure (EACCES, EADDRNOTAVAIL, ...). The
 * proxy exits 1 after them: before, the error was rethrown, and the process
 * lived on without a listener but with the accounts lock and the PID file.
 */
export function describeListenError(host: string, port: number, error: unknown): string[] {
  const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
  const lines = [`✗ Cannot listen on ${host}:${port} (${code}): ${(error as Error).message}`];
  if (code === "EADDRNOTAVAIL") {
    lines.push(`  ${host} is not an address of this machine. Fix or unset HOST.`);
  } else if (code === "EACCES") {
    lines.push("  The port is reserved or needs more privileges. Use --port <port> to pick another one.");
    lines.push("  On Windows, list reserved ranges with: netsh interface ipv4 show excludedportrange protocol=tcp");
  } else {
    lines.push("  Check HOST and --port, then start again.");
  }
  return lines;
}

/** How long a busy-port start may spend naming the listener before it exits. */
export const PORT_HOLDER_LOOKUP_MS = 1_000;

/**
 * The listener PIDs for the busy-port message, or none if listing them fails
 * or takes longer than `ms`. The PID is only a hint: a slow `netstat` must
 * not hold up the exit a service manager is waiting for.
 */
export async function portHoldersWithin(
  listing: Promise<number[]>,
  ms: number = PORT_HOLDER_LOOKUP_MS,
): Promise<number[]> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<number[]>(resolve => { timer = setTimeout(resolve, ms, []); });
  try {
    return await Promise.race([listing.catch(() => []), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
