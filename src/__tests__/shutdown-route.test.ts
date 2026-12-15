import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createShutdownHandler,
  createShutdownToken,
  isLoopbackAddress,
  presentsShutdownToken,
  registerShutdownRoute,
  requestShutdown,
  SHUTDOWN_TOKEN_HEADER,
  shutdownSignals,
} from "../daemon/shutdown.js";

describe("isLoopbackAddress", () => {
  it.each([
    ["127.0.0.1", true],
    ["127.10.0.3", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["::FFFF:127.0.0.1", true],
    ["192.168.1.5", false],
    ["::ffff:10.0.0.7", false],
    ["fe80::1", false],
    ["0.0.0.0", false],
    ["", false],
    [undefined, false],
  ])("%s -> %s", (address, expected) => {
    expect(isLoopbackAddress(address)).toBe(expected);
  });
});

function fakeExchange(remoteAddress: string | undefined, headers: Record<string, string> = {}) {
  const sent: { status?: number; body?: unknown } = {};
  const finish: Array<() => void> = [];
  const req = { socket: { remoteAddress }, headers } as never;
  const res = {
    status(code: number) { sent.status = code; return res; },
    json(body: unknown) { sent.body = body; for (const f of finish) f(); return res; },
    once(event: string, listener: () => void) { if (event === "finish") finish.push(listener); return res; },
  };
  return { req, res: res as never, sent };
}

describe("POST /cc-router/shutdown handler", () => {
  it("accepts a loopback caller, answers first, then shuts down", () => {
    const order: string[] = [];
    const handler = createShutdownHandler(() => order.push("shutdown"), 4242);
    const { req, res, sent } = fakeExchange("127.0.0.1");

    handler(req, res);

    expect(sent).toEqual({ status: 202, body: { status: "shutting_down", pid: 4242 } });
    expect(order).toEqual(["shutdown"]);
  });

  it("refuses a caller on another machine", () => {
    const onShutdown = vi.fn();
    const { req, res, sent } = fakeExchange("192.168.1.5");

    createShutdownHandler(onShutdown, 1)(req, res);

    expect(sent.status).toBe(403);
    expect(onShutdown).not.toHaveBeenCalled();
  });

  it("refuses a request relayed by a reverse proxy on this machine", () => {
    // Server mode behind Caddy/nginx on the same host: every client arrives
    // from 127.0.0.1, so the socket address alone proves nothing.
    const onShutdown = vi.fn();
    for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
      const { req, res, sent } = fakeExchange("127.0.0.1", { [header]: "203.0.113.9" });
      createShutdownHandler(onShutdown, 1)(req, res);
      expect(sent.status).toBe(403);
    }
    expect(onShutdown).not.toHaveBeenCalled();
  });
});

describe("registerShutdownRoute over HTTP", () => {
  let server: Server | undefined;
  afterEach(async () => { await new Promise<void>(r => (server ? server.close(() => r()) : r())); server = undefined; });

  it("answers 202 with the PID on the loopback interface", async () => {
    const onShutdown = vi.fn();
    const app = express();
    registerShutdownRoute(app, onShutdown, 777);
    server = app.listen(0, "127.0.0.1");
    await new Promise(r => server!.once("listening", r));
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/cc-router/shutdown`, { method: "POST" });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "shutting_down", pid: 777 });
    await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledTimes(1));
  });
});

describe("requestShutdown", () => {
  it("returns the PID the proxy named and sends the proxy secret", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ status: "shutting_down", pid: 4242 }, { status: 202 }));

    expect(await requestShutdown(4100, { secret: "router-secret" }, fetchImpl)).toEqual({ status: "accepted", pid: 4242 });
    expect(fetchImpl).toHaveBeenCalledWith("http://localhost:4100/cc-router/shutdown", expect.objectContaining({
      method: "POST",
      headers: { authorization: "Bearer router-secret" },
    }));
  });

  it("is unavailable when nothing answers, the route is missing, or the reply is not a shutdown", async () => {
    const unavailable = { status: "unavailable" };
    expect(await requestShutdown(4100, {}, async () => { throw new Error("ECONNREFUSED"); })).toEqual(unavailable);
    // A proxy from before this route forwards the path upstream: a 404.
    expect(await requestShutdown(4100, {}, async () => new Response("not found", { status: 404 }))).toEqual(unavailable);
    expect(await requestShutdown(4100, {}, async () => Response.json({ status: "ok" }, { status: 202 }))).toEqual(unavailable);
    expect(await requestShutdown(4100, {}, async () => Response.json({ error: "auth" }, { status: 401 }))).toEqual(unavailable);
  });

  it("tells a refused local shutdown (403) apart, so stop does not fall back to killing by port", async () => {
    expect(await requestShutdown(4100, {}, async () => Response.json({ error: "local only" }, { status: 403 })))
      .toEqual({ status: "forbidden" });
  });
});

describe("per-run shutdown token", () => {
  it("is random for every run", () => {
    const token = createShutdownToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(createShutdownToken()).not.toBe(token);
  });

  it("is accepted only when the header matches exactly", () => {
    const token = createShutdownToken();
    const req = (headers: Record<string, string>) => ({ headers }) as never;

    expect(presentsShutdownToken(req({ [SHUTDOWN_TOKEN_HEADER]: token }), token)).toBe(true);
    expect(presentsShutdownToken(req({ [SHUTDOWN_TOKEN_HEADER]: token.slice(1) }), token)).toBe(false);
    expect(presentsShutdownToken(req({ [SHUTDOWN_TOKEN_HEADER]: `${token}0` }), token)).toBe(false);
    expect(presentsShutdownToken(req({ [SHUTDOWN_TOKEN_HEADER]: "f".repeat(64) }), token)).toBe(false);
    expect(presentsShutdownToken(req({}), token)).toBe(false);
    // A proxy without a token accepts none, not even an empty header.
    expect(presentsShutdownToken(req({ [SHUTDOWN_TOKEN_HEADER]: "" }), undefined)).toBe(false);
  });

  it("is sent next to the proxy secret, so a changed password does not block stop", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ status: "shutting_down", pid: 4242 }, { status: 202 }));

    await requestShutdown(4100, { secret: "new-secret", token: "run-token" }, fetchImpl);

    expect(fetchImpl).toHaveBeenCalledWith("http://localhost:4100/cc-router/shutdown", expect.objectContaining({
      headers: { authorization: "Bearer new-secret", [SHUTDOWN_TOKEN_HEADER]: "run-token" },
    }));
  });
});

describe("shutdownSignals", () => {
  it("always stops gracefully on SIGTERM and SIGINT", () => {
    expect(shutdownSignals({ stdinIsTTY: false, stdoutIsTTY: false })).toEqual(["SIGTERM", "SIGINT"]);
  });

  it("also saves tokens when the terminal hangs up", () => {
    expect(shutdownSignals({ stdinIsTTY: true, stdoutIsTTY: true })).toEqual(["SIGTERM", "SIGINT", "SIGHUP"]);
    expect(shutdownSignals({ stdinIsTTY: true, stdoutIsTTY: false })).toContain("SIGHUP");
  });

  it("leaves SIGHUP alone without a terminal, so `nohup cc-router start` keeps running", () => {
    expect(shutdownSignals({ stdinIsTTY: false, stdoutIsTTY: false })).not.toContain("SIGHUP");
  });
});
