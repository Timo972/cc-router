import express, { type Request, type Response } from "express";
import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createForwardedHeaderFilter,
  createRequestGuard,
  parseHostname,
  stripProxySecretHeaders,
  type RequestGuardOptions,
} from "../proxy/request-guard.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

/** An app with the guard in front of one route per area it treats differently. */
async function guardedApp(options: RequestGuardOptions): Promise<number> {
  const app = express();
  app.use(createRequestGuard(options));
  app.get("/cc-router/health", (_req, res) => { res.json({ status: "ok" }); });
  app.get("/cc-router/accounts", (_req, res) => { res.json({ accounts: [] }); });
  app.post("/cc-router/refresh", (_req, res) => { res.json({ refresh: {} }); });
  app.post("/v1/messages", (_req, res) => { res.json({ id: "msg" }); });
  app.get("/other", (_req, res) => { res.json({ other: true }); });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>(resolve => server.once("listening", () => resolve()));
  return (server.address() as AddressInfo).port;
}

/**
 * Node's fetch cannot set Host, Origin or Sec-Fetch-Site freely, so the tests
 * talk raw HTTP and spell every header out.
 */
function send(
  port: number,
  path: string,
  headers: OutgoingHttpHeaders,
  method = "GET",
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers, setHost: false }, res => {
      let raw = "";
      res.setEncoding("utf-8");
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined }); } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("parseHostname", () => {
  it.each([
    ["localhost", "localhost"],
    ["localhost:3456", "localhost"],
    ["LOCALHOST:3456", "localhost"],
    ["localhost.:3456", "localhost"],
    ["127.0.0.1:3456", "127.0.0.1"],
    ["[::1]:3456", "::1"],
    ["[::1]", "::1"],
    ["::1", "::1"],
    ["host.docker.internal:3456", "host.docker.internal"],
  ])("reads %j as %j", (header, expected) => {
    expect(parseHostname(header)).toBe(expected);
  });

  it.each([undefined, "", "   ", "[::1", "[::1]x", "localhost:abc", ":3456"])("rejects malformed %j", header => {
    expect(parseHostname(header)).toBeNull();
  });

  it("does not mistake an unbracketed IPv6 address with a port for loopback", () => {
    // "::1:3456" is itself a valid (non-loopback) IPv6 address.
    expect(parseHostname("::1:3456")).toBe("::1:3456");
  });
});

describe("createRequestGuard without a proxy secret (local mode)", () => {
  it.each([
    "localhost:PORT",
    "LocalHost:PORT",
    "127.0.0.1:PORT",
    "[::1]:PORT",
    "localhost",
  ])("serves Host %s", async template => {
    const port = await guardedApp({ secretConfigured: false });
    const host = template.replace("PORT", String(port));
    expect(await send(port, "/cc-router/accounts", { host })).toEqual({ status: 200, body: { accounts: [] } });
    expect((await send(port, "/v1/messages", { host }, "POST")).status).toBe(200);
  });

  it("rejects a rebound hostname on management routes with a plain JSON 403", async () => {
    const port = await guardedApp({ secretConfigured: false });
    const result = await send(port, "/cc-router/accounts", { host: `attacker.example:${port}` });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: expect.stringMatching(/host/i) });
  });

  it("rejects a rebound hostname on /v1 with an Anthropic-shaped 403", async () => {
    const port = await guardedApp({ secretConfigured: false });
    const result = await send(port, "/v1/messages", { host: `attacker.example:${port}` }, "POST");
    expect(result.status).toBe(403);
    expect(result.body).toEqual({
      type: "error",
      error: { type: "permission_error", message: expect.stringMatching(/host/i) },
    });
  });

  it("applies the Host check to health and every other path too", async () => {
    const port = await guardedApp({ secretConfigured: false });
    for (const path of ["/cc-router/health", "/other", "/CC-ROUTER/accounts"]) {
      expect((await send(port, path, { host: "attacker.example" })).status).toBe(403);
    }
    expect((await send(port, "/cc-router/health", { host: `localhost:${port}` })).status).toBe(200);
  });

  it("rejects a missing or malformed Host header", async () => {
    const port = await guardedApp({ secretConfigured: false });
    expect((await send(port, "/cc-router/health", { host: "[::1" })).status).toBe(403);
    expect((await send(port, "/cc-router/health", { host: `::1:${port}` })).status).toBe(403);
  });

  it("accepts names from allowedHosts, ignoring case, port and brackets", async () => {
    const port = await guardedApp({
      secretConfigured: false,
      allowedHosts: ["Host.Docker.Internal", "devbox.lan:3456", "[fd00::1]", 42, ""],
    });
    expect((await send(port, "/cc-router/accounts", { host: `host.docker.internal:${port}` })).status).toBe(200);
    expect((await send(port, "/cc-router/accounts", { host: "DEVBOX.lan" })).status).toBe(200);
    expect((await send(port, "/cc-router/accounts", { host: `[fd00::1]:${port}` })).status).toBe(200);
    expect((await send(port, "/cc-router/accounts", { host: "other.lan" })).status).toBe(403);
  });

  it("ignores an allowedHosts value that is not an array", async () => {
    const port = await guardedApp({ secretConfigured: false, allowedHosts: "attacker.example" });
    expect((await send(port, "/cc-router/accounts", { host: "attacker.example" })).status).toBe(403);
  });
});

