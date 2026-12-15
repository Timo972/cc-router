import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { Request } from "express";
import { describe, expect, it, vi } from "vitest";
import { mountAnthropicMessagesRoute, unbracketedHostname, withOAuthBeta } from "../proxy/anthropic-messages-route.js";
import type { AnthropicMessagesRouteOptions } from "../proxy/anthropic-messages-route.js";
import { mountMessagesCrossProviderRoute } from "../proxy/messages-cross-route.js";
import { OpenAITokenPool } from "../providers/openai/token-pool.js";
import { createOpenAIAccount, type OpenAIAccount } from "../providers/openai/account-state.js";
import { SessionRouter } from "../proxy/session-router.js";
import { TokenPool } from "../proxy/token-pool.js";
import { refreshAfterUpstream401 } from "../proxy/token-refresher.js";
import type { Account } from "../proxy/types.js";
import { DEFAULT_RATE_LIMITS } from "../proxy/types.js";
import type { LogEntry } from "../proxy/stats.js";

function makeAccount(id: string, expiresInMs = 60_000): Account {
  return {
    id,
    tokens: {
      accessToken: `access-${id}`,
      refreshToken: `refresh-${id}`,
      expiresAt: Date.now() + expiresInMs,
      scopes: ["user:inference"],
    },
    healthy: true,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    lastUsed: 0,
    lastRefresh: 0,
    consecutiveErrors: 0,
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    enabled: true,
    sessionLimitPercent: 100,
    weeklyLimitPercent: 100,
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

interface UpstreamCall {
  authorization: string;
  beta: string;
  apiKey: string | undefined;
  host: string | undefined;
  url: string;
  body: string;
}

/** Record every upstream request, answering via the provided script per call index. */
function scriptedUpstream(
  respond: (call: number, req: IncomingMessage, res: import("node:http").ServerResponse) => void,
): { server: Server; calls: UpstreamCall[] } {
  const calls: UpstreamCall[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      calls.push({
        authorization: String(req.headers.authorization ?? ""),
        beta: String(req.headers["anthropic-beta"] ?? ""),
        apiKey: req.headers["x-api-key"] as string | undefined,
        host: req.headers.host,
        url: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      });
      respond(calls.length, req, res);
    });
  });
  return { server, calls };
}

function mountRoute(
  accounts: Account[],
  upstreamPort: number,
  extra: Partial<AnthropicMessagesRouteOptions> = {},
) {
  const pool = new TokenPool(accounts);
  const sessionRouter = new SessionRouter(pool);
  const activity: LogEntry[] = [];
  const app = express();
  // Stand-in for the cross-provider dispatch that owns body parsing in
  // production: it buffers the raw body and hands Anthropic-bound requests on.
  app.post(
    "/v1/messages",
    express.json({
      limit: "10mb",
      verify: (req, _res, buf) => {
        (req as Request)._ccRawBody = Buffer.from(buf);
      },
    }),
    (req, _res, next) => {
      req._ccRouteContext = { requestedModel: "claude-sonnet-5", modelFamily: "sonnet" };
      next();
    },
  );
  mountAnthropicMessagesRoute(app, {
    target: `http://127.0.0.1:${upstreamPort}`,
    timeoutMs: 2_000,
    pool,
    sessionRouter,
    needsRefresh: () => false,
    refresh: async () => true,
    onRefreshFailure: vi.fn(),
    recordActivity: entry => activity.push(entry),
    sameAccountRetryDelayMs: 5,
    ...extra,
  });
  return { app, pool, sessionRouter, activity };
}

async function withApp(
  app: ReturnType<typeof express>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(app);
  const port = await listen(server);
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await close(server);
  }
}

function postMessages(
  baseUrl: string,
  headers: Record<string, string> = {},
  path = "/v1/messages",
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
  });
}

