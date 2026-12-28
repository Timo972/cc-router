import { createServer, request, type ClientRequest, type RequestOptions, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import {
  createAnthropicRefreshMiddleware,
  createAnthropicRoutingMiddleware,
  sendAnthropicNoEligibleResponse,
} from "../proxy/anthropic-routing.js";
import { SessionRouter } from "../proxy/session-router.js";
import { NoEligibleAccountError, TokenPool } from "../proxy/token-pool.js";
import { createLocalRoutingErrorLog } from "../proxy/stats.js";
import {
  needsRefresh,
  refreshAccountIfCurrent,
  refreshAfterUpstream401,
} from "../proxy/token-refresher.js";
import type { Account } from "../proxy/types.js";
import { DEFAULT_RATE_LIMITS } from "../proxy/types.js";

function makeAccount(id: string): Account {
  return {
    id,
    tokens: {
      accessToken: `access-${id}`,
      refreshToken: `refresh-${id}`,
      expiresAt: Date.now() + 60_000,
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

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function successfulRefreshResponse(): Response {
  return {
    ok: true,
    json: async () => ({
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
      expires_in: 28800,
      scope: "user:inference",
      token_type: "Bearer",
    }),
  } as Response;
}

function send(options: RequestOptions): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = request(options, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("production Anthropic routing middleware", () => {
  it("returns a local 429 with the earliest retry and acquires no lease or binding", async () => {
    let now = 1_000_000;
    const accounts = [makeAccount("a"), makeAccount("b")];
    const pool = new TokenPool(accounts, { now: () => now });
    pool.setModelCooldownForAccount(accounts[0], "fable", 10_001);
    pool.setModelCooldownForAccount(accounts[1], "fable", 2_001);
    const sessionRouter = new SessionRouter(pool, { now: () => now });
    const forwarded = vi.fn();
    const localFailure = vi.fn();
    const app = express();
    app.use((req, _res, next) => {
      req._ccRouteContext = { requestedModel: "claude-fable-5", modelFamily: "fable" };
      next();
    });
    app.use(createAnthropicRoutingMiddleware({
      sessionRouter,
      now: () => now,
      onNoEligibleAccount: localFailure,
    }));
    app.use((_req, res) => {
      forwarded();
      res.end("forwarded");
    });
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        headers: { "X-Claude-Code-Session-Id": "private-session" },
      });

      expect(response.status).toBe(429);
      expect(response.headers["retry-after"]).toBe("3");
      expect(Object.keys(response.headers)).not.toContain(
        "anthropic-ratelimit-unified-representative-claim",
      );
      expect(JSON.parse(response.body)).toEqual({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "All available accounts are paused for the requested model (limit reached or overloaded); the first one frees up in 3s",
        },
      });
      expect(localFailure).toHaveBeenCalledTimes(1);
      expect(forwarded).not.toHaveBeenCalled();
      expect(pool.getInFlight("a")).toBe(0);
      expect(pool.getInFlight("b")).toBe(0);
      expect(sessionRouter.getBindingCount()).toBe(0);

      now += 2_001;
      const retry = await send({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        headers: { "X-Claude-Code-Session-Id": "private-session" },
      });
      expect(retry.status).toBe(200);
      expect(forwarded).toHaveBeenCalledTimes(1);
      expect(sessionRouter.getBindingCount()).toBe(1);
      expect(sessionRouter.getActiveSessionCount("b")).toBe(1);
    } finally {
      await close(server);
    }
  });

  it("omits Retry-After when an exhausted header reset is beyond the trust horizon", async () => {
    const now = 1_000_000;
    const account = makeAccount("far-future-reset");
    account.rateLimits.fiveHourUtil = 1;
    account.rateLimits.fiveHourReset = now / 1_000 + 8 * 24 * 60 * 60 + 2;
    const pool = new TokenPool([account], { now: () => now });
    const sessionRouter = new SessionRouter(pool, { now: () => now });
    const forwarded = vi.fn();
    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter, now: () => now }));
    app.use((_req, res) => {
      forwarded();
      res.end("forwarded");
    });
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({ host: "127.0.0.1", port, path: "/v1/messages" });

      expect(response.status).toBe(429);
      expect(response.headers["retry-after"]).toBeUndefined();
      expect(JSON.parse(response.body).error).toEqual({
        type: "rate_limit_error",
        message: "All available accounts are paused for the requested model (limit reached or overloaded)",
      });
      expect(forwarded).not.toHaveBeenCalled();
      expect(sessionRouter.getBindingCount()).toBe(0);
    } finally {
      await close(server);
    }
  });

  it("returns a local 503 when all accounts are unavailable without a retry time", async () => {
    const accounts = [makeAccount("disabled"), makeAccount("unhealthy")];
    accounts[0].enabled = false;
    accounts[1].healthy = false;
    const pool = new TokenPool(accounts);
    const sessionRouter = new SessionRouter(pool);
    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use((_req, res) => res.end("forwarded"));
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({ host: "127.0.0.1", port, path: "/v1/messages" });
      expect(response.status).toBe(503);
      expect(response.headers["retry-after"]).toBeUndefined();
      expect(JSON.parse(response.body)).toEqual({
        type: "error",
        error: {
          type: "service_unavailable",
          message: "All configured accounts are unavailable for the requested model",
        },
      });
    } finally {
      await close(server);
    }
  });

  it("retains the configured empty-pool response", async () => {
    const sessionRouter = new SessionRouter(new TokenPool([]));
    const app = express();
    app.use(createAnthropicRoutingMiddleware({
      sessionRouter,
      onEmptyPool: (error, _request, response) => {
        response.status(503).json({
          type: "error",
          error: { type: "no_accounts", message: error.message },
        });
      },
    }));
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({ host: "127.0.0.1", port, path: "/v1/messages" });
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body).error.type).toBe("no_accounts");
    } finally {
      await close(server);
    }
  });

  it("builds bounded local-failure logs from model context without session identifiers", () => {
    expect(createLocalRoutingErrorLog("rate_limited", "fable", 123)).toEqual({
      ts: 123,
      accountId: "proxy",
      model: "fable",
      type: "error",
      details: "no-eligible:rate-limited",
      statusCode: 429,
    });
    expect(JSON.stringify(createLocalRoutingErrorLog("unavailable", undefined, 123)))
      .not.toContain("session");
  });

  it("passes the Messages model context into Anthropic session acquisition", async () => {
    const pool = new TokenPool([makeAccount("a")]);
    const sessionRouter = new SessionRouter(pool);
    const acquire = vi.spyOn(sessionRouter, "acquire");
    const context = {
      requestedModel: "claude-opus-4-1",
      modelFamily: "opus",
    };
    const app = express();
    app.use((req, _res, next) => {
      req._ccRouteContext = context;
      next();
    });
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use((req, res) => res.json({ modelFamily: req._ccRoute?.modelFamily }));
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        headers: { "X-Claude-Code-Session-Id": "session-a" },
      });

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ modelFamily: "opus" });
      expect(acquire).toHaveBeenCalledWith("session-a", context);
    } finally {
      await close(server);
    }
  });

  it("rejects duplicate native HTTP session fields as unscoped", async () => {
    const pool = new TokenPool([makeAccount("a")]);
    const sessionRouter = new SessionRouter(pool);
    let observedHeaderFields = 0;
    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use((req, res) => {
      observedHeaderFields = req.rawHeaders.filter(
        value => value.toLowerCase() === "x-claude-code-session-id",
      ).length;
      res.json({ reason: req._ccRoute?.reason });
    });
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        headers: {
          "X-Claude-Code-Session-Id": ["session-a", "session-b"],
        },
      });

      expect(response.status).toBe(200);
      expect(observedHeaderFields).toBe(2);
      expect(JSON.parse(response.body)).toEqual({ reason: "unscoped" });
      expect(sessionRouter.getBindingCount()).toBe(0);
    } finally {
      await close(server);
    }
  });

  it("does not continue after the client disconnects during deferred refresh", async () => {
    const pool = new TokenPool([makeAccount("a")]);
    const sessionRouter = new SessionRouter(pool);
    const refreshStarted = deferred<void>();
    const refreshResult = deferred<boolean>();
    const forwarded = vi.fn();
    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use(createAnthropicRefreshMiddleware({
      needsRefresh: () => true,
      refresh: async () => {
        refreshStarted.resolve();
        return refreshResult.promise;
      },
      onRefreshFailure: vi.fn(),
    }));
    app.use((_req, res) => {
      forwarded();
      res.end("forwarded");
    });
    const server = createServer(app);
    const port = await listen(server);
    let client: ClientRequest | undefined;

    try {
      const clientClosed = new Promise<void>(resolve => {
        client = request({
          host: "127.0.0.1",
          port,
          path: "/v1/messages",
          headers: { "X-Claude-Code-Session-Id": "session-a" },
        });
        client.on("error", () => resolve());
        client.end();
      });

      await refreshStarted.promise;
      expect(pool.getInFlight("a")).toBe(1);
      client!.destroy();
      await clientClosed;
      await vi.waitFor(() => expect(pool.getInFlight("a")).toBe(0));

      refreshResult.resolve(true);
      await new Promise(resolve => setImmediate(resolve));

      expect(forwarded).not.toHaveBeenCalled();
      expect(pool.getInFlight("a")).toBe(0);
    } finally {
      refreshResult.resolve(true);
      client?.destroy();
      await close(server);
    }
  });

  it("forwards at once while a background refresh runs for a token that still works", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() + 2 * 60 * 60 * 1000;
    const pool = new TokenPool([account]);
    const sessionRouter = new SessionRouter(pool);
    const refreshResponse = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => refreshResponse.promise));
    const persist = vi.fn();
    // A refresh the loop or an operator started: nothing says the current
    // token stopped working, so requests must not queue behind it.
    const backgroundRefresh = refreshAccountIfCurrent(account, pool, { persist });
    let tokenAtForward = "";

    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use(createAnthropicRefreshMiddleware({
      needsRefresh,
      refresh: selected => refreshAccountIfCurrent(selected, pool, { persist }),
      onRefreshFailure: vi.fn(),
    }));
    app.use((_req, res) => {
      tokenAtForward = account.tokens.accessToken;
      res.end("forwarded");
    });
    const server = createServer(app);
    const port = await listen(server);

    try {
      const response = await send({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        headers: { "X-Claude-Code-Session-Id": "session-a" },
      });

      expect(response.status).toBe(200);
      expect(tokenAtForward).toBe("access-a");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      refreshResponse.resolve(successfulRefreshResponse());
      await backgroundRefresh;
      vi.unstubAllGlobals();
      await close(server);
    }
  });
});

