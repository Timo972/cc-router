import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  confirmsIdentity,
  createShutdownHandler,
  createShutdownToken,
  isLoopbackAddress,
  isSameMachine,
  presentsShutdownToken,
  registerShutdownRoute,
  requestShutdown,
  SHUTDOWN_TOKEN_HEADER,
  shutdownExitCode,
  shutdownSignals,
} from "../daemon/shutdown.js";

const TOKEN = "a".repeat(64);
const WITH_TOKEN = { [SHUTDOWN_TOKEN_HEADER]: TOKEN };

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

describe("isSameMachine", () => {
  it("accepts loopback, and a caller that connects from the proxy's own address", () => {
    expect(isSameMachine({ remoteAddress: "::1", localAddress: "::1" })).toBe(true);
    // HOST=192.168.1.5: nothing listens on loopback, and a local caller
    // connects from 192.168.1.5 itself.
    expect(isSameMachine({ remoteAddress: "192.168.1.5", localAddress: "192.168.1.5" })).toBe(true);
  });

  it("refuses everybody else, the Docker gateway included", () => {
    expect(isSameMachine({ remoteAddress: "192.168.1.9", localAddress: "192.168.1.5" })).toBe(false);
    expect(isSameMachine({ remoteAddress: "172.17.0.1", localAddress: "172.17.0.2" })).toBe(false);
    expect(isSameMachine({})).toBe(false);
  });
});

function fakeExchange(remoteAddress: string | undefined, headers: Record<string, string> = WITH_TOKEN) {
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
    const handler = createShutdownHandler({ onShutdown: () => order.push("shutdown"), token: TOKEN, pid: 4242 });
    const { req, res, sent } = fakeExchange("127.0.0.1");

    handler(req, res);

    expect(sent).toEqual({ status: 202, body: { status: "shutting_down", pid: 4242 } });
    expect(order).toEqual(["shutdown"]);
  });

  it("refuses a caller on another machine", () => {
    const onShutdown = vi.fn();
    const { req, res, sent } = fakeExchange("192.168.1.5");

    createShutdownHandler({ onShutdown, token: TOKEN })(req, res);

    expect(sent.status).toBe(403);
    expect(onShutdown).not.toHaveBeenCalled();
  });

  it("refuses a local caller without this run's token", () => {
    // Being local proves nothing: any web page open in a browser on this
    // machine can POST here, and a stopped proxy exits 0, so launchd and
    // systemd leave it down.
    const onShutdown = vi.fn();
    const attempts: Array<Record<string, string>> = [
      {},
      { origin: "https://evil.example" },
      { authorization: "Bearer router-secret" },
      { [SHUTDOWN_TOKEN_HEADER]: "b".repeat(64) },
    ];
    for (const headers of attempts) {
      const { req, res, sent } = fakeExchange("127.0.0.1", headers);
      createShutdownHandler({ onShutdown, token: TOKEN })(req, res);
      expect(sent.status).toBe(401);
    }
    expect(onShutdown).not.toHaveBeenCalled();
  });

  it("refuses a request relayed by a reverse proxy on this machine", () => {
    // Server mode behind Caddy/nginx on the same host: every client arrives
    // from 127.0.0.1, so the socket address alone proves nothing.
    const onShutdown = vi.fn();
    for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
      const { req, res, sent } = fakeExchange("127.0.0.1", { ...WITH_TOKEN, [header]: "203.0.113.9" });
      createShutdownHandler({ onShutdown, token: TOKEN })(req, res);
      expect(sent.status).toBe(403);
    }
    expect(onShutdown).not.toHaveBeenCalled();
  });
});

