// Child-process fixture for proxy lifecycle tests (instance lock, shutdown
// route): temporary HOME and fake credentials. Loopback requests (the lock's
// health probe) are real; anything upstream fails fast instead of leaving the
// machine.
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startServer } from "../../proxy/server.js";

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("http://localhost:") || url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
  throw new Error("Unexpected upstream request in instance-lock fixture");
};

const listen = express.application.listen;
express.application.listen = function (this: express.Application, ...args: Parameters<typeof listen>) {
  const server = listen.apply(this, args) as Server;
  server.once("listening", () => process.send?.({ port: (server.address() as AddressInfo).port }));
  return server;
} as typeof listen;

await startServer({ port: Number(process.env.FIXTURE_PORT ?? 0), accountsPath: process.env.ACCOUNTS_PATH });