describe("Anthropic refresh middleware", () => {
  interface Outcome {
    status: number;
    body: string;
    forwardedWith: string | undefined;
    inFlightAfter: number;
  }

  /** Route one request through the refresh middleware for a single account. */
  async function throughRefresh(
    account: Account,
    options: Parameters<typeof createAnthropicRefreshMiddleware>[0],
  ): Promise<Outcome> {
    const pool = new TokenPool([account]);
    const sessionRouter = new SessionRouter(pool);
    let forwardedWith: string | undefined;
    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use(createAnthropicRefreshMiddleware(options));
    app.use((_req, res) => {
      forwardedWith = account.tokens.accessToken;
      res.end("forwarded");
    });
    const server = createServer(app);
    const port = await listen(server);
    try {
      const response = await send({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        headers: { "X-Claude-Code-Session-Id": "session-a" },
      });
      await vi.waitFor(() => expect(pool.getInFlight(account.id)).toBe(0));
      return { status: response.status, body: response.body, forwardedWith, inFlightAfter: pool.getInFlight(account.id) };
    } finally {
      await close(server);
    }
  }

  it("does not hold a request for the refresh of a token with hours left", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() + 2 * 60 * 60 * 1000;
    const refresh = vi.fn(() => new Promise<boolean>(() => {}));
    const onRefreshFailure = vi.fn();

    const outcome = await throughRefresh(account, { needsRefresh: () => true, refresh, onRefreshFailure });

    expect(outcome.status).toBe(200);
    expect(outcome.forwardedWith).toBe("access-a");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshFailure).not.toHaveBeenCalled();
  });

  it("waits for the refresh of a token that is about to expire and forwards the new one", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() + 20_000;
    const refresh = vi.fn(async (selected: Account) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      selected.tokens.accessToken = "rotated-access";
      selected.tokens.expiresAt = Date.now() + 8 * 60 * 60 * 1000;
      return true;
    });

    const outcome = await throughRefresh(account, { needsRefresh: () => true, refresh, onRefreshFailure: vi.fn() });

    expect(outcome.status).toBe(200);
    expect(outcome.forwardedWith).toBe("rotated-access");
  });

  it("continues with the current token when its refresh fails before it expires", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() + 20_000;
    const onRefreshFailure = vi.fn();

    const outcome = await throughRefresh(account, {
      needsRefresh: () => true,
      refresh: async () => false,
      onRefreshFailure,
    });

    expect(outcome.status).toBe(200);
    expect(outcome.forwardedWith).toBe("access-a");
    expect(onRefreshFailure).not.toHaveBeenCalled();
  });

  it("continues with the current token when its refresh throws before it expires", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() + 20_000;

    const outcome = await throughRefresh(account, {
      needsRefresh: () => true,
      refresh: async () => { throw new Error("EBUSY"); },
      onRefreshFailure: vi.fn(),
    });

    expect(outcome.status).toBe(200);
    expect(outcome.forwardedWith).toBe("access-a");
  });

  it("answers 401 when an expired token cannot be refreshed", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() - 1_000;
    const onRefreshFailure = vi.fn();

    const outcome = await throughRefresh(account, {
      needsRefresh: () => true,
      refresh: async () => false,
      onRefreshFailure,
    });

    expect(outcome.status).toBe(401);
    expect(JSON.parse(outcome.body)).toMatchObject({ error: { type: "authentication_error" } });
    expect(outcome.forwardedWith).toBeUndefined();
    expect(outcome.inFlightAfter).toBe(0);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a stalled refresh of an expired token at the deadline", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() - 1_000;
    const onRefreshFailure = vi.fn();
    const started = Date.now();

    const outcome = await throughRefresh(account, {
      needsRefresh: () => true,
      refresh: () => new Promise<boolean>(() => {}),
      onRefreshFailure,
      refreshTimeoutMs: 50,
    });

    expect(outcome.status).toBe(401);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(outcome.inFlightAfter).toBe(0);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
  }, 10_000);
});

