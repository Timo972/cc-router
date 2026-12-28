import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, type ClientRequest, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import express from "express";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ReadableStream } from "stream/web";
import { mountMessagesCrossProviderRoute } from "../proxy/messages-cross-route.js";
import type { MessagesCrossProviderRouteOptions } from "../proxy/messages-cross-route.js";
import type { OpenAIResponsesRequest } from "../protocol/openai-responses-types.js";
import { SessionRouter } from "../proxy/session-router.js";
import { OpenAITokenPool } from "../providers/openai/token-pool.js";
import { applyCodexRateLimits, createOpenAIAccount, type OpenAIAccount } from "../providers/openai/account-state.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import { parseCodexRateLimits } from "../providers/openai/usage.js";
import { stats, type LogEntry } from "../proxy/stats.js";
import { startUsageRuntime } from "../usage/runtime.js";

type ForwardOpenAI = (opts: { account: OpenAISubscriptionAccount; body: OpenAIResponsesRequest; stream: boolean; signal?: AbortSignal }) => Promise<Response>;

async function withServer(
  app: ReturnType<typeof express>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind to a TCP port");
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
    });
  }
}

function makeRuntimeAccount(id: string): OpenAIAccount {
  return createOpenAIAccount({
    id,
    provider: "openai_subscription",
    accessToken: "header.e30.sig",
    refreshToken: "rt",
    expiresAt: Date.now() + 3_600_000,
    enabled: true,
  });
}

function mountWithPool(
  accounts: OpenAIAccount[],
  forwardOpenAI: ForwardOpenAI,
  extra: Partial<MessagesCrossProviderRouteOptions> = {},
  app = express(),
) {
  const openAIPool = new OpenAITokenPool(accounts);
  const openAIRouter = new SessionRouter<OpenAIAccount>(openAIPool);
  const activity: LogEntry[] = [];
  mountMessagesCrossProviderRoute(app, {
    openAIRouter,
    openAIPool,
    forwardOpenAI,
    recordActivity: entry => activity.push(entry),
    ...extra,
  });
  // Terminal handler so next()-passthrough cases (non-OpenAI models) resolve
  // instead of hanging when the test doesn't register its own downstream
  // middleware.
  app.use("/v1/messages", (_req, res) => {
    res.status(404).json({ notFound: true });
  });
  return { app, openAIPool, openAIRouter, activity };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function forceFirstWriteBackpressure(app: ReturnType<typeof express>): {
  blocked: Promise<void>;
  response: () => ServerResponse;
} {
  const blocked = deferred<void>();
  let response: ServerResponse | undefined;
  app.use((_req, res, next) => {
    response = res;
    const write = res.write.bind(res);
    let firstWrite = true;
    res.write = ((chunk: string | Uint8Array) => {
      const accepted = write(chunk);
      if (firstWrite) {
        firstWrite = false;
        blocked.resolve();
        return false;
      }
      return accepted;
    }) as typeof res.write;
    next();
  });
  return {
    blocked: blocked.promise,
    response: () => {
      if (!response) throw new Error("response not initialized");
      return response;
    },
  };
}

function postMessages(baseUrl: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      model: "openai/gpt-5.6-luna",
      max_tokens: 128,
      messages: [{ role: "user", content: "hi" }],
      ...body,
    }),
  });
}

const CROSS_SSE_BODY = `event: response.completed\ndata: ${JSON.stringify({
  type: "response.completed",
  response: { id: "resp_1", model: "gpt-5.6-luna", usage: { input_tokens: 10, output_tokens: 5 } },
})}\n\n`;

