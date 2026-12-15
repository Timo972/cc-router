// Preload for proxy lifecycle tests that run in a child process: loopback
// requests stay real, anything upstream fails fast instead of leaving the
// machine, and the bound port is reported to the parent over IPC. Imported by
// instance-lock-server.ts, or passed with `--import` to the real CLI entry.
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("http://localhost:") || url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
  throw new Error("Unexpected upstream request in proxy test fixture");
};

const listen = express.application.listen;
express.application.listen = function (this: express.Application, ...args: Parameters<typeof listen>) {
  const server = listen.apply(this, args) as Server;
  server.once("listening", () => process.send?.({ port: (server.address() as AddressInfo).port }));
  return server;
} as typeof listen;