describe("registerShutdownRoute over HTTP", () => {
  let server: Server | undefined;
  afterEach(async () => { await new Promise<void>(r => (server ? server.close(() => r()) : r())); server = undefined; });

  async function listen(onShutdown: () => void): Promise<number> {
    const app = express();
    registerShutdownRoute(app, { onShutdown, token: TOKEN, pid: 777 });
    server = app.listen(0, "127.0.0.1");
    await new Promise(r => server!.once("listening", r));
    return (server.address() as AddressInfo).port;
  }

  it("answers 202 with the PID on the loopback interface", async () => {
    const onShutdown = vi.fn();
    const port = await listen(onShutdown);

    expect(await requestShutdown({ port, host: "127.0.0.1" }, TOKEN)).toEqual({ status: "accepted", pid: 777 });
    await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledTimes(1));
  });

  it("proves which process it is to a caller with the token, without shutting down", async () => {
    const onShutdown = vi.fn();
    const port = await listen(onShutdown);
    const address = { port, host: "127.0.0.1" };

    expect(await confirmsIdentity(address, TOKEN, 777)).toBe(true);
    expect(await confirmsIdentity(address, TOKEN, 778)).toBe(false);
    expect(await confirmsIdentity(address, "b".repeat(64), 777)).toBe(false);
    expect(onShutdown).not.toHaveBeenCalled();
  });
});

describe("requestShutdown", () => {
  it("returns the PID the proxy named and sends the token of its run, nothing else", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ status: "shutting_down", pid: 4242 }, { status: 202 }));

    expect(await requestShutdown({ port: 4100 }, "run-token", fetchImpl)).toEqual({ status: "accepted", pid: 4242 });
    // No Authorization: a proxy older than this route forwards the request
    // upstream with every header on it.
    expect(fetchImpl).toHaveBeenCalledWith("http://localhost:4100/cc-router/shutdown", expect.objectContaining({
      method: "POST",
      headers: { [SHUTDOWN_TOKEN_HEADER]: "run-token" },
    }));
  });

  it.each([
    [undefined, "http://localhost:4100/"],
    ["0.0.0.0", "http://localhost:4100/"],
    ["::", "http://localhost:4100/"],
    ["127.0.0.1", "http://127.0.0.1:4100/"],
    ["192.168.1.5", "http://192.168.1.5:4100/"],
    ["fd00::5", "http://[fd00::5]:4100/"],
  ])("connects where the proxy listens: HOST %s -> %s", async (host, base) => {
    const fetchImpl = vi.fn(async (_url: unknown) => new Response("", { status: 404 }));

    await requestShutdown({ port: 4100, host }, "run-token", fetchImpl as unknown as typeof fetch);

    expect(fetchImpl.mock.calls[0]![0]).toBe(`${base}cc-router/shutdown`);
  });

  it("is unavailable when nothing answers, the route is missing, or the reply is not a shutdown", async () => {
    const unavailable = { status: "unavailable" };
    expect(await requestShutdown({ port: 4100 }, undefined, async () => { throw new Error("ECONNREFUSED"); })).toEqual(unavailable);
    // A proxy from before this route forwards the path upstream: a 404.
    expect(await requestShutdown({ port: 4100 }, undefined, async () => new Response("not found", { status: 404 }))).toEqual(unavailable);
    expect(await requestShutdown({ port: 4100 }, undefined, async () => Response.json({ status: "ok" }, { status: 202 }))).toEqual(unavailable);
    expect(await requestShutdown({ port: 4100 }, undefined, async () => Response.json({ error: "auth" }, { status: 401 }))).toEqual(unavailable);
  });

  it("tells a refused local shutdown (403) apart, so stop does not fall back to killing by port", async () => {
    expect(await requestShutdown({ port: 4100 }, undefined, async () => Response.json({ error: "local only" }, { status: 403 })))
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
});

describe("shutdownExitCode", () => {
  it("is 1 when something was not saved, so a script notices", () => {
    expect(shutdownExitCode(true, {})).toBe(0);
    expect(shutdownExitCode(false, {})).toBe(1);
    expect(shutdownExitCode(false, { CC_ROUTER_DAEMON: "1" })).toBe(1);
  });

  it("is 0 under a service manager, which would undo `stop` by restarting a failed job", () => {
    expect(shutdownExitCode(false, { CC_ROUTER_SERVICE: "1" })).toBe(0);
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