function crossSseResponse(headers: Record<string, string> = {}): Response {
  return new Response(CROSS_SSE_BODY, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

/**
 * Reads an SSE body the way the Anthropic TypeScript SDK does: a message
 * without an `event:` line is skipped (`if (sse.event === null) continue;`),
 * so only named events ever reach Claude Code.
 */
function readAsAnthropicSdk(body: string): Array<{ event: string; data: { type?: string; error?: unknown } }> {
  const messages: Array<{ event: string; data: { type?: string; error?: unknown } }> = [];
  let event: string | null = null;
  let data: string[] = [];
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (line === "") {
      if (event !== null) messages.push({ event, data: JSON.parse(data.join("\n")) });
      event = null;
      data = [];
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return messages;
}

describe("mountMessagesCrossProviderRoute", () => {
  it("does not continue OpenAI-routed messages into Anthropic account selection", async () => {
    const anthropicSelection = vi.fn();
    const app = express();
    const openAIPool = new OpenAITokenPool([makeRuntimeAccount("openai-victor")]);
    const openAIRouter = new SessionRouter<OpenAIAccount>(openAIPool);
    mountMessagesCrossProviderRoute(app, {
      openAIRouter,
      openAIPool,
      forwardOpenAI: async () => new Response(JSON.stringify({
        id: "resp_1",
        model: "gpt-5.5",
        output: [],
        usage: {},
      }), {
        headers: { "content-type": "application/json" },
      }),
    });
    app.use("/v1/messages", (_req, res) => {
      anthropicSelection();
      res.status(500).end();
    });

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          messages: [{ role: "user", content: "hi" }],
        }),
      });

      expect(res.status).toBe(200);
      expect(anthropicSelection).not.toHaveBeenCalled();
    });
  });

  it("translates Claude Code openai/* messages into Responses and returns Anthropic-shaped JSON", async () => {
    const forwardedBodies: OpenAIResponsesRequest[] = [];
    const forward: ForwardOpenAI = async ({ body }) => {
      forwardedBodies.push(body);
      return new Response(JSON.stringify({
        id: "resp_1",
        model: "gpt-5.5",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        ],
        usage: { input_tokens: 4, output_tokens: 2 },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: "resp_1",
        type: "message",
        role: "assistant",
        model: "gpt-5.5",
        content: [{ type: "text", text: "Done." }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 },
      });
      expect(forwardedBodies).toEqual([
        {
          model: "gpt-5.5",
          input: [
            { role: "user", content: [{ type: "input_text", text: "hi" }] },
          ],
          max_output_tokens: 128,
          stream: false,
        },
      ]);
    });
  });

  it("applies configured OpenAI aliases when Claude Code cross-routes to OpenAI", async () => {
    const forwardedBodies: OpenAIResponsesRequest[] = [];
    const forward: ForwardOpenAI = async ({ body }) => {
      forwardedBodies.push(body);
      return new Response(JSON.stringify({
        id: "resp_1",
        model: "gpt-5-codex",
        output: [],
        usage: {},
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward, {
      modelRouting: { openAIAliases: { codex: "gpt-5-codex" } },
    });

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/codex",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
        }),
      });

      expect(res.status).toBe(200);
      expect(forwardedBodies[0].model).toBe("gpt-5-codex");
    });
  });

  it("refreshes the selected OpenAI account before Claude Code cross-routing", async () => {
    const prepare = vi.fn().mockResolvedValue(true);
    const forward = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "resp_1",
      model: "gpt-5.5",
      output: [],
      usage: {},
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward, {
      prepareOpenAIAccount: prepare,
    });

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          messages: [{ role: "user", content: "hi" }],
        }),
      });

      expect(res.status).toBe(200);
      expect(prepare).toHaveBeenCalledOnce();
      expect(forward).toHaveBeenCalledOnce();
    });
  });

  it("collapses OpenAI Responses SSE into Anthropic-shaped JSON for non-stream messages", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.4-mini\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Done.\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.4-mini\",\"usage\":{\"input_tokens\":4,\"output_tokens\":2}}}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.4-mini",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({
        id: "resp_1",
        type: "message",
        role: "assistant",
        model: "gpt-5.4-mini",
        content: [{ type: "text", text: "Done." }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 },
      });
    });
  });

  it("collapses OpenAI Responses SSE ending in response.incomplete into Anthropic-shaped JSON with its usage, not a 502", async () => {
    // response.incomplete fires when generation stops without completing
    // (e.g. hitting max_output_tokens), but still carries a full response
    // with usage — a usable partial answer, not a transport failure.
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.4-mini\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.4-mini\",\"usage\":{\"input_tokens\":4,\"output_tokens\":2},\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.4-mini",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({
        id: "resp_1",
        type: "message",
        role: "assistant",
        model: "gpt-5.4-mini",
        content: [{ type: "text", text: "Par" }],
        // The turn was cut off by the output-token ceiling, so it must not be
        // reported as a deliberate end_turn — and this reconstructed-response
        // path, not the JSON branch, is what a non-streaming client gets since
        // Codex always streams.
        stop_reason: "max_tokens",
        stop_sequence: null,
        usage: { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 },
      });
    });

    expect(activity.some(entry => entry.type === "error")).toBe(false);
    const routeEntry = activity.find(entry => entry.type === "route");
    expect(routeEntry).toEqual(expect.objectContaining({ statusCode: 200 }));
  });

  it("reports a 502 when a non-stream collect never sees a completion event", async () => {
    // The terminal frame is malformed JSON: tolerant parsing drops it rather
    // than aborting the read, so without a completion check the collector
    // would hand the client a fabricated empty message on a 200.
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.completed\",\"response\":{\"id\":\n\n"));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      });

      expect(res.status).toBe(502);
      const body = await res.json() as { type: string; error: { type: string } };
      expect(body.type).toBe("error");
      expect(body.error.type).toBe("upstream_error");
    });

    expect(activity.some(entry => entry.type === "error" && entry.statusCode === 502)).toBe(true);
  });

  it("reports a 502 when a non-stream collect's terminal event carries no response object", async () => {
    // Well-formed SSE and a real terminal event type, but nothing to read a
    // response out of. Treating the type alone as terminal turned this into a
    // fabricated empty assistant turn on a 200.
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.incomplete\",\"response\":null}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      });

      expect(res.status).toBe(502);
      const body = await res.json() as { type: string; error: { type: string } };
      expect(body.type).toBe("error");
      expect(body.error.type).toBe("upstream_error");
    });

    expect(activity.some(entry => entry.type === "error" && entry.statusCode === 502)).toBe(true);
  });

  it("reports a 502 when a non-stream collect gets a truncated stream", async () => {
    // Every frame parses, but the stream simply stops before completing —
    // partial text must not be dressed up as a finished answer.
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      });

      expect(res.status).toBe(502);
    });
  });

  it("streams OpenAI Responses SSE back as Anthropic Messages SSE", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const text = await res.text();
      expect(text).toContain("data: {\"type\":\"message_start\"");
      expect(text).toContain("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hi\"}}");
      expect(text).toContain("data: {\"type\":\"message_stop\"}");
    });
  });

  it("names every translated stream event so the Anthropic SDK does not skip it", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"
      + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n"
      + "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      expect(res.status).toBe(200);
      const events = readAsAnthropicSdk(await res.text());

      expect(events.map(message => message.event)).toEqual([
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ]);
      for (const message of events) expect(message.data.type).toBe(message.event);
    });
  });

  it.each([true, false])("reports input, cache and output tokens the Anthropic way and accounts them once (stream: %s)", async stream => {
    // OpenAI counts the 700 cached and 200 cache-written tokens inside its
    // 1000 input tokens. Anthropic's input_tokens leaves both out, and a
    // client adds the three fields up to get the size of its context.
    const forward: ForwardOpenAI = async () => new Response(
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"
      + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n"
      + `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          model: "gpt-5.5",
          usage: {
            input_tokens: 1000,
            input_tokens_details: { cached_tokens: 700, cache_write_tokens: 200 },
            output_tokens: 50,
            output_tokens_details: { reasoning_tokens: 30 },
            total_tokens: 1050,
          },
        },
      })}\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const directory = mkdtempSync(join(tmpdir(), "cc-router-cross-usage-"));
    const usageRuntime = startUsageRuntime(directory, [{ id: "openai-victor", provider: "openai_subscription" }]);
    try {
      const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward, { usageRuntime });
      const before = {
        input: stats.totalInputTokens, cacheRead: stats.totalCacheReadTokens, output: stats.totalOutputTokens,
      };

      await withServer(app, async baseUrl => {
        const res = await postMessages(baseUrl, { stream });
        const clientUsage = stream
          ? readAsAnthropicSdk(await res.text()).find(message => message.event === "message_delta")?.data
          : await res.json();

        expect(clientUsage).toMatchObject({
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 700,
            output_tokens: 50,
          },
        });
      });

      // The router's own numbers come from the upstream event, once. It has no
      // rate for OpenAI cache writes and keeps them with the uncached input.
      expect(activity).toHaveLength(1);
      expect(activity[0]).toMatchObject({ inputTokens: 300, cacheReadTokens: 700, outputTokens: 50 });
      expect(stats.totalInputTokens - before.input).toBe(300);
      expect(stats.totalCacheReadTokens - before.cacheRead).toBe(700);
      expect(stats.totalOutputTokens - before.output).toBe(50);
      expect(usageRuntime.snapshot().observations).toHaveLength(1);
      expect(usageRuntime.snapshot().observations[0]).toMatchObject({
        complete: true, tokens: { input: 300, cacheRead: 700, cacheWrite: 0, output: 50 },
      });
    } finally {
      usageRuntime.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("relays an upstream response.failed mid-stream as an Anthropic error event", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"
      + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"
      + "data: {\"type\":\"response.failed\",\"response\":{\"id\":\"resp_1\",\"error\":{\"code\":\"server_is_overloaded\",\"message\":\"model overloaded\"}}}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      const events = readAsAnthropicSdk(await res.text());

      expect(events.at(-1)).toEqual({
        event: "error",
        data: { type: "error", error: { type: "overloaded_error", message: "model overloaded" } },
      });
      expect(events.map(message => message.event)).not.toContain("message_stop");
    });

    expect(activity).toContainEqual(expect.objectContaining({ type: "error", statusCode: 502 }));
  });

  it("relays Codex's `error` then `response.failed` as a single Anthropic error event", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"
      + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"
      + "data: {\"type\":\"error\",\"code\":\"rate_limit_exceeded\",\"message\":\"usage limit reached\"}\n\n"
      + "data: {\"type\":\"response.failed\",\"response\":{\"id\":\"resp_1\",\"error\":{\"code\":\"server_error\",\"message\":\"response failed\"}}}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      const events = readAsAnthropicSdk(await res.text());

      expect(events.filter(message => message.event === "error")).toEqual([{
        event: "error",
        data: { type: "error", error: { type: "rate_limit_error", message: "usage limit reached" } },
      }]);
      expect(events.at(-1)?.event).toBe("error");
    });

    expect(activity).toContainEqual(expect.objectContaining({ type: "error", statusCode: 502 }));
  });

  it.each([
    ["top-level message", { type: "error", code: "server_error", message: "The backend fell over", param: null }, "The backend fell over"],
    ["nested error.message", { type: "error", error: { type: "server_error", message: "Nested reason" } }, "Nested reason"],
    ["no message at all", { type: "error" }, "Upstream error event"],
  ])("answers a non-stream request with the reason of an upstream error event: %s", async (_name, event, message) => {
    const forward: ForwardOpenAI = async () => new Response(
      `data: ${JSON.stringify(event)}\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: false });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ type: "error", error: { type: "upstream_error", message } });
    });
    expect(activity).toEqual([expect.objectContaining({ type: "error", statusCode: 502 })]);
  });

  it("names the protocol error event written for a broken tool call stream", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", call_id: "call_1", name: "read_file" },
      })}\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      const events = readAsAnthropicSdk(await res.text());

      expect(events.at(-1)).toEqual({
        event: "error",
        data: { type: "error", error: { type: "api_error", message: "Invalid or incomplete response from OpenAI" } },
      });
    });
  });

  it("pauses upstream reads while a translated stream waits for downstream drain", async () => {
    const app = express();
    const pressure = forceFirstWriteBackpressure(app);
    const encoder = new TextEncoder();
    const frames = [
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n",
      "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n",
      "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
    ];
    let pulls = 0;
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          const frame = frames.shift();
          if (frame === undefined) controller.close();
          else controller.enqueue(encoder.encode(frame));
        },
      }, { highWaterMark: 0 }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    mountWithPool([makeRuntimeAccount("openai-victor")], forward, {}, app);

    await withServer(app, async baseUrl => {
      const responsePromise = postMessages(baseUrl, { stream: true });
      await pressure.blocked;

      await new Promise<void>(resolve => setImmediate(resolve));
      expect(pulls).toBe(1);

      pressure.response().emit("drain");
      const res = await responsePromise;
      expect(await res.text()).toContain("message_stop");
      expect(pulls).toBe(4);
    });
  });

  it("streams OpenAI Responses SSE ending in response.incomplete as Anthropic Messages SSE, recording the upstream 200 rather than a 502", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1},\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.5",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const text = await res.text();
      expect(text).toContain("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Par\"}}");
    });

    expect(activity.some(entry => entry.type === "error" && entry.statusCode === 502)).toBe(false);
    const routeEntry = activity.find(entry => entry.type === "route");
    expect(routeEntry).toEqual(expect.objectContaining({ statusCode: 200 }));
  });

  it("preserves refusal text when collapsing SSE into a non-stream response", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          const push = (event: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          push({ type: "response.created", response: { id: "resp_refusal", model: "gpt-5.5" } });
          push({ type: "response.refusal.delta", output_index: 0, delta: "I cannot help with that." });
          push({ type: "response.output_item.done", output_index: 0 });
          push({
            type: "response.completed",
            response: { id: "resp_refusal", model: "gpt-5.5", usage: { input_tokens: 5, output_tokens: 6 } },
          });
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: false });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        content: [{ type: "text", text: "I cannot help with that." }],
        stop_reason: "refusal",
      });
    });
  });

  it("collapses a function-call stream into an Anthropic tool_use response", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          const push = (event: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          push({ type: "response.created", response: { id: "resp_tool", model: "gpt-5.5" } });
          push({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", call_id: "call_1", name: "read_file", arguments: "" },
          });
          push({
            type: "response.function_call_arguments.done",
            output_index: 0,
            arguments: "{\"path\":\"README.md\"}",
          });
          push({ type: "response.output_item.done", output_index: 0 });
          push({
            type: "response.completed",
            response: { id: "resp_tool", model: "gpt-5.5", usage: { input_tokens: 8, output_tokens: 4 } },
          });
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: false });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: "resp_tool",
        type: "message",
        role: "assistant",
        model: "gpt-5.5",
        content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "README.md" } }],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4 },
      });
    });
  });

  it("streams function calls back as Anthropic tool_use events", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          const push = (event: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          push({ type: "response.created", response: { id: "resp_tool", model: "gpt-5.5" } });
          push({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", call_id: "call_1", name: "read_file" },
          });
          push({ type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"path\":" });
          push({ type: "response.function_call_arguments.delta", output_index: 0, delta: "\"README.md\"}" });
          push({ type: "response.output_item.done", output_index: 0 });
          push({ type: "response.completed", response: { id: "resp_tool", model: "gpt-5.5", usage: { output_tokens: 4 } } });
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('"content_block":{"type":"tool_use","id":"call_1","name":"read_file","input":{}}');
      expect(text).toContain('"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}');
      expect(text).toContain('"stop_reason":"tool_use"');
    });
  });

  it("emits an Anthropic error when a streaming tool call ends prematurely", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const event = {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", call_id: "call_1", name: "dangerous_default_tool" },
          };
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      const text = await res.text();
      expect(text).toContain('"type":"error"');
      expect(text).toContain("Invalid or incomplete response from OpenAI");
    });

    expect(activity).toContainEqual(expect.objectContaining({ type: "error", statusCode: 502 }));
  });

  it("emits an Anthropic error for streamed function calls without a call_id", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const event = {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", name: "read_file" },
          };
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      const text = await res.text();
      expect(text).toContain('"type":"error"');
      expect(text).toContain("Invalid or incomplete response from OpenAI");
    });
  });

  it("passes non-openai models to later Anthropic proxy middleware with route context and replayable raw body", async () => {
    const app = express();
    const nextSpy = vi.fn();
    const openAIPool = new OpenAITokenPool([]);
    const openAIRouter = new SessionRouter<OpenAIAccount>(openAIPool);

    mountMessagesCrossProviderRoute(app, {
      openAIRouter,
      openAIPool,
      forwardOpenAI: async () => new Response("unused"),
    });
    app.use("/v1/messages", (req, res) => {
      nextSpy();
      res.json({
        rawBody: req._ccRawBody?.toString("utf8"),
        routeContext: req._ccRouteContext,
      });
    });

    await withServer(app, async baseUrl => {
      const body = {
        model: "claude/sonnet",
        messages: [{ role: "user", content: "hi" }],
      };
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        rawBody: JSON.stringify(body),
        routeContext: {
          requestedModel: "claude-sonnet-4-5",
          modelFamily: "sonnet",
        },
      });
      expect(nextSpy).toHaveBeenCalledOnce();
    });
  });

  it.each([42, { future: "model" }])(
    "treats a non-string Messages model as the default Anthropic route: %j",
    async (model) => {
      const app = express();
      const openAIPool = new OpenAITokenPool([]);
      const openAIRouter = new SessionRouter<OpenAIAccount>(openAIPool);
      mountMessagesCrossProviderRoute(app, {
        openAIRouter,
        openAIPool,
        forwardOpenAI: async () => new Response("unused"),
      });
      app.use("/v1/messages", (req, res) => {
        res.json({ routeContext: req._ccRouteContext });
      });

      await withServer(app, async baseUrl => {
        const res = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "hi" }],
          }),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          routeContext: {
            requestedModel: "claude-sonnet-4-5",
            modelFamily: "sonnet",
          },
        });
      });
    },
  );
});

