import type { Express, Request, Response } from "express";

/**
 * Graceful stop without signals.
 *
 * On Windows `process.kill(pid, "SIGTERM")` is TerminateProcess: the proxy's
 * shutdown handler never ran, so tokens refreshed since the last save, the PID
 * file and the locks stayed behind. `cc-router stop` now asks the proxy to
 * shut itself down over loopback HTTP first and only falls back to a signal.
 */

export const SHUTDOWN_PATH = "/cc-router/shutdown";

/** 127.0.0.0/8, ::1 and the IPv4-mapped form a dual-stack socket reports. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.toLowerCase();
  if (value === "::1") return true;
  const v4 = value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/** Headers a reverse proxy adds: behind one, every client looks local. */
const RELAY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];

/**
 * Answers 202 `{ status: "shutting_down", pid }` to a caller on this machine
 * and runs `onShutdown` once the answer is sent. The proxy secret, when one
 * is configured, is checked by the app-wide auth middleware in front of it.
 */
export function createShutdownHandler(onShutdown: () => void, pid: number = process.pid) {
  return (req: Request, res: Response): void => {
    const relayed = RELAY_HEADERS.some(header => req.headers[header] !== undefined);
    if (relayed || !isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: "Shutdown is only accepted from this machine" });
      return;
    }
    res.once("finish", onShutdown);
    res.status(202).json({ status: "shutting_down", pid });
  };
}

export function registerShutdownRoute(app: Express, onShutdown: () => void, pid: number = process.pid): void {
  app.post(SHUTDOWN_PATH, createShutdownHandler(onShutdown, pid));
}

/** What the proxy on a port said to a shutdown request. */
export type ShutdownReply =
  /** It is shutting down, and named its PID. */
  | { status: "accepted"; pid: number }
  /**
   * 403: it saw a caller that is not on its machine. A proxy in a container
   * behind a published port sees the Docker gateway, not loopback; whatever
   * listens on the port here is then Docker's port forwarder, not cc-router.
   */
  | { status: "forbidden" }
  /** Nothing answered, the route is unknown (an older proxy), or auth failed. */
  | { status: "unavailable" };

/**
 * Ask the proxy on `port` to shut down. A proxy from an older version does
 * not know the route: it forwards the path upstream and gets a 404.
 */
export async function requestShutdown(
  port: number,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<ShutdownReply> {
  try {
    const res = await fetchImpl(`http://localhost:${port}${SHUTDOWN_PATH}`, {
      method: "POST",
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
      signal: AbortSignal.timeout(2_000),
    });
    if (res.status === 403) return { status: "forbidden" };
    if (res.status !== 202) return { status: "unavailable" };
    const body = await res.json() as { status?: unknown; pid?: unknown };
    if (body.status !== "shutting_down" || !Number.isInteger(body.pid) || (body.pid as number) <= 0) {
      return { status: "unavailable" };
    }
    return { status: "accepted", pid: body.pid as number };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Signals that run the graceful shutdown. SIGHUP is included when a terminal
 * is attached: closing it used to kill the proxy without saving tokens.
 * Without a terminal it is left as inherited, so a proxy started under
 * `nohup` (which ignores SIGHUP) keeps running when the session ends.
 */
export function shutdownSignals(opts: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {
  stdinIsTTY: process.stdin.isTTY,
  stdoutIsTTY: process.stdout.isTTY,
}): NodeJS.Signals[] {
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
  if (opts.stdinIsTTY === true || opts.stdoutIsTTY === true) signals.push("SIGHUP");
  return signals;
}
