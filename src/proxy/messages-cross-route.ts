import type { UsageRuntime } from "../usage/runtime.js";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { selectRoute } from "../providers/route-selector.js";
import { AnthropicConversionError, anthropicToOpenAIResponses } from "../protocol/anthropic-to-openai.js";
import { openAIResponseToAnthropicMessage } from "../protocol/openai-response-to-anthropic.js";
import { OpenAIProtocolError } from "../protocol/openai-function-call.js";
import { createOpenAIStreamToAnthropicNormalizer } from "../protocol/openai-stream-to-anthropic.js";
import { encodeSseEvent, parseSseLines } from "../protocol/sse.js";
import { forwardOpenAICodexResponse } from "../providers/openai/codex-transport.js";
import type { AnthropicMessagesRequest } from "../protocol/anthropic-types.js";
import type {
  OpenAIFunctionCall,
  OpenAIResponseCompleted,
  OpenAIResponseOutputItem,
  OpenAIResponsesRequest,
} from "../protocol/openai-responses-types.js";
import {
  terminalResponsePayload,
  usageFromTerminalEvent,
  usageFromResponseBody,
  type CodexUsageTotals,
} from "../protocol/openai-responses-collect.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { RouteContext } from "./types.js";
import { extractAnthropicRouteContext } from "./request-model.js";
import { stats, applyCodexUsage, captureCodexResponse } from "./stats.js";
import type { LogEntry } from "./stats.js";
import type { SessionRouter } from "./session-router.js";
import { extractCodexSessionKey } from "./openai-routing.js";
import { sendAnthropicNoEligibleResponse, detectAnthropicClientSource } from "./anthropic-routing.js";
import type { OpenAIAccount } from "../providers/openai/account-state.js";
import type { OpenAITokenPool } from "../providers/openai/token-pool.js";
import {
  mirrorUpstreamHeaders,
  runOpenAIIngress,
  type ForwardOpenAI,
  type OpenAIIngressEnvelope,
  type OpenAIIngressRelayResult,
  type OpenAIRelayReport,
} from "./openai-ingress.js";
import { waitForWritable } from "./transport-timing.js";
import { logError } from "./logger.js";

declare module "express-serve-static-core" {
  interface Request {
    _ccRawBody?: Buffer;
    _ccRouteContext?: RouteContext;
  }
}

export interface MessagesCrossProviderRouteOptions {
  usageRuntime?: UsageRuntime;
  openAIRouter: SessionRouter<OpenAIAccount>;
  openAIPool: OpenAITokenPool;
  prepareOpenAIAccount?: (account: OpenAIAccount) => Promise<boolean>;
  forwardOpenAI?: ForwardOpenAI;
  modelRouting?: ModelRoutingConfig;
  recordActivity?: (entry: LogEntry) => void;
  now?: () => number;
  onUpstreamAuthFailure?: (account: OpenAIAccount) => void;
  timeoutMs?: number;
  /** Upstream attempts per client request (default 3). `1` disables
   *  router-side failover/retry entirely — the `autoFailover: false`
   *  config opt-out is wired through here. */
  maxAttempts?: number;
  /** Delay before re-sending to the SAME account (test override). */
  sameAccountRetryDelayMs?: number;
  /** Longest a failover account's token refresh may hold the ready-to-relay
   *  upstream failure (test override; default 15s). */
  retryRefreshTimeoutMs?: number;
}

const MESSAGES_ENVELOPE: OpenAIIngressEnvelope = {
  wrap: (type, message) => ({ type: "error", error: { type, message } }),
  sendNoEligible: (error, res, nowMs) => sendAnthropicNoEligibleResponse(error, res, nowMs),
};

function isAnthropicMessagesRequest(value: unknown): value is AnthropicMessagesRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { messages?: unknown }).messages)
  );
}

/** Longest upstream error snippet echoed back when the body isn't JSON. */
const MAX_UPSTREAM_ERROR_MESSAGE_LENGTH = 200;

/** Anthropic error `type` for a relayed upstream HTTP failure status. */
function anthropicErrorTypeForStatus(status: number): string {
  if (status === 429) return "rate_limit_error";
  if (status === 401) return "authentication_error";
  if (status >= 500) return "upstream_error";
  return "invalid_request_error";
}