describe("mountMessagesCrossProviderRoute crash safety (F1)", () => {
  it("returns a local 502 in the Anthropic error envelope when forwardOpenAI rejects, and does not crash the process", async () => {
    const forward: ForwardOpenAI = async () => {
      throw new Error("network down");
    };
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual(
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({ type: "upstream_error" }),
        }),
      );
    });

    expect(activity.some(entry => entry.type === "error" && entry.statusCode === 502)).toBe(true);
  });

  it("translates a pasted screenshot and Claude thinking history for an OpenAI model", async () => {
    const forwardedBodies: OpenAIResponsesRequest[] = [];
    const forward: ForwardOpenAI = async ({ body }) => {
      forwardedBodies.push(body);
      return crossSseResponse();
    };
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {
        model: "gpt-5",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "sig" }, { type: "text", text: "Hello." }] },
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
              { type: "text", text: "What is this?" },
            ],
          },
        ],
      });

      expect(res.status).toBe(200);
      await res.text();
    });

    expect(forwardedBodies[0]?.input.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
        { type: "input_text", text: "What is this?" },
      ],
    });
  });

  it("accepts request bodies above 10 MB, like the Anthropic API's 32 MB limit", async () => {
    const forward: ForwardOpenAI = async () => crossSseResponse();
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const screenshot = "A".repeat(11 * 1024 * 1024);
      const res = await postMessages(baseUrl, {
        messages: [{
          role: "user",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: screenshot } }],
        }],
      });

      expect(res.status).toBe(200);
      await res.text();
    });
  });

  it("answers an untranslatable OpenAI-routed request with an Anthropic 400", async () => {
    const forward = vi.fn<ForwardOpenAI>();
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { messages: [{ role: "user", content: 42 }] });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Each message content must be a string or an array of content blocks",
        },
      });
    });

    expect(forward).not.toHaveBeenCalled();
  });

  it("answers an unexpected handler failure with an Anthropic 500 instead of crashing", async () => {
    const forward = vi.fn<ForwardOpenAI>();
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward, {
      now: () => { throw new Error("clock exploded at C:\\secret\\path.ts"); },
    });

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});

      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toContain("application/json");
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        type: "error",
        error: { type: "api_error", message: "Internal proxy error" },
      });
      expect(text).not.toContain("secret");
    });
  });

  it("breaks a response under way on an unexpected failure and still records and releases the attempt", async () => {
    let response: ServerResponse | undefined;
    const app = express();
    app.use((_req, res, next) => { response = res; next(); });
    // The local 502 for a failed forward cannot be sent any more once part of
    // a response is out, so the ingress itself rejects.
    const forward: ForwardOpenAI = async () => {
      await new Promise<void>(resolve => { response!.write("partial", () => resolve()); });
      throw new Error("socket hang up");
    };
    const directory = mkdtempSync(join(tmpdir(), "cc-router-cross-usage-"));
    const usageRuntime = startUsageRuntime(directory, [{ id: "openai-victor", provider: "openai_subscription" }]);
    try {
      const { activity, openAIPool } = mountWithPool([makeRuntimeAccount("openai-victor")], forward, { usageRuntime }, app);

      await withServer(app, async baseUrl => {
        const res = await postMessages(baseUrl, { stream: true });
        const reader = res.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe("partial");
        await expect(reader.read()).rejects.toThrow();

        await vi.waitFor(() => expect(openAIPool.getInFlight("openai-victor")).toBe(0));
      });

      expect(activity).toEqual([expect.objectContaining({ accountId: "openai-victor", type: "error", statusCode: 502 })]);
      // Settled as an incomplete attempt, not left open until the shutdown.
      expect(usageRuntime.snapshot().observations).toEqual([expect.objectContaining({ complete: false, settled: true })]);
    } finally {
      usageRuntime.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("turns an upstream response.failed on a 200 SSE stream into a 502, not an empty success", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5\"}}\n\n"
      + "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"model overloaded\"}}}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({
        type: "error",
        error: { type: "upstream_error", message: "model overloaded" },
      });
    });

    expect(activity.some(entry => entry.type === "error" && entry.statusCode === 502)).toBe(true);
  });

  it("relays an upstream JSON failure body as an Anthropic error envelope", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      JSON.stringify({ error: { message: "rate limit reached" } }),
      { status: 429, headers: { "content-type": "application/json" } },
    );
    const { app } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});

      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        type: "error",
        error: { type: "rate_limit_error", message: "rate limit reached" },
      });
    });
  });

  it("reports a bodyless collected stream as a failure even if the client left first", async () => {
    const account = makeRuntimeAccount("openai-victor");
    const forwardStarted = deferred<void>();
    const forward: ForwardOpenAI = async opts => {
      forwardStarted.resolve();
      // Hold the response until the ingress has actually registered the
      // disconnect — waiting on the client's own close event is not enough,
      // since the server observes it a tick later. That ordering is the whole
      // question here: whether a bodyless stream arriving after the hangup
      // reads as upstream's failure or as ours to ignore.
      await new Promise<void>(resolve => {
        if (opts.signal?.aborted) resolve();
        else opts.signal?.addEventListener("abort", () => resolve());
      });
      return new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const { app, activity } = mountWithPool([account], forward);

    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    let client: ClientRequest | undefined;

    try {
      const port = (server.address() as AddressInfo).port;
      const body = JSON.stringify({
        model: "openai/gpt-5.6-luna",
        max_tokens: 128,
        messages: [{ role: "user", content: "hi" }],
        stream: false,
      });
      const clientClosed = new Promise<void>(resolve => {
        client = httpRequest({
          host: "127.0.0.1",
          port,
          path: "/v1/messages",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        });
        client.on("error", () => resolve());
        client.on("close", () => resolve());
        client.end(body);
      });

      await forwardStarted.promise;
      client!.destroy();
      await clientClosed;

      await vi.waitFor(() => expect(activity).toHaveLength(1));
      // An event-stream response with no body is upstream's failure. A client
      // that happened to leave first does not make it disappear.
      expect(activity[0]).toEqual(expect.objectContaining({ type: "error", statusCode: 502 }));
      expect(account.errorCount).toBe(1);
    } finally {
      client?.destroy();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  it("keeps an explicit response.failed when the client disconnects before EOF", async () => {
    const account = makeRuntimeAccount("openai-victor");
    const failedSent = deferred<void>();
    const forward: ForwardOpenAI = async opts => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"boom\"}}}\n\n"));
          failedSent.resolve();
          // Aborting a real fetch errors its body, so the pending read rejects
          // — which is what loses a verdict carried on the return value.
          opts.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([account], forward);

    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    let client: ClientRequest | undefined;

    try {
      const port = (server.address() as AddressInfo).port;
      const body = JSON.stringify({
        model: "openai/gpt-5.6-luna",
        max_tokens: 128,
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      });
      const clientClosed = new Promise<void>(resolve => {
        client = httpRequest({
          host: "127.0.0.1",
          port,
          path: "/v1/messages",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        });
        client.on("error", () => resolve());
        client.on("close", () => resolve());
        client.end(body);
      });

      await failedSent.promise;
      client!.destroy();
      await clientClosed;
      await vi.waitFor(() => expect(activity).toHaveLength(1));

      // The relay throws on the aborted read, after upstream had already said
      // the turn failed. Treating that as a cancellation would clear the
      // account's consecutive errors on a request that genuinely failed.
      expect(activity[0]).toEqual(expect.objectContaining({ type: "error", statusCode: 502 }));
      expect(account.errorCount).toBe(1);
      expect(account.consecutiveErrors).toBe(1);
    } finally {
      client?.destroy();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  it("reports a 502 for a streamed response whose terminal frame is malformed, without altering the relayed bytes", async () => {
    // The terminal response.completed frame is malformed JSON: tolerant
    // parsing drops it rather than aborting the relay, so without a
    // completion check this stream would be reported as an ordinary success
    // even though the client never received a finished answer.
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.completed\",\"response\":{\"id\":\n\n"));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      // Headers are already flushed by the time the missing completion is
      // detected, so the client still gets the real HTTP 200 and whatever
      // normalized events had already streamed — only message_stop, which is
      // only emitted in response to response.completed, is missing.
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("message_start");
      expect(text).toContain("\"text\":\"Hi\"");
      expect(text).not.toContain("message_stop");
    });

    const errorEntry = activity.find(entry => entry.type === "error");
    expect(errorEntry).toEqual(expect.objectContaining({ statusCode: 502 }));
  });

  it("does not close a streamed message when the terminal frame carries no response object", async () => {
    // Well-formed SSE, real terminal event type, nothing inside it. The
    // lifecycle already reports this stream as failed; emitting message_stop
    // with end_turn would tell the client the opposite.
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.incomplete\",\"response\":null}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("message_start");
      expect(text).toContain("\"text\":\"Hi\"");
      expect(text).not.toContain("message_stop");
      expect(text).not.toContain("end_turn");
    });

    const errorEntry = activity.find(entry => entry.type === "error");
    expect(errorEntry).toEqual(expect.objectContaining({ statusCode: 502 }));
  });

  it("reports a 502 for a streamed response that stops before response.completed, without altering the relayed bytes", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.5\"}}\n\n"));
          controller.enqueue(encoder.encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Par\"}\n\n"));
          controller.close();
        },
      }) as BodyInit,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("message_start");
      expect(text).not.toContain("message_stop");
    });

    const errorEntry = activity.find(entry => entry.type === "error");
    expect(errorEntry).toEqual(expect.objectContaining({ statusCode: 502 }));
  });

  it("keeps relaying valid events when a malformed SSE frame shares the chunk", async () => {
    const forward: ForwardOpenAI = async () => new Response(
      "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5\"}}\n\n"
      + "data: not-json\n\n"
      + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n"
      + "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5\",\"usage\":{\"input_tokens\":7,\"output_tokens\":3}}}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const { app, activity } = mountWithPool([makeRuntimeAccount("openai-victor")], forward);

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, { stream: true });
      const body = await res.text();

      expect(res.status).toBe(200);
      // The malformed frame is skipped; the surrounding valid events survive.
      expect(body).toContain("message_start");
      expect(body).toContain("hello");
      expect(body).toContain("message_stop");
    });

    const routed = activity.find(entry => entry.path === "/v1/messages");
    expect(routed?.inputTokens).toBe(7);
    expect(routed?.outputTokens).toBe(3);
  });
});

