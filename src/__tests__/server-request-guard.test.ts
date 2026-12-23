import { fork, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";

/**
 * The request guard and the catch-all secret stripping, exercised through the
 * real `startServer` wiring in an isolated child process (temporary HOME, fake
 * credentials, no upstream I/O beyond a local stand-in for LiteLLM).
 */

// Each test forks a tsx child; give it the same headroom as the other fixture
// tests, since startup alone can take seconds on a loaded CI machine.
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function startFixture(
  config: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
  prepareHome: (home: string) => void = () => {},
): Promise<number> {
  const home = mkdtempSync(join(tmpdir(), "cc-router-guard-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "fixture", provider: "anthropic_subscription",
    accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
  }]));
  writeFileSync(configPath, JSON.stringify(config));
  prepareHome(home);
  const child: ChildProcess = fork(fileURLToPath(new URL("./fixtures/account-info-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath,
      HOST: "127.0.0.1", CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
      CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "0", CC_ROUTER_NO_AUTO_UPDATE: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  const exited = once(child, "exit");
  cleanup.push(async () => {
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 3_000);
    await exited;
    clearTimeout(kill);
    rmSync(home, { recursive: true, force: true });
  });
  const [{ port }] = await Promise.race([
    once(child, "message"),
    exited.then(() => { throw new Error(`Guard fixture exited: ${output}`); }),
  ]) as [{ port: number }];
  return port;
}

interface UpstreamRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A stand-in for LiteLLM (and so for api.anthropic.com) that records every request it gets. */
async function startUpstream(): Promise<{ url: string; requests: UpstreamRequest[] }> {
  const requests: UpstreamRequest[] = [];
  const upstream: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => { chunks.push(chunk); });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      res.setHeader("content-type", "application/json");
      res.setHeader("access-control-allow-origin", "*");
      res.end(JSON.stringify({ upstream: true, path: req.url }));
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
  cleanup.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));
  return { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, requests };
}

/** POST a chunked body the way curl sends a large one: headers first, the body only after `100 Continue`. */
function sendAfterContinue(port: number, path: string, headers: OutgoingHttpHeaders, body: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path, method: "POST", setHost: false,
      headers: { ...headers, "content-type": "application/json", "transfer-encoding": "chunked", expect: "100-continue" },
    }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.on("continue", () => {
      const half = Math.floor(body.length / 2);
      req.write(body.subarray(0, half));
      setTimeout(() => req.end(body.subarray(half)), 20);
    });
    req.flushHeaders();
  });
}

