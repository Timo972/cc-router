import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps the real server up and answers JSON for cross-provider and malformed requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "cc-router-cross-route-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "openai-fixture", provider: "openai_subscription",
    accessToken: "header.e30.sig", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, enabled: true,
  }]));
  writeFileSync(configPath, JSON.stringify({}));
  const child = fork(fileURLToPath(new URL("./fixtures/cross-route-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath, USAGE_DIR: join(home, ".cc-router", "usage"),
      HOST: "127.0.0.1", CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
      CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "0", CC_ROUTER_NO_AUTO_UPDATE: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  const exited = once(child, "exit");
  try {
    const [{ port }] = await Promise.race([
      once(child, "message"),
      exited.then(() => { throw new Error(`Cross-route fixture exited: ${output}`); }),
    ]) as [{ port: number }];
    const base = `http://127.0.0.1:${port}`;
    const post = (path: string, body: string) => fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body,
    });

    // A pasted screenshot, Claude thinking history and an empty tool result,
    // all routed to GPT: this used to end the daemon with exit code 1.
    const translated = await post("/v1/messages", JSON.stringify({
      model: "gpt-5",
      max_tokens: 64,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hm", signature: "sig" },
            { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.png" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
          ],
        },
      ],
    }));
    expect(translated.status, output).toBe(200);
    expect(await translated.json()).toMatchObject({ content: [{ type: "text", text: "Fixture answer." }] });

    const malformedMessages = await post("/v1/messages", "{\"messages\": [");
    expect(malformedMessages.status).toBe(400);
    expect(malformedMessages.headers.get("content-type")).toContain("application/json");
    expect(await malformedMessages.json()).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "Request body is not valid JSON" },
    });

    const malformedResponses = await post("/v1/responses", "{");
    expect(malformedResponses.status).toBe(400);
    expect(await malformedResponses.json()).toEqual({
      error: { type: "invalid_request_error", message: "Request body is not valid JSON" },
    });

    const untranslatable = await post("/v1/messages", JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: 42 }] }));
    expect(untranslatable.status).toBe(400);
    expect(await untranslatable.json()).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });

    expect((await fetch(`${base}/cc-router/health`)).status).toBe(200);
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 3_000);
    await exited;
    clearTimeout(kill);
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