describe("mountMessagesCrossProviderRoute P1: real transport error relay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mountWithRealTransport(account: OpenAIAccount) {
    const app = express();
    const openAIPool = new OpenAITokenPool([account]);
    const openAIRouter = new SessionRouter<OpenAIAccount>(openAIPool);
    // forwardOpenAI is deliberately omitted: mountMessagesCrossProviderRoute
    // falls back to the real forwardOpenAICodexResponse transport, so these
    // tests exercise its actual content-type handling end to end rather than
    // a hand-rolled ForwardOpenAI stub.
    mountMessagesCrossProviderRoute(app, { openAIRouter, openAIPool });
    return { app };
  }

  /**
   * Stubs only the Codex backend call, not `fetch` itself: `postMessages`
   * below also calls the global `fetch` to reach this test's own local
   * server, so a blanket `mockResolvedValue` would swallow that request too
   * and never actually exercise the route under test.
   */
  function mockCodexUpstream(response: Response): void {
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("chatgpt.com/backend-api/codex/responses")) return response;
      return realFetch(input, init);
    });
  }

  it("relays a real upstream 429 JSON failure through the actual Codex transport, not a synthesized 502", async () => {
    mockCodexUpstream(new Response(
      JSON.stringify({ error: { message: "rate limit reached" } }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "120",
          "x-codex-primary-used-percent": "100",
          // Must not survive the relay: hop-by-hop, and an upstream cookie.
          "connection": "keep-alive",
          "set-cookie": "session=leak",
        },
      },
    ));
    const { app } = mountWithRealTransport(makeRuntimeAccount("openai-victor"));

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});
      expect(res.status).toBe(429);
      // Without Retry-After a 429 tells the caller to back off but not for how long.
      expect(res.headers.get("retry-after")).toBe("120");
      expect(res.headers.get("x-codex-primary-used-percent")).toBe("100");
      expect(res.headers.get("set-cookie")).toBeNull();
      // The JSON envelope still owns the content type.
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({
        type: "error",
        error: { type: "rate_limit_error", message: "rate limit reached" },
      });
    });
  });

  it("relays a real upstream 401 JSON failure through the actual Codex transport", async () => {
    mockCodexUpstream(new Response(
      JSON.stringify({ error: { message: "invalid bearer token" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    ));
    const { app } = mountWithRealTransport(makeRuntimeAccount("openai-victor"));

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        type: "error",
        error: { type: "authentication_error", message: "invalid bearer token" },
      });
    });
  });

  it("relays a real upstream non-JSON error body through the actual Codex transport, keeping its own content-type", async () => {
    mockCodexUpstream(new Response(
      "Service Unavailable",
      { status: 503, headers: { "content-type": "text/plain" } },
    ));
    const { app } = mountWithRealTransport(makeRuntimeAccount("openai-victor"));

    await withServer(app, async baseUrl => {
      const res = await postMessages(baseUrl, {});
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        type: "error",
        error: { type: "upstream_error", message: "Service Unavailable" },
      });
    });
  });
});