function send(
  port: number,
  path: string,
  headers: OutgoingHttpHeaders,
  method = "GET",
): Promise<{ status: number; headers: IncomingHttpHeaders; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers, setHost: false }, res => {
      let raw = "";
      res.setEncoding("utf-8");
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => {
        let body: unknown = raw;
        try { body = raw ? JSON.parse(raw) : undefined; } catch { /* keep text */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

it("local mode answers loopback names only and refuses cross-site management calls", async () => {
  const port = await startFixture({ allowedHosts: ["host.docker.internal"] });
  const local = `localhost:${port}`;

  // Dashboard, CLI and health checks: Node fetch / curl to localhost or 127.0.0.1.
  expect((await send(port, "/cc-router/health", { host: local })).status).toBe(200);
  expect((await send(port, "/cc-router/accounts", { host: `127.0.0.1:${port}`, "sec-fetch-mode": "cors" })).status).toBe(200);
  expect((await send(port, "/cc-router/accounts", { host: `host.docker.internal:${port}` })).status).toBe(200);

  // DNS rebinding: the attacker's hostname still arrives in Host.
  const rebound = { host: `attacker.example:${port}` };
  const accounts = await send(port, "/cc-router/accounts", rebound);
  expect(accounts.status).toBe(403);
  expect(JSON.stringify(accounts.body)).not.toContain("fixture");
  expect((await send(port, "/cc-router/health", rebound)).status).toBe(403);
  expect((await send(port, "/cc-router/models", rebound)).status).toBe(403);
  expect((await send(port, "/cc-router/accounts/fixture", rebound, "DELETE")).status).toBe(403);
  const messages = await send(port, "/v1/messages", { ...rebound, "content-type": "application/json" }, "POST");
  expect(messages.status).toBe(403);
  expect(messages.body).toMatchObject({ type: "error", error: { type: "permission_error" } });
  expect((await send(port, "/v1/responses", rebound, "POST")).status).toBe(403);

  // A cross-site no-cors POST needs no body and reaches localhost directly.
  expect((await send(port, "/cc-router/refresh", { host: local, origin: "https://attacker.example" }, "POST")).status).toBe(403);
  expect((await send(port, "/cc-router/refresh", { host: local, "sec-fetch-site": "cross-site" }, "POST")).status).toBe(403);
  expect((await send(port, "/cc-router/accounts/fixture/reset-usage", { host: local, origin: "null" }, "POST")).status).toBe(403);
}, 30_000);

it("server mode skips the Host check, keeps the cross-site check, and never forwards the secret", async () => {
  const upstream = await startUpstream();
  const secret = "fixture-router-secret";
  const port = await startFixture({ proxySecret: secret }, { LITELLM_URL: upstream.url });
  const bearer = { authorization: `Bearer ${secret}` };

  // LAN and reverse-proxy names are fine once the secret is checked.
  expect((await send(port, "/cc-router/accounts", { host: `192.168.1.50:${port}`, ...bearer })).status).toBe(200);
  expect((await send(port, "/cc-router/accounts", { host: "proxy.example.com" })).status).toBe(401);
  expect((await send(port, "/cc-router/health", { host: "proxy.example.com" })).body).toEqual({ status: expect.any(String) });
  // A browser on another site is refused even with the secret.
  expect((await send(port, "/cc-router/accounts", {
    host: "proxy.example.com", origin: "https://attacker.example", ...bearer,
  })).status).toBe(403);

  // Catch-all: forwarded to LiteLLM without the proxy secret.
  const viaBearer = await send(port, "/ui/some-page", { host: `localhost:${port}`, ...bearer });
  expect(viaBearer).toMatchObject({ status: 200, body: { upstream: true, path: "/ui/some-page" } });
  const viaApiKey = await send(port, "/key/info", {
    host: `localhost:${port}`, "x-api-key": secret, authorization: "Basic dXNlcjpwYXNz",
  });
  expect(viaApiKey.status).toBe(200);
  expect(upstream.requests).toHaveLength(2);
  expect(upstream.requests[0]!.headers.authorization).toBeUndefined();
  expect(upstream.requests[0]!.headers["x-api-key"]).toBeUndefined();
  // Credentials that are not the proxy secret keep flowing as before.
  expect(upstream.requests[1]!.headers.authorization).toBe("Basic dXNlcjpwYXNz");
  expect(upstream.requests[1]!.headers["x-api-key"]).toBeUndefined();
  expect(JSON.stringify(upstream.requests)).not.toContain(secret);

  // cc-router's own namespace never falls through to the upstream.
  const unknown = await send(port, "/cc-router/no-such-route", { host: `localhost:${port}`, ...bearer });
  expect(unknown.status).toBe(404);
  expect((await send(port, "/CC-Router/No-Such-Route", { host: `localhost:${port}`, ...bearer })).status).toBe(404);
  expect(upstream.requests).toHaveLength(2);
}, 30_000);

it("never forwards the secret of a request sent with Expect: 100-continue", async () => {
  // http-proxy does not emit `proxyReq` for these, so nothing that runs there
  // may be what removes the secret or adds the account token.
  const upstream = await startUpstream();
  const secret = "fixture-router-secret";
  const port = await startFixture({ proxySecret: secret }, { LITELLM_URL: upstream.url });
  const body = Buffer.from(JSON.stringify({ model: "claude-sonnet-4-5", messages: [], padding: "x".repeat(300_000) }));

  for (const path of ["/ui/upload", "/v1/messages/count_tokens", "/v1/files", "/v1/messages"]) {
    expect(await sendAfterContinue(port, path, {
      host: `localhost:${port}`, authorization: `Bearer ${secret}`, "x-api-key": secret,
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    }, body), path).toBe(200);
    const seen = upstream.requests.at(-1)!;
    expect(seen.path).toBe(path);
    expect(JSON.stringify(seen.headers), path).not.toContain(secret);
    expect(seen.body.equals(body), path).toBe(true);
    if (path.startsWith("/v1/")) {
      expect(seen.headers.authorization, path).toBe("Bearer fixture-access-secret");
      expect(seen.headers["anthropic-beta"], path).toContain("oauth-2025-04-20");
      expect(seen.headers.traceparent, path).toBeUndefined();
    } else {
      expect(seen.headers.authorization, path).toBeUndefined();
    }
  }
  expect(upstream.requests).toHaveLength(4);
}, 30_000);

it("local mode runs no inference for a web page on another site", async () => {
  const upstream = await startUpstream();
  let addon = "";
  const port = await startFixture(
    { client: { remoteUrl: "http://localhost:4567", desktopEnabled: true } },
    { LITELLM_URL: upstream.url },
    home => {
      addon = join(home, ".cc-router", "interceptor", "addon.py");
      mkdirSync(dirname(addon));
      writeFileSync(addon, "# written by 0.13.1\n");
    },
  );
  const local = { host: `localhost:${port}` };
  const page = { ...local, origin: "https://attacker.example", "sec-fetch-site": "cross-site" };

  const preflight = await send(port, "/v1/messages", {
    ...page, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-cc-router-interceptor",
  }, "OPTIONS");
  expect(preflight.status).toBe(403);
  expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
  for (const path of ["/v1/messages", "/v1/messages/count_tokens", "/V1/files"]) {
    const refused = await send(port, path, page, "POST");
    expect(refused.status, path).toBe(403);
    expect(refused.headers["access-control-allow-origin"], path).toBeUndefined();
  }
  expect(upstream.requests).toHaveLength(0);

  // Claude Code, the SDKs and curl send no Origin.
  expect((await send(port, "/v1/files", { ...local, "sec-fetch-mode": "cors" })).status).toBe(200);
  expect(upstream.requests.at(-1)!.headers.authorization).toBe("Bearer fixture-access-secret");

  // Claude Desktop through the interceptor: the addon marks what it redirects.
  // One that an older version installed is brought up to date on startup.
  expect(readFileSync(addon, "utf-8")).toContain("x-cc-router-interceptor");
  // The upstream sees the request as Desktop sent it, without the mark.
  const desktop = await send(port, "/v1/files", {
    ...local, origin: "https://claude.ai", "sec-fetch-site": "cross-site", "x-cc-router-interceptor": "1",
  });
  expect(desktop.status).toBe(200);
  expect(desktop.headers["access-control-allow-origin"]).toBe("*");
  expect(upstream.requests.at(-1)!.headers).toMatchObject({
    origin: "https://claude.ai", authorization: "Bearer fixture-access-secret",
  });
  expect(upstream.requests.at(-1)!.headers["x-cc-router-interceptor"]).toBeUndefined();
  expect(upstream.requests).toHaveLength(2);
}, 30_000);
