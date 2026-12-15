import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Request guard for a proxy that a web browser on the same machine can reach.
 *
 * Two attacks need no credentials when no proxy secret is configured (the
 * default, loopback-only "local mode"):
 *
 * - DNS rebinding: a web page rebinds its own hostname to 127.0.0.1 and then
 *   talks to every route as if it were same-origin, so it can read the account
 *   list, run inference, or add, replace and delete accounts. The browser still
 *   sends the page's hostname in `Host`, so a loopback-only Host allowlist
 *   stops it.
 * - Cross-site requests: any page can send a simple request (a form post, or
 *   `fetch(..., { mode: "no-cors" })`) to http://localhost:<port>. It cannot
 *   read the answer, but a management route with side effects (refresh, usage
 *   reset) still runs. Browsers mark those requests with `Sec-Fetch-Site` and
 *   `Origin`; Node, curl, Claude Code and Codex send neither.
 *
 * With a proxy secret configured the Host check is skipped: LAN clients use LAN
 * names and the secret protects them. The cross-site check on /cc-router/*
 * always applies. /v1/* is left to the Host check and the secret, because
 * Claude Desktop traffic reaches it through the mitmproxy interceptor and may
 * carry browser fetch metadata of its own.
 */

/** Hostnames that always name this machine and that no web page can claim. */
const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;

export interface RequestGuardOptions {
  /** True when a proxy secret is configured (server mode): no Host check then. */
  secretConfigured: boolean;
  /** `allowedHosts` from config.json: extra hostnames accepted in Host and Origin. */
  allowedHosts?: unknown;
}

/**
 * The hostname of a Host header value (or of an origin's authority): lowercased,
 * without port, IPv6 brackets or a trailing dot. Null when it is malformed.
 */
export function parseHostname(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const host = value.trim().toLowerCase();
  if (!host) return null;
  let name: string;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end < 0) return null;
    name = host.slice(1, end);
    if (!/^(:\d*)?$/.test(host.slice(end + 1))) return null;
  } else if (host.indexOf(":") !== host.lastIndexOf(":")) {
    // An unbracketed IPv6 literal has no room for a port; take it whole.
    name = host;
  } else {
    const colon = host.indexOf(":");
    name = colon < 0 ? host : host.slice(0, colon);
    if (colon >= 0 && !/^\d*$/.test(host.slice(colon + 1))) return null;
  }
  if (name.endsWith(".")) name = name.slice(0, -1);
  return name || null;
}

/** The hostname of a serialized `Origin` header, or null ("null", malformed). */
function originHostname(origin: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#@\s]+)$/i.exec(origin.trim());
  return match ? parseHostname(match[1]) : null;
}

function allowedHostnames(allowedHosts: unknown): Set<string> {
  const names = new Set<string>(LOOPBACK_HOSTNAMES);
  if (!Array.isArray(allowedHosts)) return names;
  for (const entry of allowedHosts) {
    const name = typeof entry === "string" ? parseHostname(entry) : null;
    if (name) names.add(name);
  }
  return names;
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(", ") : value;
}

/** Express routes match case-insensitively, so this check does too. */
function isManagementPath(path: string): boolean {
  return /^\/cc-router(\/|$)/i.test(path);
}

function isCrossSiteBrowserRequest(req: Request, allowed: Set<string>): boolean {
  const site = headerValue(req, "sec-fetch-site")?.trim().toLowerCase();
  if (site !== undefined && site !== "same-origin" && site !== "none") return true;
  const origin = headerValue(req, "origin");
  if (origin === undefined) return false;
  const hostname = originHostname(origin);
  return hostname === null || !allowed.has(hostname);
}

function reject(req: Request, res: Response, message: string): void {
  res.status(403);
  if (/^\/v1(\/|$)/i.test(req.path)) {
    res.json({ type: "error", error: { type: "permission_error", message } });
  } else {
    res.json({ error: message });
  }
}

export function createRequestGuard(options: RequestGuardOptions): RequestHandler {
  const allowed = allowedHostnames(options.allowedHosts);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!options.secretConfigured) {
      const hostname = parseHostname(headerValue(req, "host"));
      if (hostname === null || !allowed.has(hostname)) {
        reject(req, res,
          "Host not allowed: without a proxy secret cc-router only answers to localhost, 127.0.0.1 and [::1]. " +
          "Add the name to \"allowedHosts\" in config.json, or configure a proxy secret.");
        return;
      }
    }
    if (isManagementPath(req.path) && isCrossSiteBrowserRequest(req, allowed)) {
      reject(req, res, "Cross-site browser requests to cc-router management routes are not allowed.");
      return;
    }
    next();
  };
}

/** The part of an outgoing request this module needs: Node's ClientRequest fits. */
export interface OutgoingHeaders {
  getHeader(name: string): number | string | string[] | undefined;
  removeHeader(name: string): void;
}

/**
 * Remove the proxy secret from a request cc-router forwards upstream unchanged
 * (the catch-all proxy). In server mode clients present the secret as
 * `Authorization: Bearer <secret>` or `x-api-key: <secret>`; neither may reach
 * api.anthropic.com or LiteLLM. Other credentials are forwarded as before.
 */
export function stripProxySecretHeaders(
  proxyReq: OutgoingHeaders,
  secretMatches: (presented: string) => boolean,
): void {
  const auth = proxyReq.getHeader("authorization");
  if (typeof auth === "string") {
    const token = /^bearer\s+(.*)$/i.exec(auth.trim())?.[1] ?? auth.trim();
    if (secretMatches(token.trim())) proxyReq.removeHeader("authorization");
  }
  const apiKey = proxyReq.getHeader("x-api-key");
  if (typeof apiKey === "string" && secretMatches(apiKey.trim())) proxyReq.removeHeader("x-api-key");
}