describe("mountAnthropicMessagesRoute", () => {
  it("fails a 429 over to a different account within one request and rebinds the session", async () => {
    const sseBody = "event: message_start\ndata: {\"type\":\"message_start\"}\n\n" +
      "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    const { server, calls } = scriptedUpstream((call, _req, res) => {
      if (call === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
        res.end("{\"type\":\"error\"}");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseBody);
    });
    const upstreamPort = await listen(server);
    const accounts = [makeAccount("a"), makeAccount("b")];
    const { app, pool, activity } = mountRoute(accounts, upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(sseBody);

        expect(calls).toHaveLength(2);
        expect(calls[1]!.authorization).not.toBe(calls[0]!.authorization);
        const failedId = calls[0]!.authorization.endsWith("-a") ? "a" : "b";
        expect(pool.isEligible(failedId, { modelFamily: "sonnet" })).toBe(false);

        // The session sticks to the account that actually served it.
        const followUp = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(followUp.status).toBe(200);
        await followUp.text();
        expect(calls).toHaveLength(3);
        expect(calls[2]!.authorization).toBe(calls[1]!.authorization);
      });
    } finally {
      await close(server);
    }

    expect(activity).toHaveLength(3);
    expect(activity[0]).toEqual(expect.objectContaining({
      type: "error",
      statusCode: 429,
      details: expect.stringContaining(":will-retry"),
    }));
    expect(activity[1]).toEqual(expect.objectContaining({ type: "route", statusCode: 200 }));
  });

  it("retries a 500 on the same account after the delay and succeeds", async () => {
    const { server, calls } = scriptedUpstream((call, _req, res) => {
      if (call === 1) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{\"type\":\"error\"}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"id\":\"msg_1\"}");
    });
    const upstreamPort = await listen(server);
    const { app, activity } = mountRoute([makeAccount("solo")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("{\"id\":\"msg_1\"}");
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(2);
    expect(calls[1]!.authorization).toBe(calls[0]!.authorization);
    expect(activity[0]).toEqual(expect.objectContaining({
      type: "error",
      statusCode: 500,
      details: expect.stringContaining(":will-retry"),
    }));
    expect(activity[1]).toEqual(expect.objectContaining({ type: "route", statusCode: 200 }));
  });

  it("passes a 429 through byte-for-byte when no other account is eligible", async () => {
    const failureBody = Buffer.from("{\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}\n");
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "60",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "x-upstream-marker": "preserved-verbatim",
      });
      res.write(failureBody.subarray(0, 11));
      res.end(failureBody.subarray(11));
    });
    const upstreamPort = await listen(server);
    const { app, activity } = mountRoute([makeAccount("solo")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
        expect(response.headers.get("x-upstream-marker")).toBe("preserved-verbatim");
        expect(response.headers.get("anthropic-ratelimit-unified-representative-claim")).toBe("five_hour");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(failureBody);
      });
    } finally {
      await close(server);
    }

    // The 429 cooldown leaves nothing to fail over to, so exactly one
    // upstream request happens and its response is relayed unchanged.
    expect(calls).toHaveLength(1);
    expect(activity).toHaveLength(1);
    expect(activity[0]!.details).not.toContain(":will-retry");
    expect(activity[0]).toEqual(expect.objectContaining({ type: "error", statusCode: 429 }));
  });

  it("stops after the attempt budget and relays the final 500 unchanged", async () => {
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(500, { "content-type": "application/json", "x-attempt-marker": "final" });
      res.end("{\"type\":\"error\",\"error\":{\"type\":\"api_error\"}}");
    });
    const upstreamPort = await listen(server);
    const { app, activity } = mountRoute([makeAccount("solo")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl);
        expect(response.status).toBe(500);
        expect(response.headers.get("x-attempt-marker")).toBe("final");
        expect(await response.json()).toEqual({ type: "error", error: { type: "api_error" } });
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(3);
    expect(activity).toHaveLength(3);
    expect(activity[0]!.details).toContain(":will-retry");
    expect(activity[1]!.details).toContain(":will-retry");
    expect(activity[2]!.details).not.toContain(":will-retry");
  });

  it("fails a 529 over to another account once and serves the request there", async () => {
    const { server, calls } = scriptedUpstream((call, _req, res) => {
      if (call === 1) {
        res.writeHead(529, { "content-type": "application/json" });
        res.end("{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"id\":\"msg_1\"}");
    });
    const upstreamPort = await listen(server);
    const { app } = mountRoute([makeAccount("a"), makeAccount("b")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("{\"id\":\"msg_1\"}");
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(2);
    expect(calls[1]!.authorization).not.toBe(calls[0]!.authorization);
  });

  it("fails a 529 over at most once and keeps the overload hold on the requested model", async () => {
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(529, { "content-type": "application/json", "x-attempt-marker": "overloaded" });
      res.end("{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}");
    });
    const upstreamPort = await listen(server);
    const accounts = [makeAccount("a"), makeAccount("b"), makeAccount("c")];
    const { app, pool, activity } = mountRoute(accounts, upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(529);
        expect(response.headers.get("x-attempt-marker")).toBe("overloaded");
        expect(await response.json()).toEqual({ type: "error", error: { type: "overloaded_error" } });
      });
    } finally {
      await close(server);
    }

    // One failover, not the whole attempt budget: a third account is not
    // spent on an overload that is most likely model-wide.
    expect(calls).toHaveLength(2);
    expect(activity).toHaveLength(2);
    expect(activity[0]!.details).toContain(":will-retry");
    expect(activity[1]!.details).not.toContain(":will-retry");
    const tried = new Set(calls.map(call => call.authorization.slice("Bearer access-".length)));
    expect(tried.size).toBe(2);
    for (const account of accounts) {
      // The overload hold covers only the requested family.
      expect(pool.isEligible(account.id, { modelFamily: "haiku" })).toBe(true);
      expect(pool.isEligible(account.id, { modelFamily: "sonnet" })).toBe(!tried.has(account.id));
    }
  });

  it("forwards auth, oauth beta, host, and query string; keeps SSE byte-transparent", async () => {
    const chunks = [
      Buffer.from("event: message_start\nda"),
      Buffer.from("ta: {\"type\":\"message_start\"}\n\n"),
      Buffer.from("event: content_block_delta\ndata: {\"delta\":{\"text\":\"hello\"}}\n\n"),
      Buffer.from("event: message_"),
      Buffer.from("stop\ndata: {\"type\":\"message_stop\"}\n\n"),
    ];
    const upstreamBody = Buffer.concat(chunks);
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let index = 0;
      const writeNext = () => {
        if (index === chunks.length) {
          res.end();
          return;
        }
        res.write(chunks[index++]);
        setImmediate(writeNext);
      };
      writeNext();
    });
    const upstreamPort = await listen(server);
    const { app } = mountRoute([makeAccount("solo")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await fetch(`${baseUrl}/v1/messages?beta=true`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-beta": "context-1m-2025-08-07",
            "x-api-key": "should-be-stripped",
          },
          body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(upstreamBody);
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("/v1/messages?beta=true");
    expect(call.authorization).toBe("Bearer access-solo");
    expect(call.beta.split(",")).toEqual(expect.arrayContaining(["context-1m-2025-08-07", "oauth-2025-04-20"]));
    expect(call.apiKey).toBeUndefined();
    expect(call.host).toContain("127.0.0.1");
    expect(call.body).toBe(JSON.stringify({ model: "claude-sonnet-5", messages: [] }));
  });

  it("relays the original failure when the failover account's expired token cannot be refreshed", async () => {
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end("{\"type\":\"error\"}");
    });
    const upstreamPort = await listen(server);
    const onRefreshFailure = vi.fn();
    const refresh = vi.fn(async () => refresh.mock.calls.length === 1);
    const { app } = mountRoute([makeAccount("a", -1_000), makeAccount("b", -1_000)], upstreamPort, {
      needsRefresh: () => true,
      refresh,
      onRefreshFailure,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
      });
    } finally {
      await close(server);
    }

    // First refresh serves the initial account; the failover account's refresh
    // fails, so the held 429 is relayed and no second upstream request happens.
    expect(calls).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
  });

  it("relays the held failure when the failover account's refresh stalls on an expired token", async () => {
    // The failover account's OAuth refresh never settles. Without the
    // bounded wait, the ready-to-relay 429 would be withheld for as long as
    // the refresh fetch takes. The client must instead get the 429 shortly
    // after the deadline.
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end("{\"type\":\"error\"}");
    });
    const upstreamPort = await listen(server);
    const onRefreshFailure = vi.fn();
    const refresh = vi.fn((): Promise<boolean> =>
      refresh.mock.calls.length === 1 ? Promise.resolve(true) : new Promise(() => {}));
    const { app } = mountRoute([makeAccount("a", -1_000), makeAccount("b", -1_000)], upstreamPort, {
      needsRefresh: () => true,
      refresh,
      onRefreshFailure,
      retryRefreshTimeoutMs: 50,
    });

    try {
      await withApp(app, async baseUrl => {
        const start = Date.now();
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
        expect(Date.now() - start).toBeLessThan(5_000);
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    // A refresh that never settles is not a failed refresh — it may still
    // succeed in the background, so no failure bookkeeping runs.
    expect(onRefreshFailure).not.toHaveBeenCalled();
  }, 10_000);

  it("books a refresh failure that settles only after the deadline, exactly once", async () => {
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end("{\"type\":\"error\"}");
    });
    const upstreamPort = await listen(server);
    const onRefreshFailure = vi.fn();
    let settleLate!: (ok: boolean) => void;
    const refresh = vi.fn((): Promise<boolean> =>
      refresh.mock.calls.length === 1
        ? Promise.resolve(true)
        : new Promise(resolve => { settleLate = resolve; }));
    const { app } = mountRoute([makeAccount("a", -1_000), makeAccount("b", -1_000)], upstreamPort, {
      needsRefresh: () => true,
      refresh,
      onRefreshFailure,
      retryRefreshTimeoutMs: 50,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        // The held 429 was relayed at the deadline, before the refresh settled.
        expect(response.status).toBe(429);
        expect(onRefreshFailure).not.toHaveBeenCalled();

        // The refresh now fails, long after the response went out — the same
        // operational failure an in-deadline settle books must still be
        // booked, once.
        settleLate(false);
        await vi.waitFor(() => expect(onRefreshFailure).toHaveBeenCalledTimes(1));
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(1);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
  }, 10_000);

  /** 429 for account a, 200 for anyone else. */
  function upstreamLimitingA() {
    return scriptedUpstream((_call, req, res) => {
      if (String(req.headers.authorization) === "Bearer access-a") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
        res.end("{\"type\":\"error\"}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"id\":\"msg_1\"}");
    });
  }

  it.each([
    ["fails", (): Promise<boolean> => Promise.resolve(false)],
    ["stalls", (): Promise<boolean> => new Promise(() => {})],
  ])("fails over at once to a still-valid token whose refresh %s", async (_label, failoverRefresh) => {
    // B is inside the refresh window with 8 minutes left while the OAuth
    // endpoint is down. Its token works, so the held 429 must neither wait
    // for the refresh nor be relayed while B could serve.
    const { server, calls } = upstreamLimitingA();
    const upstreamPort = await listen(server);
    const onRefreshFailure = vi.fn();
    const refresh = vi.fn(failoverRefresh);
    const { app } = mountRoute([makeAccount("a", 8 * 60_000), makeAccount("b", 8 * 60_000)], upstreamPort, {
      needsRefresh: () => true,
      refresh,
      onRefreshFailure,
      retryRefreshTimeoutMs: 5_000,
    });

    try {
      await withApp(app, async baseUrl => {
        const start = Date.now();
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("{\"id\":\"msg_1\"}");
        expect(Date.now() - start).toBeLessThan(2_500);
      });
    } finally {
      await close(server);
    }

    expect(calls.map(call => call.authorization)).toEqual(["Bearer access-a", "Bearer access-b"]);
    // The refresh still started in the background, once per account.
    expect(refresh).toHaveBeenCalledTimes(2);
    // B served the request, so no refresh failure is booked against it.
    await new Promise(resolve => setImmediate(resolve));
    expect(onRefreshFailure).not.toHaveBeenCalled();
  }, 10_000);

  it("fails over with a token in its last minute when the refresh it waited for fails", async () => {
    const { server, calls } = upstreamLimitingA();
    const upstreamPort = await listen(server);
    const onRefreshFailure = vi.fn();
    const refresh = vi.fn(async (account: Account) => account.id === "a");
    const { app } = mountRoute([makeAccount("a", 8 * 60_000), makeAccount("b", 30_000)], upstreamPort, {
      needsRefresh: () => true,
      refresh,
      onRefreshFailure,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(200);
        await response.text();
      });
    } finally {
      await close(server);
    }

    expect(calls.map(call => call.authorization)).toEqual(["Bearer access-a", "Bearer access-b"]);
    await new Promise(resolve => setImmediate(resolve));
    expect(onRefreshFailure).not.toHaveBeenCalled();
  });

  it("relays the held failure when the failover account's rejected token cannot be refreshed", async () => {
    const { server, calls } = upstreamLimitingA();
    const upstreamPort = await listen(server);
    const accountA = makeAccount("a", 8 * 60 * 60_000);
    const accountB = makeAccount("b", 8 * 60 * 60_000);
    // Anthropic answered 401 for B's token; the refresh that 401 started is
    // the one the failover now waits for.
    await refreshAfterUpstream401(accountB, { findById: () => accountB, getAll: () => [accountB] }, {
      refresh: async () => false,
      persist: () => {},
    });
    const onRefreshFailure = vi.fn();
    const refresh = vi.fn(async (account: Account) => account.id === "a");
    const { app } = mountRoute([accountA, accountB], upstreamPort, {
      needsRefresh: account => account.id === "b",
      refresh,
      onRefreshFailure,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
      });
    } finally {
      await close(server);
    }

    expect(calls.map(call => call.authorization)).toEqual(["Bearer access-a"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
    expect(onRefreshFailure).toHaveBeenCalledWith(accountB);
  });

  it("does not forward a retry for a client that disconnected during the delay", async () => {
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end("{\"type\":\"error\"}");
    });
    const upstreamPort = await listen(server);
    const { app } = mountRoute([makeAccount("solo")], upstreamPort, {
      sameAccountRetryDelayMs: 200,
    });

    try {
      await withApp(app, async baseUrl => {
        const controller = new AbortController();
        const pending = fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
          signal: controller.signal,
        }).then(() => undefined, () => undefined);
        // Give the first upstream attempt time to fail, then hang up while the
        // route is waiting out the same-account delay.
        await vi.waitFor(() => expect(calls.length).toBe(1));
        controller.abort();
        await pending;
        // Wait well past the retry delay: the disconnect must have cancelled
        // the retry, so no second upstream request may appear.
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(calls).toHaveLength(1);
      });
    } finally {
      await close(server);
    }
  });

  it("handles Anthropic-bound requests handed on by the production cross-provider dispatch", async () => {
    // Mirrors server.ts's mount order: cross-provider dispatch (owns body
    // parsing) → retrying Anthropic route → generic /v1 fallthrough. An
    // Anthropic-bound 429 must be absorbed by the retry route, never reach
    // the generic proxy, and still fail over.
    const sseBody = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    const { server, calls } = scriptedUpstream((call, _req, res) => {
      if (call === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
        res.end("{\"type\":\"error\"}");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseBody);
    });
    const upstreamPort = await listen(server);

    const accounts = [makeAccount("a"), makeAccount("b")];
    const pool = new TokenPool(accounts);
    const sessionRouter = new SessionRouter(pool);
    const openAIAccount: OpenAIAccount = createOpenAIAccount({
      id: "openai-a",
      provider: "openai_subscription",
      accessToken: "header.e30.sig",
      refreshToken: "rt",
      expiresAt: Date.now() + 3_600_000,
      enabled: true,
    });
    const openAIPool = new OpenAITokenPool([openAIAccount]);
    const app = express();
    mountMessagesCrossProviderRoute(app, {
      openAIRouter: new SessionRouter<OpenAIAccount>(openAIPool),
      openAIPool,
    });
    mountAnthropicMessagesRoute(app, {
      target: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 2_000,
      pool,
      sessionRouter,
      needsRefresh: () => false,
      refresh: async () => true,
      onRefreshFailure: vi.fn(),
      recordActivity: () => {},
      sameAccountRetryDelayMs: 5,
    });
    let fellThrough = false;
    app.use("/v1", (_req, res) => {
      fellThrough = true;
      res.status(599).end();
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(sseBody);
      });
    } finally {
      await close(server);
    }

    expect(fellThrough).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.authorization).not.toBe(calls[0]!.authorization);
  });

  it("answers 502 instead of hanging when the held failure body dies during a failed failover refresh", async () => {
    // The 429 arrives with headers but its body never completes; while the
    // failover account's token refresh is pending, the upstream socket dies.
    // The refresh then fails, so the route falls back to the held response —
    // which is now a destroyed stream that can never be piped. The client
    // must get a terminal 502, not an open response that never ends.
    const upstreamSockets: import("node:http").ServerResponse[] = [];
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(429, { "content-type": "application/json", "content-length": "64" });
      res.write("{\"type\":\"error\"");
      upstreamSockets.push(res); // held open — destroyed by the refresh mock below
    });
    const upstreamPort = await listen(server);
    const refresh = vi.fn(async () => {
      if (refresh.mock.calls.length === 1) return true; // initial account
      upstreamSockets[0]!.destroy();
      await new Promise(resolve => setTimeout(resolve, 100));
      return false; // failover account's refresh fails → fall back to held 429
    });
    const { app, activity } = mountRoute([makeAccount("a", -1_000), makeAccount("b", -1_000)], upstreamPort, {
      needsRefresh: () => true,
      refresh,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(502);
        const body = await response.json() as { type: string; error: { type: string } };
        expect(body.error.type).toBe("proxy_error");
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    const final = activity.at(-1)!;
    expect(final.statusCode).toBe(502);
    expect(final.details).toContain("held-response-lost");
  }, 10_000);

  it("relays every failure unchanged when maxAttempts is 1 (autoFailover: false)", async () => {
    // The config opt-out is wired through as a single-attempt budget: an idle
    // second account exists, but the 429 must pass through untouched with no
    // second upstream request — the pre-failover contract.
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end("{\"type\":\"error\"}");
    });
    const upstreamPort = await listen(server);
    const { app, activity } = mountRoute([makeAccount("a"), makeAccount("b")], upstreamPort, {
      maxAttempts: 1,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl, { "x-claude-code-session-id": "session-1" });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
        expect(await response.text()).toBe("{\"type\":\"error\"}");
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(1);
    expect(activity).toHaveLength(1);
    expect(activity[0]!.details).not.toContain(":will-retry");
  });

  it("retries an unscoped plain 5xx wherever a fresh request would route", async () => {
    // A session-less request has no affinity to preserve, and the failed
    // attempt's still-held lease counts as load — so the retry lands on the
    // idle account, exactly where the client's own retry would have gone
    // before the router absorbed it. (Same-account-after-pause is the
    // sticky/single-account behavior, covered above.)
    const { server, calls } = scriptedUpstream((call, _req, res) => {
      if (call === 1) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{\"type\":\"error\"}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"id\":\"msg_1\"}");
    });
    const upstreamPort = await listen(server);
    const { app, activity } = mountRoute([makeAccount("a"), makeAccount("b")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl);
        expect(response.status).toBe(200);
        await response.text();
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(2);
    expect(calls[1]!.authorization).not.toBe(calls[0]!.authorization);
    expect(activity[0]!.details).toContain(":will-retry");
  });

  it("reaches an IPv6 literal target (URL.hostname keeps brackets node:http rejects)", async ctx => {
    const sseBody = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseBody);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "::1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch {
      ctx.skip(); // environment without an IPv6 loopback
      return;
    }
    const upstreamPort = (server.address() as AddressInfo).port;
    const { app } = mountRoute([makeAccount("solo")], upstreamPort, {
      target: `http://[::1]:${upstreamPort}`,
    });

    try {
      await withApp(app, async baseUrl => {
        const response = await postMessages(baseUrl);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(sseBody);
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]!.host).toBe(`[::1]:${upstreamPort}`);
  });

  it("strips brackets only from IPv6 literal hostnames", () => {
    expect(unbracketedHostname(new URL("http://[::1]:4000"))).toBe("::1");
    expect(unbracketedHostname(new URL("https://[2001:db8::1]/base"))).toBe("2001:db8::1");
    expect(unbracketedHostname(new URL("https://api.anthropic.com"))).toBe("api.anthropic.com");
    expect(unbracketedHostname(new URL("http://127.0.0.1:4000"))).toBe("127.0.0.1");
  });

  it("appends the oauth beta without disturbing existing betas", () => {
    expect(withOAuthBeta(undefined)).toBe("oauth-2025-04-20");
    expect(withOAuthBeta("")).toBe("oauth-2025-04-20");
    expect(withOAuthBeta("context-1m-2025-08-07, computer-use-2025-01-24"))
      .toBe("context-1m-2025-08-07,computer-use-2025-01-24,oauth-2025-04-20");
    expect(withOAuthBeta("oauth-2025-04-20")).toBe("oauth-2025-04-20");
  });

  it("falls through to the next route when no raw body was buffered", async () => {
    const { server, calls } = scriptedUpstream((_call, _req, res) => {
      res.writeHead(200).end("unexpected");
    });
    const upstreamPort = await listen(server);
    const { app } = mountRoute([makeAccount("solo")], upstreamPort);

    try {
      await withApp(app, async baseUrl => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "not json",
        });
        // No fallback route exists in this test app, so Express 404s — the
        // point is that the retry route neither crashed nor forwarded.
        expect(response.status).toBe(404);
      });
    } finally {
      await close(server);
    }

    expect(calls).toHaveLength(0);
  });
});