/**
 * Best-effort human-readable message for a non-OK upstream response: prefer
 * a JSON `error.message`, else fall back to a bounded, control-character-free
 * snippet of the raw body, else a generic status-only message.
 */
function extractUpstreamErrorMessage(bodyText: string, status: number): string {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } };
      const message = parsed.error?.message;
      if (typeof message === "string" && message) return message;
    } catch {
      // Not JSON — fall through to a bounded text snippet below.
    }
    const snippet = trimmed.replace(/[\x00-\x1f\x7f]/g, "").slice(0, MAX_UPSTREAM_ERROR_MESSAGE_LENGTH);
    if (snippet) return snippet;
  }
  return `Upstream request failed with status ${status}`;
}

/**
 * Relay an upstream Codex response in Anthropic Messages shape and report the
 * status the client actually received — which is not always `upstream.status`:
 * the Codex backend signals in-stream failures as a `response.failed`/`error`
 * SSE event on an HTTP 200, and those must not be reported as success.
 */
async function sendOpenAIAsAnthropic(
  upstream: globalThis.Response,
  res: Response,
  requestedStream: boolean,
  entry: LogEntry,
  report: OpenAIRelayReport,
  now: () => number,
): Promise<OpenAIIngressRelayResult> {
  const onUsage = (usage: CodexUsageTotals | undefined) => applyCodexUsage(entry, usage);

  // A non-OK response is never a Responses payload, whatever its content-type
  // — parsing it as an event stream or a completed response would translate a
  // real upstream failure (401/429/5xx) into an empty "success". Handle it
  // before any content-type dispatch and relay the upstream status verbatim,
  // never a synthesized 502.
  if (!upstream.ok) {
    const bodyText = await upstream.text();
    // Mirror the safe upstream headers so a client can honor the server's
    // backoff: without Retry-After a 429 tells the caller to slow down but not
    // for how long. content-type is skipped for the same reason as the
    // /v1/responses collected path — res.json() below only sets it when unset,
    // so a mirrored value would silently win over the JSON envelope's own.
    mirrorUpstreamHeaders(upstream.headers, (key, value) => {
      if (key.toLowerCase() === "content-type") return;
      res.setHeader(key, value);
    });
    res.status(upstream.status).json({
      type: "error",
      error: {
        type: anthropicErrorTypeForStatus(upstream.status),
        message: extractUpstreamErrorMessage(bodyText, upstream.status),
      },
    });
    report.upstreamReportedFailure = true;
    return { statusCode: upstream.status };
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    if (requestedStream) {
      // Headers are already flushed by the time a mid-stream failure surfaces,
      // so the client keeps the partial stream; reporting 502 here keeps the
      // activity log and error totals honest about what happened.
      const failure = await sendOpenAIStreamAsAnthropic(upstream, res, entry, onUsage, report, now);
      return { statusCode: failure === undefined ? upstream.status : 502 };
    }

    const collected = await collectOpenAIStreamAsAnthropicMessage(upstream, report, entry);
    onUsage(collected.usage);
    if (collected.failure !== undefined) {
      // Mirrors collectCodexResponseStream on the /v1/responses path: a stream
      // that ended in failure is a 502, never an empty 200 "success".
      res.status(502).json({
        type: "error",
        error: { type: "upstream_error", message: collected.failure },
      });
      return { statusCode: 502 };
    }
    res.status(upstream.status).json(collected.message);
    return { statusCode: upstream.status };
  }

  if (!contentType.includes("application/json")) {
    res.status(upstream.status);
    res.setHeader("content-type", contentType || "text/plain");
    res.send(await upstream.text());
    return { statusCode: upstream.status };
  }

  const json = await upstream.json() as OpenAIResponseCompleted;
  captureCodexResponse(entry, json);
  onUsage(usageFromResponseBody(json));
  res.status(upstream.status).json(openAIResponseToAnthropicMessage(json));
  return { statusCode: upstream.status };
}

