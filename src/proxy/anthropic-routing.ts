import type { UsageRuntime } from "../usage/runtime.js";
import { boundModelId, discardUsageAttempt, type LogEntry } from "./stats.js";
declare module "express-serve-static-core" { interface Request { _ccUsageEntry?: LogEntry } }
import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { acquireRequestRoute } from "./lease-lifecycle.js";
import { normalizeSessionId, type RoutedAccountLease, type SessionRouter } from "./session-router.js";
import { EmptyPoolError, NoEligibleAccountError } from "./token-pool.js";
import type { Account } from "./types.js";
import { accessTokenNeedsReplacement } from "./token-refresher.js";
import { boundedWait, RETRY_REFRESH_TIMEOUT_MS } from "./upstream-retry.js";

const SESSION_HEADER = "x-claude-code-session-id";

/**
 * Classify which Anthropic-shaped client sent a request, for the activity log.
 *
 * Mirrors the precedence the direct Claude proxy path applies: a Claude Code
 * session header wins, an `x-api-key` means Claude Desktop, anything else is a
 * raw API caller. Shared so a `/v1/messages` request that cross-routes to an
 * OpenAI backend is still labelled by the client that sent it.
 */
export function detectAnthropicClientSource(
  headers: Record<string, unknown>,
): "cli" | "desktop" | "api" {
  if (headers[SESSION_HEADER] !== undefined) return "cli";
  if (headers["x-api-key"] !== undefined) return "desktop";
  return "api";
}

type RoutedRequest = Request & {
  _ccAccount?: Account;
  _ccRoute?: RoutedAccountLease;
  _ccReleaseLease?: () => void;
};

/** Extract exactly one native HTTP session header field without joined duplicates. */
export function extractClaudeSessionId(request: IncomingMessage): string | undefined {
  const distinct = request.headersDistinct;
  if (distinct !== undefined) {
    const values = distinct[SESSION_HEADER];
    if (!values || values.length !== 1) return undefined;
    return normalizeSessionId(values[0]);
  }

  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() !== SESSION_HEADER) continue;
    values.push(request.rawHeaders[index + 1] ?? "");
  }
  if (values.length !== 1) return undefined;
  return normalizeSessionId(values[0]);
}

export interface AnthropicRoutingMiddlewareOptions {
  usageRuntime?: UsageRuntime;
  sessionRouter: SessionRouter;
  onEmptyPool?: (error: EmptyPoolError, request: Request, response: Response) => void;
  onNoEligibleAccount?: (
    error: NoEligibleAccountError,
    request: Request,
    response: Response,
  ) => void;
  now?: () => number;
}

const NO_ELIGIBLE_ACCOUNT_MESSAGE =
  "All configured accounts are unavailable for the requested model";
// "rate_limited" covers every cooldown, including the short one a 529
// overload sets, so the text names both causes instead of claiming a limit.
const ALL_LIMITED_MESSAGE =
  "All available accounts are paused for the requested model (limit reached or overloaded)";

