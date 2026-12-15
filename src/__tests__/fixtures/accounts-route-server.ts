// Isolated child-process fixture: a server started on an explicit accounts file
// (`cc-router start --accounts <path>`), fake credentials, no upstream I/O.
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startServer } from "../../proxy/server.js";

globalThis.fetch = async () => {
  throw new Error("Unexpected upstream request in isolated accounts fixture");
};

const listen = express.application.listen;
express.application.listen = function (this: express.Application, ...args: Parameters<typeof listen>) {
  const server = listen.apply(this, args) as Server;
  server.once("listening", () => process.send?.({ port: (server.address() as AddressInfo).port }));
  return server;
} as typeof listen;

await startServer({ port: 0, accountsPath: process.env.FIXTURE_ACCOUNTS_PATH });