describe("Anthropic refresh middleware after an upstream 401", () => {
  it("holds the client's retry until the refresh forced by the 401 lands", async () => {
    const account = makeAccount("a");
    account.tokens.expiresAt = Date.now() + 2 * 60 * 60 * 1000;
    const pool = new TokenPool([account]);
    const sessionRouter = new SessionRouter(pool);
    const refreshResponse = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => refreshResponse.promise));
    let persisted = false;
    const persist = vi.fn(() => { persisted = true; });
    // Anthropic just answered 401 for the current token.
    const forcedRefresh = refreshAfterUpstream401(account, pool, { persist });
    let joinedRefresh: Promise<boolean> | undefined;
    let tokenAtForward = "";
    let persistedAtForward = false;
    const forwarded = vi.fn();

    const app = express();
    app.use(createAnthropicRoutingMiddleware({ sessionRouter }));
    app.use(createAnthropicRefreshMiddleware({
      needsRefresh,
      refresh: selected => {
        joinedRefresh = refreshAccountIfCurrent(selected, pool, { persist });
        return joinedRefresh;
      },
      onRefreshFailure: vi.fn(),
    }));
    app.use((_req, res) => {
      forwarded();
      tokenAtForward = account.tokens.accessToken;
      persistedAtForward = persisted;
      res.end("forwarded");
    });
    const server = createServer(app);
    const port = await listen(server);
    const retry = send({
      host: "127.0.0.1",
      port,
      path: "/v1/messages",
      headers: { "X-Claude-Code-Session-Id": "session-a" },
    });

    try {
      await vi.waitFor(() => expect(joinedRefresh).toBeDefined());
      await new Promise(resolve => setImmediate(resolve));
      expect(forwarded).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);

      refreshResponse.resolve(successfulRefreshResponse());
      expect(await forcedRefresh).toBe(true);
      expect((await retry).status).toBe(200);

      expect(joinedRefresh).toBe(forcedRefresh);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(tokenAtForward).toBe("rotated-access");
      expect(persistedAtForward).toBe(true);
    } finally {
      refreshResponse.resolve(successfulRefreshResponse());
      await Promise.allSettled([forcedRefresh, retry]);
      vi.unstubAllGlobals();
      await close(server);
    }
  });
});

