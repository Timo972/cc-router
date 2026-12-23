import type { IncomingHttpHeaders } from "node:http";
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
 *   reset) still runs, and so does inference on the user's accounts. Browsers
 *   mark those requests with `Sec-Fetch-Site` and `Origin`; Node, curl, Claude
 *   Code and Codex send neither.
 *
 * With a proxy secret configured the Host check and the /v1/* origin check are
 * skipped: LAN clients use LAN names, and no web page knows the secret. The
 * cross-site check on /cc-router/* always applies.
 */

/**
 * Set by the Claude Desktop interceptor (src/interceptor/addon.py) on requests
 * it redirects from api.anthropic.com. Those can carry browser headers of
 * Desktop's own, so this is what tells them from a web page's. A page cannot
 * forge it: a custom header needs a CORS preflight, which is refused, and
 * same-origin requests after DNS rebinding fail the Host check.
 */
export const INTERCEPTOR_HEADER = "x-cc-router-interceptor";

/** Hostnames that always name this machine and that no web page can claim. */
const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;

export interface RequestGuardOptions {
  /** True when a proxy secret is configured (server mode): no Host check and no /v1 origin check then. */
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

function isInferencePath(path: string): boolean {
  return /^\/v1(\/|$)/i.test(path);
}

function fetchSite(req: Request): string | undefined {
  return headerValue(req, "sec-fetch-site")?.trim().toLowerCase();
}

function isForeignOrigin(origin: string, allowed: Set<string>): boolean {
  const hostname = originHostname(origin);
  return hostname === null || !allowed.has(hostname);
}

function isCrossSiteBrowserRequest(req: Request, allowed: Set<string>): boolean {
  const site = fetchSite(req);
  if (site !== undefined && site !== "same-origin" && site !== "none") return true;
  const origin = headerValue(req, "origin");
  return origin !== undefined && isForeignOrigin(origin, allowed);
}

/**
 * Looser than the management check: a web UI on another local port (Origin
 * http://localhost:5173, `Sec-Fetch-Site: same-site`) may run inference.
 * Browsers leave `Origin` out only on simple GETs, such as an <img>.
 */
function isForeignInferenceRequest(req: Request, allowed: Set<string>): boolean {
  if (req.headers[INTERCEPTOR_HEADER] !== undefined) return false;
  const origin = headerValue(req, "origin");
  return origin !== undefined ? isForeignOrigin(origin, allowed) : fetchSite(req) === "cross-site";
}

function reject(req: Request, res: Response, message: string): void {
  res.status(403);
  if (isInferencePath(req.path)) {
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
          "Add the name to \"allowedHosts\" in config.json and restart cc-router, or configure a proxy secret.");
        return;
      }
      if (isInferencePath(req.path) && isForeignInferenceRequest(req, allowed)) {
        reject(req, res,
          "Origin not allowed: without a proxy secret cc-router refuses /v1 requests from web pages on other sites. " +
          "Add the origin's hostname to \"allowedHosts\" in config.json and restart cc-router, or configure a proxy secret. " +
          "For Claude Desktop, run \"cc-router client start-desktop\" to update its interceptor.");
        return;
      }
    }
    // Between the interceptor and this guard only; never part of a forwarded request.
    delete req.headers[INTERCEPTOR_HEADER];
    if (isManagementPath(req.path) && isCrossSiteBrowserRequest(req, allowed)) {
      reject(req, res, "Cross-site browser requests to cc-router management routes are not allowed.");
      return;
    }
    next();
  };
}

/**
 * Remove the proxy secret from the headers of a request cc-router forwards. In
 * server mode clients present it as `Authorization: Bearer <secret>` or
 * `x-api-key: <secret>`; neither may reach api.anthropic.com or LiteLLM. Other
 * credentials are forwarded as before.
 */
export function stripProxySecretHeaders(
  headers: IncomingHttpHeaders,
  secretMatches: (presented: string) => boolean,
): void {
  const { authorization } = headers;
  if (authorization !== undefined) {
    const token = /^bearer\s+(.*)$/i.exec(authorization.trim())?.[1] ?? authorization;
    if (secretMatches(token.trim())) delete headers.authorization;
  }
  const apiKey = headers["x-api-key"];
  if (apiKey !== undefined) {
    // Node joins a repeated x-api-key with ", ".
    const joined = String(apiKey);
    if ([joined, ...joined.split(",")].some(key => secretMatches(key.trim()))) delete headers["x-api-key"];
  }
}

/**
 * Goes directly in front of every http-proxy-middleware instance. http-proxy
 * copies `req.headers` into the outgoing request and does not emit `proxyReq`
 * when they contain `Expect: 100-continue`, so an `on.proxyReq` handler alone
 * neither removes the secret nor sets the account token on such a request.
 * Dropping Expect is correct as well: Node has already answered the client with
 * `100 Continue`.
 */
export function createForwardedHeaderFilter(secretMatches: (presented: string) => boolean): RequestHandler {
  return (req, _res, next) => {
    delete req.headers.expect;
    stripProxySecretHeaders(req.headers, secretMatches);
    next();
  };
}
