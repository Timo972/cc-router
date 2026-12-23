import type { EventEmitter } from "node:events";
import { logError } from "./logger.js";

const guarded = new WeakSet<EventEmitter>();

function describeReason(reason: unknown): string {
  if (reason instanceof Error) return reason.stack ?? `${reason.name}: ${reason.message}`;
  try {
    return String(reason);
  } catch {
    return "unprintable rejection reason";
  }
}

/**
 * Backstop for the proxy process. Since Node 15 a rejected promise nobody
 * handles ends the process, so one request handler that forgets a catch takes
 * the whole daemon (and every other client's stream) down with it. With a
 * listener installed Node only reports the rejection, and this logs it.
 *
 * Install it in the server process only, and only once it serves: the CLI and
 * a failed start should still fail loudly.
 */
export function installProcessGuards(
  target: EventEmitter = process,
  log: (message: string) => void = message => logError("process", 0, message),
): void {
  if (guarded.has(target)) return;
  guarded.add(target);
  target.on("unhandledRejection", function logUnhandledRejection(reason: unknown) {
    log(`Unhandled promise rejection (kept running): ${describeReason(reason)}`);
  });
}
