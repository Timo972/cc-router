// Preload for proxy lifecycle tests that run in a child process: loopback
// requests stay real, anything upstream fails fast instead of leaving the
// machine, and the bound port is reported to the parent over IPC. Imported by
// instance-lock-server.ts, or passed with `--import` to the real CLI entry.
// With FIXTURE_REFRESH_DELAY_MS the Claude token endpoint answers after that
// time, rotating "<token>" to "<token>-rotated".
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("http://localhost:") || url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
  const delay = process.env.FIXTURE_REFRESH_DELAY_MS;
  if (delay && url.endsWith("/v1/oauth/token")) {
    const token = new URLSearchParams(String(init?.body)).get("refresh_token");
    console.log(`fixture refresh: ${token}`);
    await new Promise(resolve => setTimeout(resolve, Number(delay)));
    return Response.json({
      access_token: "fixture-access-new", refresh_token: `${token}-rotated`,
      expires_in: 28_800, scope: "user:inference", token_type: "Bearer",
    });
  }
  throw new Error("Unexpected upstream request in proxy test fixture");
};

const listen = express.application.listen;
express.application.listen = function (this: express.Application, ...args: Parameters<typeof listen>) {
  const server = listen.apply(this, args) as Server;
  server.once("listening", () => process.send?.({ port: (server.address() as AddressInfo).port }));
  return server;
} as typeof listen;
