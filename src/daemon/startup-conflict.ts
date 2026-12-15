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