async function collectOpenAIStreamAsAnthropicMessage(
  upstream: globalThis.Response,
  report: OpenAIRelayReport,
  entry: LogEntry,
): Promise<{
  message: ReturnType<typeof openAIResponseToAnthropicMessage>;
  usage: CodexUsageTotals | undefined;
  failure: string | undefined;
}> {
  const reader = upstream.body?.getReader();
  if (!reader) {
    // An event-stream response with no body cannot have reached a terminal
    // event. Reporting it as a failure keeps the caller from fabricating an
    // empty 200 — and it is upstream's doing, not a truncation a client
    // disconnect could account for, so the ingress must not write it off as a
    // cancellation when both happen at once.
    report.upstreamReportedFailure = true;
    return {
      message: openAIResponseToAnthropicMessage({ id: "", model: "", output: [], usage: {} }),
      usage: undefined,
      failure: "Upstream response had no body",
    };
  }

  const decoder = new TextDecoder();
  let remainder = "";
  let id = "";
  let model = "";
  let failure: string | undefined;
  let completed = false;
  let usage: OpenAIResponseCompleted["usage"] = {};
  let status: string | undefined;
  let incompleteDetails: { reason?: string } | undefined;
  const textByIndex = new Map<number, string>();
  const refusalByIndex = new Map<number, string>();
  const argumentsByIndex = new Map<number, string>();
  const pendingCallsByIndex = new Map<number, OpenAIFunctionCall>();
  const callsByIndex = new Map<number, OpenAIFunctionCall>();

  const applyEvent = (event: unknown) => {
    if (event && typeof event === "object") captureCodexResponse(entry, (event as { response?: unknown }).response);
    if (typeof event !== "object" || event === null) return;
    const openAIEvent = event as {
      type?: string;
      delta?: string;
      arguments?: string;
      output_index?: number;
      error?: { message?: string };
      item?: { type?: string; call_id?: string; name?: string; arguments?: string };
      response?: {
        id?: string;
        model?: string;
        status?: string;
        incomplete_details?: { reason?: string };
        error?: { message?: string };
        usage?: OpenAIResponseCompleted["usage"];
      };
    };
    const outputIndex = openAIEvent.output_index ?? 0;

    // Reported the moment it is seen, not when this function returns: the
    // read after it can be cut short by a client disconnect, and losing the
    // verdict there turns a real backend failure into a benign cancellation.
    if (openAIEvent.type === "response.failed") {
      failure = openAIEvent.response?.error?.message ?? "Response failed";
      report.upstreamReportedFailure = true;
      return;
    }

    if (openAIEvent.type === "error") {
      failure = openAIEvent.error?.message ?? "Upstream error event";
      report.upstreamReportedFailure = true;
      return;
    }

    if (openAIEvent.type === "response.created") {
      id = openAIEvent.response?.id ?? id;
      model = openAIEvent.response?.model ?? model;
      return;
    }

    if (openAIEvent.type === "response.output_text.delta") {
      textByIndex.set(outputIndex, (textByIndex.get(outputIndex) ?? "") + (openAIEvent.delta ?? ""));
      return;
    }

    if (openAIEvent.type === "response.refusal.delta") {
      refusalByIndex.set(outputIndex, (refusalByIndex.get(outputIndex) ?? "") + (openAIEvent.delta ?? ""));
      return;
    }

    if (openAIEvent.type === "response.output_item.added") {
      const item = openAIEvent.item;
      if (item?.type === "function_call") {
        if (!item.call_id?.trim() || !item.name?.trim()) {
          throw new OpenAIProtocolError("Invalid OpenAI function call metadata");
        }
        pendingCallsByIndex.set(outputIndex, {
          type: "function_call",
          call_id: item.call_id,
          name: item.name,
          arguments: item.arguments ?? "",
        });
      }
      return;
    }

    if (openAIEvent.type === "response.function_call_arguments.delta") {
      if (!pendingCallsByIndex.has(outputIndex)) return;
      argumentsByIndex.set(outputIndex, (argumentsByIndex.get(outputIndex) ?? "") + (openAIEvent.delta ?? ""));
      return;
    }

    if (openAIEvent.type === "response.function_call_arguments.done") {
      if (pendingCallsByIndex.has(outputIndex) && !argumentsByIndex.has(outputIndex) && openAIEvent.arguments) {
        argumentsByIndex.set(outputIndex, openAIEvent.arguments);
      }
      return;
    }

    if (openAIEvent.type === "response.output_item.done") {
      const item = openAIEvent.item;
      const pending = pendingCallsByIndex.get(outputIndex);
      if (item?.type === "function_call" || pending) {
        const callId = item?.call_id || pending?.call_id;
        const name = item?.name || pending?.name;
        if (!callId?.trim() || !name?.trim()) {
          throw new OpenAIProtocolError("Invalid OpenAI function call metadata");
        }
        callsByIndex.set(outputIndex, {
          type: "function_call",
          call_id: callId,
          name,
          arguments: item?.arguments || argumentsByIndex.get(outputIndex) || pending?.arguments || "",
        });
        pendingCallsByIndex.delete(outputIndex);
      }
      return;
    }

    if (terminalResponsePayload(event) !== undefined) {
      id = openAIEvent.response?.id ?? id;
      model = openAIEvent.response?.model ?? model;
      usage = openAIEvent.response?.usage ?? usage;
      // How the turn ended has to survive into the reconstructed response
      // below: it is what tells the translator to report `max_tokens` rather
      // than an `end_turn` that would make a truncated answer look deliberate.
      status = openAIEvent.response?.status ?? status;
      incompleteDetails = openAIEvent.response?.incomplete_details ?? incompleteDetails;
      completed = true;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    const parsed = parseSseLines(remainder + decoder.decode(value, { stream: true }), { tolerant: true });
    remainder = parsed.remainder;
    parsed.events.forEach(applyEvent);
  }

  const tail = decoder.decode();
  if (tail || remainder) {
    parseSseLines(remainder + tail + "\n", { tolerant: true }).events.forEach(applyEvent);
  }

  const output: OpenAIResponseOutputItem[] = [...new Set([
    ...textByIndex.keys(),
    ...refusalByIndex.keys(),
    ...callsByIndex.keys(),
  ])]
    .sort((a, b) => a - b)
    .flatMap((index): OpenAIResponseOutputItem[] => {
      const call = callsByIndex.get(index);
      if (call) return [{ ...call, arguments: call.arguments || argumentsByIndex.get(index) || "" }];
      const text = textByIndex.get(index);
      const refusal = refusalByIndex.get(index);
      const content = [
        ...(text ? [{ type: "output_text" as const, text }] : []),
        ...(refusal ? [{ type: "refusal" as const, refusal }] : []),
      ];
      return content.length > 0 ? [{ type: "message", role: "assistant", content }] : [];
    });

  const protocolFailure = pendingCallsByIndex.size > 0
    ? "OpenAI function call ended before completion"
    : undefined;
  if (protocolFailure) report.upstreamReportedFailure = true;

  return {
    message: openAIResponseToAnthropicMessage({
      id,
      model,
      output,
      usage,
      ...(status ? { status } : {}),
      ...(incompleteDetails ? { incomplete_details: incompleteDetails } : {}),
    }),
    usage: usageFromResponseBody({ usage }),
    // Tolerant parsing skips a malformed frame rather than aborting the read,
    // which keeps a bad nonterminal frame from truncating the stream — but it
    // also means a malformed *terminal* frame (`response.completed` or
    // `response.incomplete`) would silently vanish. Without an observed
    // terminal event there is no answer to return, so a stream that ends
    // without one (dropped terminal frame, or an upstream that simply stopped
    // mid-flight) is a failure rather than an empty success. An explicit
    // `response.failed`/`error` message wins, since it says more about what
    // went wrong.
    failure: failure
      ?? protocolFailure
      ?? (completed ? undefined : "Upstream stream ended without a terminal response event"),
  };
}

/** Returns the upstream failure message when the stream ended in one. */
async function sendOpenAIStreamAsAnthropic(
  upstream: globalThis.Response,
  res: Response,
  entry: LogEntry,
  onUsage: ((usage: CodexUsageTotals | undefined) => void) | undefined,
  report: OpenAIRelayReport,
  now: () => number,
): Promise<string | undefined> {
  res.status(upstream.status);
  res.setHeader("content-type", "text/event-stream");
  res.setHeader("cache-control", "no-cache");
  res.flushHeaders?.();

  const normalizer = createOpenAIStreamToAnthropicNormalizer();
  const reader = upstream.body?.getReader();
  if (!reader) {
    res.end();
    // No body means no terminal response event was ever possible either —
    // mirror collectOpenAIStreamAsAnthropicMessage's `!reader` case below
    // rather than reporting an empty stream as a success.
    report.upstreamReportedFailure = true;
    return "Upstream response had no body";
  }

  const decoder = new TextDecoder();
  let remainder = "";
  // Usage is applied once, after the stream ends: `applyCodexUsage`
  // accumulates into the process-wide totals, so calling it per terminal event
  // would double-count a stream that carried more than one. Mirrors
  // `createCodexUsageObserver`'s finish()-once contract.
  let totals: CodexUsageTotals | undefined;
  let failure: string | undefined;
  let completed = false;
  let cleanEof = false;
  const pendingToolCalls = new Set<number>();

  const writeProtocolError = () => {
    res.write(encodeSseEvent({
      type: "error",
      error: {
        type: "api_error",
        message: "Invalid or incomplete response from OpenAI",
      },
    }));
  };

  const inspect = (event: unknown): void => {
    if (event && typeof event === "object") captureCodexResponse(entry, (event as { response?: unknown }).response);
    totals = usageFromTerminalEvent(event) ?? totals;
    if (typeof event !== "object" || event === null) return;
    const typed = event as {
      type?: unknown;
      output_index?: number;
      item?: { type?: string };
      error?: { message?: string };
      response?: { error?: { message?: string } };
    };
    // Recorded as observed — an aborted read can reject on the very next
    // chunk, and this verdict has to outlive that.
    if (typed.type === "response.failed") {
      failure = typed.response?.error?.message ?? "Response failed";
      report.upstreamReportedFailure = true;
    } else if (typed.type === "error") {
      failure = typed.error?.message ?? "Upstream error event";
      report.upstreamReportedFailure = true;
    } else if (terminalResponsePayload(event) !== undefined) {
      completed = true;
    }
    if (typed.type === "response.output_item.added" && typed.item?.type === "function_call") {
      pendingToolCalls.add(typed.output_index ?? 0);
    } else if (typed.type === "response.output_item.done") {
      pendingToolCalls.delete(typed.output_index ?? 0);
    }
  };

  const relayEvents = async (events: unknown[]): Promise<boolean> => {
    for (const event of events) {
      inspect(event);
      for (const mapped of normalizer.convert(event as Parameters<typeof normalizer.convert>[0])) {
        if (!res.write(encodeSseEvent(mapped))) {
          // Do not consume another translated event or upstream chunk while
          // Node is buffering for a slow client. A close/error while waiting
          // ends the relay and explicitly releases the upstream reader.
          const drained = await waitForWritable(res);
          if (!drained) {
            await reader.cancel().catch(() => {});
            return false;
          }
        }
      }
    }
    return true;
  };

  try {
    while (true) {
      // A client disconnect ends this loop through the upstream fetch: the
      // ingress aborts its signal, which rejects the pending read. That is the
      // cancellation path for every relay here — `sendUpstreamResponse` adds a
      // close-event race on top only because it also relays bodies that may
      // not honour the signal.
      const { value, done } = await reader.read();
      if (done) break;
      if (entry.firstByteDurationMs === undefined) entry.firstByteDurationMs = now() - entry.ts;

      // Tolerant: one malformed frame must not abort the relay (which would
      // silently truncate the client's stream) nor discard the valid events
      // decoded from the same chunk.
      const parsed = parseSseLines(remainder + decoder.decode(value, { stream: true }), { tolerant: true });
      remainder = parsed.remainder;
      if (!await relayEvents(parsed.events)) return undefined;
    }

    const tail = decoder.decode();
    if (tail || remainder) {
      if (!await relayEvents(parseSseLines(remainder + tail + "\n", { tolerant: true }).events)) {
        return undefined;
      }
    }
    cleanEof = true;
    if (!completed && pendingToolCalls.size > 0 && failure === undefined) {
      failure = "OpenAI function call ended before completion";
      report.upstreamReportedFailure = true;
      writeProtocolError();
    }
  } catch (error) {
    if (!(error instanceof OpenAIProtocolError)) throw error;
    failure = error.message;
    report.upstreamReportedFailure = true;
    writeProtocolError();
    cleanEof = true;
    await reader.cancel().catch(() => {});
  } finally {
    if (cleanEof && !res.destroyed && !res.writableEnded) res.end();
    onUsage?.(totals);
  }
  // Mirrors collectOpenAIStreamAsAnthropicMessage: tolerant parsing skips a
  // malformed frame rather than aborting the relay, which also means a
  // malformed *terminal* frame (`response.completed` or `response.incomplete`)
  // would silently vanish. Without an observed terminal event the client
  // received a partial answer, not a finished one, so it is reported as a
  // failure (bytes already relayed to the client are unaffected — only the
  // status used for stats/activity changes). An explicit response.failed/error
  // message wins, since it says more about what went wrong.
  return failure ?? (completed ? undefined : "Upstream stream ended without a terminal response event");
}

export function mountMessagesCrossProviderRoute(
  app: Express,
  opts: MessagesCrossProviderRouteOptions,
): void {
  const forwardOpenAI = opts.forwardOpenAI ?? forwardOpenAICodexResponse;
  const prepareOpenAIAccount = opts.prepareOpenAIAccount ?? (async () => true);
  const recordActivity = opts.recordActivity ?? ((entry: LogEntry) => stats.addLog(entry));
  const now = opts.now ?? Date.now;

  app.post(
    "/v1/messages",
    express.json({
      // The Anthropic API accepts 32 MB, and this parser also buffers every
      // Claude-bound request, so a lower cap 413s long sessions with
      // screenshots. Same limit as /v1/responses.
      limit: "32mb",
      verify: (req, _res, buf) => {
        (req as Request)._ccRawBody = Buffer.from(buf);
      },
    }),
    answerFailuresAsAnthropicErrors(async (req: Request, res: Response, next: NextFunction) => {
      if (!isAnthropicMessagesRequest(req.body)) {
        res.status(400).json({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Expected Anthropic Messages request with messages array",
          },
        });
        return;
      }

      const requestedModel = typeof req.body.model === "string" ? req.body.model : undefined;
      const route = selectRoute(requestedModel, opts.modelRouting);
      if (route.provider !== "openai_subscription") {
        req._ccRouteContext = extractAnthropicRouteContext(requestedModel, opts.modelRouting);
        next();
        return;
      }

      let body: OpenAIResponsesRequest;
      try {
        body = anthropicToOpenAIResponses(req.body, opts.modelRouting);
      } catch (error) {
        res.status(400).json({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: error instanceof AnthropicConversionError
              ? error.message
              : "The request could not be translated for the OpenAI route",
          },
        });
        return;
      }
      const requestedStream = req.body.stream === true;

      await runOpenAIIngress({
        res,
        sessionKey: extractCodexSessionKey(req, req.body),
        requestedModel: route.upstreamModel,
        path: "/v1/messages",
        method: req.method,
        // A Claude-shaped client that happens to route to an OpenAI backend is
        // still that client — classify it the way the Claude path does.
        source: detectAnthropicClientSource(req.headers),
        openAIRouter: opts.openAIRouter,
        openAIPool: opts.openAIPool,
      usageRuntime: opts.usageRuntime,
        prepareOpenAIAccount,
        forwardOpenAI,
        forwardBody: body,
        recordActivity,
        now,
        envelope: MESSAGES_ENVELOPE,
        onUpstreamAuthFailure: opts.onUpstreamAuthFailure,
        timeoutMs: opts.timeoutMs,
        ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
        ...(opts.sameAccountRetryDelayMs !== undefined
          ? { sameAccountRetryDelayMs: opts.sameAccountRetryDelayMs }
          : {}),
        ...(opts.retryRefreshTimeoutMs !== undefined
          ? { retryRefreshTimeoutMs: opts.retryRefreshTimeoutMs }
          : {}),
        relay: (upstream, res, entry, report) =>
          sendOpenAIAsAnthropic(upstream, res, requestedStream, entry, report, now),
      });
    }),
  );
}

/**
 * Express 4 drops the promise an async handler returns, so a throw inside one
 * is an unhandled rejection that ends the whole daemon. Answer it as an
 * Anthropic `api_error` instead (or just end a response already under way).
 */
function answerFailuresAsAnthropicErrors(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    handler(req, res, next).catch((error: unknown) => {
      logError("proxy", 500, `${req.path} (OpenAI route) failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      res.status(500).json({
        type: "error",
        error: { type: "api_error", message: "Internal proxy error" },
      });
    });
  };
}
