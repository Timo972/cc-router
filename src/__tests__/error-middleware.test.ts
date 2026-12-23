import { createServer } from "http";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { createJsonErrorMiddleware } from "../proxy/error-middleware.js";

function appWithRoutes(log = vi.fn()) {
  const app = express();
  const json = express.json({ limit: "1kb" });
  app.post("/v1/messages", json, (_req, res) => { res.json({ ok: true }); });
  app.post("/v1/responses", json, (_req, res) => { res.json({ ok: true }); });
  app.post("/cc-router/accounts", json, (_req, res) => { res.json({ ok: true }); });
  app.post("/v1/messages/count_tokens", (_req, _res, next) => {
    next(new Error("boom at /home/me/cc-router/src/proxy/secret.ts:12"));
  });
  app.post("/v1/chat/completions", (_req, _res, next) => { next(new Error("boom")); });
  app.post("/v1/stream", (_req, res, next) => {
    res.setHeader("content-type", "text/event-stream");
    next(new Error("failed before the first byte"));
  });
  app.post("/v1/partial", (_req, res, next) => {
    res.status(200).setHeader("content-type", "text/event-stream");
    res.write("event: message_start\ndata: {}\n\n", () => next(new Error("failed mid-stream")));
  });
  app.post("/v1/complete", (_req, res, next) => {
    res.json({ ok: true });
    next(new Error("failed after the answer"));
  });
  app.use(createJsonErrorMiddleware(log));
  return { app, log };
}

async function post(
  app: express.Express,
  path: string,
  body: string,
): Promise<{ status: number; contentType: string | null; text: string }> {
  return request(app, path, body, async res => (
    { status: res.status, contentType: res.headers.get("content-type"), text: await res.text() }
  ));
}

async function request<T>(
  app: express.Express,
  path: string,
  body: string,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind to a TCP port");
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    return await read(res);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
    });
  }
}

describe("createJsonErrorMiddleware", () => {
  it("answers malformed JSON on an Anthropic route with an Anthropic 400", async () => {
    const { app } = appWithRoutes();
    const res = await post(app, "/v1/messages", "{\"messages\": [");

    expect(res.status).toBe(400);
    expect(res.contentType).toContain("application/json");
    expect(JSON.parse(res.text)).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "Request body is not valid JSON" },
    });
  });

  it("answers an oversized body on an Anthropic route with an Anthropic 413", async () => {
    const { app } = appWithRoutes();
    const res = await post(app, "/v1/messages", JSON.stringify({ text: "x".repeat(4096) }));

    expect(res.status).toBe(413);
    expect(JSON.parse(res.text)).toEqual({
      type: "error",
      error: { type: "request_too_large", message: "Request body is too large" },
    });
  });

  it("answers /v1/responses body errors in the OpenAI error shape", async () => {
    const { app } = appWithRoutes();

    const malformed = await post(app, "/v1/responses", "{");
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.text)).toEqual({
      error: { type: "invalid_request_error", message: "Request body is not valid JSON" },
    });

    const tooLarge = await post(app, "/v1/responses", JSON.stringify({ input: "x".repeat(4096) }));
    expect(tooLarge.status).toBe(413);
    expect(JSON.parse(tooLarge.text)).toEqual({
      error: { type: "invalid_request_error", message: "Request body is too large" },
    });
  });

  it("answers handler errors with a 500 that carries no stack or local path, and logs them", async () => {
    const { app, log } = appWithRoutes();

    const anthropic = await post(app, "/v1/messages/count_tokens", "{}");
    expect(anthropic.status).toBe(500);
    expect(JSON.parse(anthropic.text)).toEqual({
      type: "error",
      error: { type: "api_error", message: "Internal proxy error" },
    });
    expect(anthropic.text).not.toMatch(/secret|<html|at /);

    const openAI = await post(app, "/v1/chat/completions", "{}");
    expect(openAI.status).toBe(500);
    expect(JSON.parse(openAI.text)).toEqual({
      error: { type: "server_error", message: "Internal proxy error" },
    });

    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]![0]).toBe(500);
    expect(log.mock.calls[0]![1]).toContain("boom at /home/me/cc-router/src/proxy/secret.ts:12");
  });

  it("keeps the management API's plain error string on /cc-router routes", async () => {
    const { app } = appWithRoutes();
    const res = await post(app, "/cc-router/accounts", "{");

    expect(res.status).toBe(400);
    expect(JSON.parse(res.text)).toEqual({ error: "Request body is not valid JSON" });
  });

  it("answers JSON even when the failed handler had already chosen another content type", async () => {
    const { app } = appWithRoutes();
    const res = await post(app, "/v1/stream", "{}");

    expect(res.status).toBe(500);
    expect(res.contentType).toContain("application/json");
  });

  it("breaks the connection of a response under way, so the client cannot take it for complete", async () => {
    const { app } = appWithRoutes();

    await request(app, "/v1/partial", "{}", async res => {
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("event: message_start\ndata: {}\n\n");
      await expect(reader.read()).rejects.toThrow();
    });
  });

  it("leaves an answer that is already complete alone", async () => {
    const { app } = appWithRoutes();
    const res = await post(app, "/v1/complete", "{}");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ ok: true });
  });
});
