import { randomBytes, timingSafeEqual } from "crypto";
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

/**
 * The longest a shutdown waits for token refreshes in flight; it goes on as
 * soon as none is running. A refresh rotates the refresh token, so leaving
 * before its answer arrives loses the login. The limit must stay above the
 * deadline of a single refresh in either provider (a test compares them). No
 * new refresh starts during a shutdown, so it then cuts none of them off.
 */
export const REFRESH_SHUTDOWN_WAIT_MS = 125_000;
/** How long a shutdown may wait for telemetry to drain. */
export const TELEMETRY_SHUTDOWN_DEADLINE_MS = 1_000;
/** Room for the final saves: a locked file on Windows is retried for seconds. */
const FINAL_SAVES_MS = 9_000;
/**
 * The longest a healthy shutdown takes. Everything that waits for one derives
 * its patience from this (`stop`, the systemd and launchd stop timeouts), so
 * nobody kills a proxy that is still saving a rotated token.
 */
export const SHUTDOWN_BUDGET_MS = REFRESH_SHUTDOWN_WAIT_MS + TELEMETRY_SHUTDOWN_DEADLINE_MS + FINAL_SAVES_MS;

/**
 * Header for the per-run shutdown token, the only thing that opens the route.
 * Being on this machine is not enough: a web page open in a local browser can
 * POST to loopback too. Nor is the proxy secret needed: the CLI may know a
 * newer one than the running proxy (`configure --set-password`). The token is
 * created at startup and kept in the owner-only instance lock, where `stop`
 * reads it.
 */
export const SHUTDOWN_TOKEN_HEADER = "x-cc-router-shutdown-token";

/** A fresh random token for one proxy run. */
export function createShutdownToken(): string {
  return randomBytes(32).toString("hex");
}

/** Whether `req` carries `token` in SHUTDOWN_TOKEN_HEADER (constant-time compare). */
export function presentsShutdownToken(req: Pick<Request, "headers">, token: string | undefined): boolean {
  const presented = req.headers[SHUTDOWN_TOKEN_HEADER];
  if (!token || typeof presented !== "string") return false;
  const presentedBuf = Buffer.from(presented, "utf-8");
  const tokenBuf = Buffer.from(token, "utf-8");
  // timingSafeEqual throws on a length mismatch.
  return presentedBuf.length === tokenBuf.length && timingSafeEqual(presentedBuf, tokenBuf);
}

/** 127.0.0.0/8, ::1 and the IPv4-mapped form a dual-stack socket reports. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.toLowerCase();
  if (value === "::1") return true;
  const v4 = value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Whether the peer of a connection is on this machine. With `HOST` set to a
 * LAN address the proxy does not listen on loopback; a local caller then
 * connects from that same address, which no other machine can do.
 */
export function isSameMachine(socket: { remoteAddress?: string; localAddress?: string }): boolean {
  if (isLoopbackAddress(socket.remoteAddress)) return true;
  return socket.remoteAddress !== undefined && socket.remoteAddress === socket.localAddress;
}

/** Headers a reverse proxy adds: behind one, every client looks local. */
const RELAY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];

export interface ShutdownRouteOptions {
  onShutdown: () => void;
  /** This run's token (see SHUTDOWN_TOKEN_HEADER). */
  token: string;
  pid?: number;
}

/**
 * Answers 202 `{ status: "shutting_down", pid }` to a caller on this machine
 * that presents the token, and runs `onShutdown` once the answer is sent. The
 * 403 comes before the token check: it tells `stop` that whatever listens on
 * the port here is not the proxy itself (see ShutdownReply).
 */