describe("messages cross-route sticky routing", () => {
  it("routes repeated x-claude-code-session-id requests to the same account", async () => {
    const accounts = [makeRuntimeAccount("openai-a"), makeRuntimeAccount("openai-b")];
    const seen: string[] = [];
    const forwardOpenAI = vi.fn(async (opts: { account: OpenAISubscriptionAccount }) => {
      seen.push(opts.account.id);
      return crossSseResponse();
    });
    const { app } = mountWithPool(accounts, forwardOpenAI);

    await withServer(app, async baseUrl => {
      await (await postMessages(baseUrl, {}, { "x-claude-code-session-id": "s1" })).text();
      await (await postMessages(baseUrl, {}, { "x-claude-code-session-id": "s1" })).text();
      await (await postMessages(baseUrl, {}, { "x-claude-code-session-id": "s2" })).text();
    });

    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).not.toBe(seen[0]);
  });

  it("applies x-codex-* headers from cross-route responses to the account snapshot", async () => {
    const account = makeRuntimeAccount("openai-a");
    const { app } = mountWithPool([account], vi.fn(async () => crossSseResponse({
      "x-codex-primary-used-percent": "33",
    })));

    await withServer(app, async baseUrl => {
      await (await postMessages(baseUrl, {})).text();
    });

    expect(account.rateLimits.buckets.get("codex")?.primary?.utilization).toBeCloseTo(0.33);
  });

  it("absorbs an upstream 429 by failing over within the request and cools the account", async () => {
    const accounts = [makeRuntimeAccount("openai-a"), makeRuntimeAccount("openai-b")];
    const seen: string[] = [];
    const forwardOpenAI = vi.fn(async (opts: { account: OpenAISubscriptionAccount }) => {
      seen.push(opts.account.id);
      if (seen.length === 1) {
        return new Response("{\"error\":\"limit\"}", {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      }
      return crossSseResponse();
    });
    const { app, openAIPool } = mountWithPool(accounts, forwardOpenAI);

    await withServer(app, async baseUrl => {
      // The router retries the 429 on the idle account itself; the client only
      // ever sees the successful response.
      const first = await postMessages(baseUrl, {}, { "x-claude-code-session-id": "s1" });
      expect(first.status).toBe(200);
      await first.text();
      expect(seen).toHaveLength(2);
      expect(seen[1]).not.toBe(seen[0]);
      expect(openAIPool.isCoolingDown(seen[0]!)).toBe(true);

      // The session's next request sticks to the account that served it.
      const second = await postMessages(baseUrl, {}, { "x-claude-code-session-id": "s1" });
      expect(second.status).toBe(200);
      await second.text();
    });

    expect(seen).toHaveLength(3);
    expect(seen[2]).toBe(seen[1]);
  });

  it("returns a local Anthropic-envelope 429 with Retry-After when everything is blocked", async () => {
    const account = makeRuntimeAccount("openai-a");
    applyCodexRateLimits(account, parseCodexRateLimits({
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 600),
    }, Date.now()), Date.now());
    const forwardOpenAI = vi.fn();
    const { app } = mountWithPool([account], forwardOpenAI as never);

    await withServer(app, async baseUrl => {
      const response = await postMessages(baseUrl, {});
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      const body = await response.json() as { type: string; error: { type: string } };
      expect(body.type).toBe("error");
      expect(body.error.type).toBe("rate_limit_error");
    });

    expect(forwardOpenAI).not.toHaveBeenCalled();
  });
});
