import type { ErrorRequestHandler, Request } from "express";
import { logError, logWarn } from "./logger.js";

/**
 * Routes that speak the OpenAI API. Their clients read `{ error: { type,
 * message } }`, the same envelope the /v1/responses ingress uses.
 */
const OPENAI_ROUTE_PREFIXES = ["/v1/responses", "/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/models"];

type ErrorShape = "anthropic" | "openai" | "management";

function errorShapeFor(req: Request): ErrorShape {
  const path = req.path;
  if (path === "/cc-router" || path.startsWith("/cc-router/")) return "management";
  if (OPENAI_ROUTE_PREFIXES.some(prefix => path === prefix || path.startsWith(`${prefix}/`))) return "openai";
  return "anthropic";
}

interface Classified {
  status: number;
  anthropicType: string;
  openAIType: string;
  message: string;
}

/** Map an error to a status and a message that is safe to show a client. */
function classify(error: unknown): Classified {
  const details = (typeof error === "object" && error !== null ? error : {}) as {
    status?: unknown;
    statusCode?: unknown;
    type?: unknown;
    expose?: unknown;
    message?: unknown;
  };
  const status = typeof details.status === "number" ? details.status
    : typeof details.statusCode === "number" ? details.statusCode
    : 500;
  if (status === 413) {
    return { status, anthropicType: "request_too_large", openAIType: "invalid_request_error", message: "Request body is too large" };
  }
  if (status >= 400 && status < 500) {
    // body-parser's errors are http-errors with `expose: true`: their message
    // describes the request, never the server.
    const message = details.type === "entity.parse.failed" ? "Request body is not valid JSON"
      : details.expose === true && typeof details.message === "string" && details.message ? details.message
      : "Invalid request";
    return { status, anthropicType: "invalid_request_error", openAIType: "invalid_request_error", message };
  }
  return { status: 500, anthropicType: "api_error", openAIType: "server_error", message: "Internal proxy error" };
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * Final error handler for the proxy app. Without it, a body-parser failure
 * (413, malformed JSON) or a handler's `next(error)` reaches Express's default
 * handler, which answers an HTML page with the stack trace and local paths.
 * Clients get the error envelope of the API they speak instead, and the full
 * error goes to the log. Register it after every route.
 */
export function createJsonErrorMiddleware(
  log: (status: number, message: string) => void = (status, message) => {
    if (status >= 500) logError("proxy", status, message);
    else logWarn("proxy", `HTTP ${status} ${message}`);
  },
): ErrorRequestHandler {
  return (error, req, res, _next) => {
    const classified = classify(error);
    log(classified.status, `${req.method} ${req.path}: ${classified.status >= 500 ? describe(error) : classified.message}`);

    if (res.headersSent) {
      // Part of the answer is already on the wire. Ending it would make the
      // truncated answer look complete, a broken connection does not. Leases,
      // usage capture and spans settle on the `close` this emits.
      if (!res.writableEnded) res.destroy();
      return;
    }

    const shape = errorShapeFor(req);
    const body = shape === "anthropic"
      ? { type: "error", error: { type: classified.anthropicType, message: classified.message } }
      : shape === "openai"
        ? { error: { type: classified.openAIType, message: classified.message } }
        : { error: classified.message };
    res.status(classified.status).type("json").json(body);
  };
}