describe("sendAnthropicNoEligibleResponse", () => {
  function capture(error: NoEligibleAccountError, now: number) {
    const headers: Record<string, string> = {};
    let status = 0;
    let body: unknown;
    const response = {
      setHeader: (name: string, value: string) => { headers[name] = value; },
      status: (code: number) => {
        status = code;
        return { json: (payload: unknown) => { body = payload; } };
      },
    };
    sendAnthropicNoEligibleResponse(error, response as never, now);
    return { headers, status, body: body as { error: { type: string; message: string } } };
  }

  it("says when the first limited account frees up, in minutes or hours", () => {
    const now = 1_000_000;
    const minutes = capture(new NoEligibleAccountError("rate_limited", 2, now + 12 * 60_000 - 500), now);
    expect(minutes.status).toBe(429);
    expect(minutes.headers["Retry-After"]).toBe("720");
    expect(minutes.body.error.message).toBe(
      "All available accounts are paused for the requested model (limit reached or overloaded); the first one frees up in 12m",
    );

    const hours = capture(new NoEligibleAccountError("rate_limited", 2, now + (2 * 60 + 13) * 60_000), now);
    expect(hours.body.error.message).toBe(
      "All available accounts are paused for the requested model (limit reached or overloaded); the first one frees up in 2h 13m",
    );

    const due = capture(new NoEligibleAccountError("rate_limited", 1, now - 1), now);
    expect(due.headers["Retry-After"]).toBe("0");
    expect(due.body.error.message).toBe(
      "All available accounts are paused for the requested model (limit reached or overloaded); the first one frees up in a moment",
    );
  });

  it("keeps the generic message for accounts that are unavailable for other reasons", () => {
    const unavailable = capture(new NoEligibleAccountError("unavailable", 2), 0);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error).toEqual({
      type: "service_unavailable",
      message: "All configured accounts are unavailable for the requested model",
    });
  });
});