export function createShutdownHandler({ onShutdown, token, pid = process.pid }: ShutdownRouteOptions) {
  return (req: Request, res: Response): void => {
    const relayed = RELAY_HEADERS.some(header => req.headers[header] !== undefined);
    if (relayed || !isSameMachine(req.socket)) {
      res.status(403).json({ error: "Shutdown is only accepted from this machine" });
      return;
    }
    if (!presentsShutdownToken(req, token)) {
      res.status(401).json({ error: "Missing or wrong shutdown token. Use: cc-router stop" });
      return;
    }
    res.once("finish", onShutdown);
    res.status(202).json({ status: "shutting_down", pid });
  };
}

/**
 * POST shuts the proxy down. GET names its PID to a caller with the token:
 * proof that the process which wrote the lock is still running, for when its
 * command line cannot tell (see holdsInstanceLock).
 *
 * The route checks the token itself, so it goes in front of the proxy-secret
 * middleware, and before anything that answers for all of /cc-router/*.
 */
export function registerShutdownRoute(app: Express, options: ShutdownRouteOptions): void {
  app.get(SHUTDOWN_PATH, (req, res) => {
    if (!presentsShutdownToken(req, options.token)) {
      res.status(401).json({ error: "Missing or wrong shutdown token" });
      return;
    }
    res.json({ pid: options.pid ?? process.pid });
  });
  app.post(SHUTDOWN_PATH, createShutdownHandler(options));
}

/** Where a proxy listens. `host` is its HOST setting, absent for the default. */
export interface ProxyAddress {
  port: number;
  host?: string;
}

/** HOST values that also listen on loopback. */
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::"]);

function shutdownUrl({ port, host }: ProxyAddress): string {
  const name = host === undefined || WILDCARD_HOSTS.has(host) ? "localhost" : host;
  return `http://${name.includes(":") ? `[${name}]` : name}:${port}${SHUTDOWN_PATH}`;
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
  /** Nothing answered, the route is unknown (an older proxy), or the token is missing. */
  | { status: "unavailable" };

/**
 * How long `stop` waits for the answer. The alternative on Windows is
 * TerminateProcess, so a proxy that is merely busy gets a few seconds.
 */
const SHUTDOWN_REQUEST_TIMEOUT_MS = 5_000;

/**
 * Ask the proxy at `address` to shut down. Without a `token` the answer is
 * still worth having: 403 means the proxy is not on this machine.
 *
 * The proxy secret is never sent. The route does not need it, and a proxy
 * from an older version does not know the route: it forwards the request with
 * all its headers upstream and gets a 404.
 */
export async function requestShutdown(
  address: ProxyAddress,
  token?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ShutdownReply> {
  try {
    const res = await fetchImpl(shutdownUrl(address), {
      method: "POST",
      headers: token ? { [SHUTDOWN_TOKEN_HEADER]: token } : {},
      signal: AbortSignal.timeout(SHUTDOWN_REQUEST_TIMEOUT_MS),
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

/** Whether the proxy at `address` is process `pid` and knows `token`. */
export async function confirmsIdentity(
  address: ProxyAddress,
  token: string,
  pid: number,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(shutdownUrl(address), {
      headers: { [SHUTDOWN_TOKEN_HEADER]: token },
      signal: AbortSignal.timeout(2_000),
    });
    return res.ok && ((await res.json()) as { pid?: unknown }).pid === pid;
  } catch {
    return false;
  }
}

/**
 * Exit code of a shutdown. 1 tells a script that something was not saved.
 * Under a service manager it is always 0: launchd and systemd restart a
 * failed job, so `stop` would bring the proxy straight back, with the tokens
 * on disk that it failed to replace. The log names what was not saved.
 */
export function shutdownExitCode(saved: boolean, env: NodeJS.ProcessEnv = process.env): number {
  return saved || env["CC_ROUTER_SERVICE"] === "1" ? 0 : 1;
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

/**
 * Wait for `work` to settle, but never longer than `ms`. True when it
 * settled (failed work counts), false when the deadline came first. Keeps a
 * hung token refresh from holding a shutdown open forever.
 */
export async function settleWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([work.then(() => true, () => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
