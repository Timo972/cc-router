// Isolated child-process fixture: one fake OpenAI account, temporary HOME, a stubbed Codex backend.
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startServer } from "../../proxy/server.js";

globalThis.fetch = async input => {
  const url = String(input);
  if (url === "https://chatgpt.com/backend-api/codex/responses") {
    const events = [
      { type: "response.created", response: { id: "resp_fixture", model: "gpt-5" } },
      { type: "response.output_text.delta", delta: "Fixture answer." },
      { type: "response.completed", response: { id: "resp_fixture", model: "gpt-5", usage: { input_tokens: 3, output_tokens: 2 } } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
};

const listen = express.application.listen;
express.application.listen = function (this: express.Application, ...args: Parameters<typeof listen>) {
  const server = listen.apply(this, args) as Server;
  server.once("listening", () => process.send?.({ port: (server.address() as AddressInfo).port }));
  return server;
} as typeof listen;

await startServer({ port: 0, accountsPath: process.env.ACCOUNTS_PATH });