/** Short wait for a client-facing message: `45s`, `12m`, `2h 13m`. */
function formatWait(seconds: number): string {
  if (seconds <= 0) return "a moment";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function sendAnthropicNoEligibleResponse(
  error: NoEligibleAccountError,
  response: Response,
  now: number,
): void {
  if (error.reason === "rate_limited") {
    // Says that the accounts are paused, and when the first one frees up,
    // so the client shows more than a bare 429. Account ids stay out of
    // the body: a shared router should not reveal them to its callers.
    let message = ALL_LIMITED_MESSAGE;
    if (error.retryAtMs !== undefined) {
      const retryAfterSeconds = Math.max(0, Math.ceil((error.retryAtMs - now) / 1_000));
      response.setHeader("Retry-After", String(retryAfterSeconds));
      message = `${ALL_LIMITED_MESSAGE}; the first one frees up in ${formatWait(retryAfterSeconds)}`;
    }
    response.status(429).json({
      type: "error",
      error: {
        type: "rate_limit_error",
        message,
      },
    });
    return;
  }

  response.status(503).json({
    type: "error",
    error: {
      type: "service_unavailable",
      message: NO_ELIGIBLE_ACCOUNT_MESSAGE,
    },
  });
}

/** Acquire the production route and bind its lease to downstream termination. */
export function createAnthropicRoutingMiddleware(
  options: AnthropicRoutingMiddlewareOptions,
): RequestHandler {
  return (request, response, next) => {
    const routedRequest = request as RoutedRequest;
    try {
      const selected = acquireRequestRoute(
        extractClaudeSessionId(request),
        response,
        options.sessionRouter,
        request._ccRouteContext,
      );
      routedRequest._ccRoute = selected.route;
      routedRequest._ccReleaseLease = selected.release;
      routedRequest._ccAccount = selected.route.account;
      // The generic /v1 transport also handles token-count preflights. They are
      // not inference attempts, even though they borrow an account/lease.
      if (options.usageRuntime && request.method === "POST" && /^\/v1\/messages\/?(?:\?|$)/i.test(request.originalUrl)) {
        const entry: LogEntry = { ts: Date.now(), accountId: selected.route.account.id, model: boundModelId(request._ccRouteContext?.requestedModel ?? "-"), type: "route" };
        options.usageRuntime.bind(entry, "anthropic_subscription");
        request._ccUsageEntry = entry;
      }
      next();
    } catch (error) {
      if (error instanceof EmptyPoolError && options.onEmptyPool) {
        options.onEmptyPool(error, request, response);
        return;
      }
      if (error instanceof NoEligibleAccountError) {
        options.onNoEligibleAccount?.(error, request, response);
        sendAnthropicNoEligibleResponse(error, response, (options.now ?? Date.now)());
        return;
      }
      next(error);
    }
  };
}

export interface AnthropicRefreshMiddlewareOptions {
  needsRefresh(account: Account): boolean;
  /** Refresh the account's credentials; resolves true once they were rotated. */
  refresh(account: Account): Promise<boolean>;
  /** Called when a request is answered locally because no usable token is left. */
  onRefreshFailure(account: Account): void;
  /** Whether a request has to wait for the refresh because its current token
   *  cannot be sent as it is. Defaults to `accessTokenNeedsReplacement`. */
  mustAwaitRefresh?(account: Account): boolean;
  /** Longest a request waits for that refresh (default RETRY_REFRESH_TIMEOUT_MS). */
  refreshTimeoutMs?: number;
}

function requestTerminated(request: Request, response: Response): boolean {
  return request.aborted || response.destroyed || response.writableEnded;
}

/**
 * Prepare the selected account, but never continue after downstream
 * termination. A request waits for a due refresh only while its current
 * token cannot be sent (expired or about to expire), and then for at most
 * `refreshTimeoutMs`. A refresh that fails or runs late is only fatal for the
 * request when the current token has expired; otherwise the request goes out
 * with it.
 */
export function createAnthropicRefreshMiddleware(
  options: AnthropicRefreshMiddlewareOptions,
): RequestHandler {
  const mustAwaitRefresh = options.mustAwaitRefresh ?? (account => accessTokenNeedsReplacement(account));
  const refreshTimeoutMs = options.refreshTimeoutMs ?? RETRY_REFRESH_TIMEOUT_MS;
  return async (request: Request, response: Response, next: NextFunction) => {
    const routedRequest = request as RoutedRequest;
    const account = routedRequest._ccAccount;
    const release = routedRequest._ccReleaseLease;
    if (!account || !release) {
      next(new Error("Anthropic route missing before refresh"));
      return;
    }

    try {
      if (options.needsRefresh(account)) {
        const mustAwait = mustAwaitRefresh(account);
        // Settles false on failure, so a refresh left running in the
        // background can never surface as an unhandled rejection.
        const refreshed = options.refresh(account).catch(() => false);
        if (mustAwait) {
          const ok = await boundedWait(refreshed, refreshTimeoutMs, false);
          if (requestTerminated(request, response)) {
            if (request._ccUsageEntry) discardUsageAttempt(request._ccUsageEntry);
            release();
            return;
          }
          if (!ok && account.tokens.expiresAt <= Date.now()) {
            if (request._ccUsageEntry) discardUsageAttempt(request._ccUsageEntry);
            release();
            options.onRefreshFailure(account);
            response.status(401).json({
              type: "error",
              error: {
                type: "authentication_error",
                message: "Anthropic subscription token refresh failed",
              },
            });
            return;
          }
        }
      }

      if (requestTerminated(request, response)) {
        if (request._ccUsageEntry) discardUsageAttempt(request._ccUsageEntry);
        release();
        return;
      }
      next();
    } catch (error) {
      if (request._ccUsageEntry) discardUsageAttempt(request._ccUsageEntry);
      release();
      if (requestTerminated(request, response)) return;
      next(error);
    }
  };
}