describe("createRequestGuard with a proxy secret (server mode)", () => {
  it("does not check Host, so LAN clients keep using LAN names", async () => {
    const port = await guardedApp({ secretConfigured: true });
    expect((await send(port, "/cc-router/accounts", { host: `192.168.1.50:${port}` })).status).toBe(200);
    expect((await send(port, "/v1/messages", { host: "proxy.example.com" }, "POST")).status).toBe(200);
  });
});

describe.each([
  ["local mode", false],
  ["server mode", true],
])("cross-site browser requests to /cc-router/* in %s", (_label, secretConfigured) => {
  it.each([
    [{ "sec-fetch-site": "cross-site" }],
    [{ "sec-fetch-site": "same-site" }],
    [{ "sec-fetch-site": "unexpected-value" }],
    [{ origin: "https://attacker.example" }],
    [{ origin: "http://attacker.example:3456" }],
    [{ origin: "null" }],
    [{ origin: "not a url" }],
    [{ origin: "http://localhost:3456", "sec-fetch-site": "cross-site" }],
  ])("are rejected: %j", async headers => {
    const port = await guardedApp({ secretConfigured });
    const host = `localhost:${port}`;
    const refresh = await send(port, "/cc-router/refresh", { host, ...headers }, "POST");
    expect(refresh.status).toBe(403);
    expect(refresh.body).toEqual({ error: expect.any(String) });
    expect((await send(port, "/cc-router/accounts", { host, ...headers })).status).toBe(403);
    expect((await send(port, "/CC-Router/accounts", { host, ...headers })).status).toBe(403);
    expect((await send(port, "/cc-router/health", { host, ...headers })).status).toBe(403);
  });

  it.each([
    [{}],
    [{ "sec-fetch-mode": "cors" }],
    [{ "sec-fetch-site": "same-origin" }],
    [{ "sec-fetch-site": "none" }],
    [{ origin: "http://localhost:3456" }],
    [{ origin: "http://127.0.0.1:5173" }],
    [{ origin: "http://[::1]:3456", "sec-fetch-site": "same-origin" }],
  ])("are not involved when headers are %j", async headers => {
    const port = await guardedApp({ secretConfigured });
    const host = `localhost:${port}`;
    expect((await send(port, "/cc-router/refresh", { host, ...headers }, "POST")).status).toBe(200);
    expect((await send(port, "/cc-router/accounts", { host, ...headers })).status).toBe(200);
  });

  it("accepts an Origin from allowedHosts", async () => {
    const port = await guardedApp({ secretConfigured, allowedHosts: ["host.docker.internal"] });
    const headers = { host: `localhost:${port}`, origin: "http://host.docker.internal:8080" };
    expect((await send(port, "/cc-router/accounts", headers)).status).toBe(200);
  });

  it("leaves /v1 and other paths to the Host check and the proxy secret", async () => {
    // Claude Desktop's own requests can carry browser fetch metadata; they
    // reach /v1 through the mitmproxy interceptor and must keep working.
    const port = await guardedApp({ secretConfigured });
    const headers = { host: `localhost:${port}`, origin: "https://claude.ai", "sec-fetch-site": "cross-site" };
    expect((await send(port, "/v1/messages", headers, "POST")).status).toBe(200);
    expect((await send(port, "/other", headers)).status).toBe(200);
  });
});

describe("stripProxySecretHeaders", () => {
  const secret = "cc-rtr-secret";
  const matches = (value: string) => value === secret;

  function strip(headers: IncomingHttpHeaders): IncomingHttpHeaders {
    stripProxySecretHeaders(headers, matches);
    return headers;
  }

  it("removes Authorization and x-api-key when they carry the proxy secret", () => {
    expect(strip({ authorization: `Bearer ${secret}`, "x-api-key": secret, accept: "*/*" })).toEqual({ accept: "*/*" });
  });

  it("matches the bearer scheme case-insensitively and a bare secret too", () => {
    expect(strip({ authorization: `bearer ${secret}` })).toEqual({});
    expect(strip({ authorization: secret })).toEqual({});
  });

  it("finds the secret in a repeated x-api-key, which Node joins", () => {
    expect(strip({ "x-api-key": `other, ${secret}` })).toEqual({});
  });

  it("keeps credentials that are not the proxy secret", () => {
    const headers = { authorization: "Bearer litellm-key", "x-api-key": "sk-other" };
    expect(strip({ ...headers })).toEqual(headers);
  });

  it("createForwardedHeaderFilter also drops Expect, with which http-proxy skips proxyReq", () => {
    const req = { headers: { expect: "100-continue", "x-api-key": secret, accept: "*/*" } as IncomingHttpHeaders };
    let passed = 0;
    createForwardedHeaderFilter(matches)(req as Request, {} as Response, () => { passed++; });
    expect(req.headers).toEqual({ accept: "*/*" });
    expect(passed).toBe(1);
  });
});
