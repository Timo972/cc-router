import { fork, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function startFixture(config: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<number> {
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
        let body: unknown = raw;
        try { body = raw ? JSON.parse(raw) : undefined; } catch { /* keep text */ }
        resolve({ status: res.statusCode ?? 0, body });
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
  const upstreamHeaders: IncomingHttpHeaders[] = [];
  const upstream: Server = createServer((req, res) => {
    upstreamHeaders.push(req.headers);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ upstream: true, path: req.url }));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
  cleanup.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const secret = "fixture-router-secret";
  const port = await startFixture({ proxySecret: secret }, { LITELLM_URL: upstreamUrl });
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
  expect(viaBearer).toEqual({ status: 200, body: { upstream: true, path: "/ui/some-page" } });
  const viaApiKey = await send(port, "/key/info", {
    host: `localhost:${port}`, "x-api-key": secret, authorization: "Basic dXNlcjpwYXNz",
  });
  expect(viaApiKey.status).toBe(200);
  expect(upstreamHeaders).toHaveLength(2);
  expect(upstreamHeaders[0]!.authorization).toBeUndefined();
  expect(upstreamHeaders[0]!["x-api-key"]).toBeUndefined();
  // Credentials that are not the proxy secret keep flowing as before.
  expect(upstreamHeaders[1]!.authorization).toBe("Basic dXNlcjpwYXNz");
  expect(upstreamHeaders[1]!["x-api-key"]).toBeUndefined();
  expect(JSON.stringify(upstreamHeaders)).not.toContain(secret);

  // cc-router's own namespace never falls through to the upstream.
  const unknown = await send(port, "/cc-router/no-such-route", { host: `localhost:${port}`, ...bearer });
  expect(unknown.status).toBe(404);
  expect((await send(port, "/CC-Router/No-Such-Route", { host: `localhost:${port}`, ...bearer })).status).toBe(404);
  expect(upstreamHeaders).toHaveLength(2);
}, 30_000);
