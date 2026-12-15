import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { removeAccountRecordById } from "../config/manager.js";
import type { AccountRecord } from "../proxy/types.js";

/**
 * DELETE /cc-router/accounts/:id falls back to the accounts file for xAI
 * accounts, which the proxy does not hold in memory. That fallback edited the
 * default ~/.cc-router/accounts.json even when the server was started with
 * `--accounts <path>`, and removed whatever record had the id, so it could
 * delete a Claude credential of another pool and still answer 404.
 */

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const future = () => Date.now() + 86_400_000;

function anthropic(id: string): AccountRecord {
  return {
    id, provider: "anthropic_subscription",
    accessToken: `${id}-access`, refreshToken: `${id}-refresh`,
    expiresAt: future(), scopes: ["user:profile", "user:inference"],
  };
}

function xai(id: string): AccountRecord {
  return {
    id, provider: "xai_subscription",
    accessToken: `${id}-access`, refreshToken: `${id}-refresh`,
    expiresAt: future(), scopes: ["openid"], enabled: true,
  };
}

describe("removeAccountRecordById restricted to one provider", () => {
  it("removes only a record of that provider and leaves any other record with the id", () => {
    const file = join(tempDir("ccr-remove-provider-"), "accounts.json");
    writeFileSync(file, JSON.stringify([anthropic("shared"), xai("grok")]));

    expect(removeAccountRecordById("shared", file, "xai_subscription")).toBeNull();
    expect(removeAccountRecordById("grok", file, "xai_subscription")?.id).toBe("grok");

    expect((JSON.parse(readFileSync(file, "utf-8")) as AccountRecord[]).map(r => r.id)).toEqual(["shared"]);
  });
});

/**
 * Start the accounts fixture server on its own accounts file (`--accounts`)
 * in a temporary home, run `use`, then stop it.
 */
async function withAccountsServer(
  records: { custom: AccountRecord[]; defaultFile?: AccountRecord[] },
  use: (server: { port: number; customPath: string; defaultPath: string }) => Promise<void>,
): Promise<void> {
  const home = tempDir("ccr-delete-route-");
  mkdirSync(join(home, ".cc-router"));
  const defaultPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  const customDir = join(home, "pool");
  mkdirSync(customDir);
  const customPath = join(customDir, "accounts.json");

  if (records.defaultFile) writeFileSync(defaultPath, JSON.stringify(records.defaultFile, null, 2));
  writeFileSync(customPath, JSON.stringify(records.custom, null, 2));
  writeFileSync(configPath, JSON.stringify({ proxySecret: "fixture-router-secret" }));

  const { ACCOUNTS_PATH: _inherited, ...env } = process.env;
  const child = fork(fileURLToPath(new URL("./fixtures/accounts-route-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      CONFIG_PATH: configPath, FIXTURE_ACCOUNTS_PATH: customPath,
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
      exited.then(() => { throw new Error(`Accounts fixture exited: ${output}`); }),
    ]) as [{ port: number }];
    await use({ port, customPath, defaultPath });
  } finally {
    child.kill();
    await exited;
  }
}

function deleteAccount(port: number, id: string, provider?: string): Promise<Response> {
  const query = provider === undefined ? "" : `?provider=${provider}`;
  return fetch(`http://127.0.0.1:${port}/cc-router/accounts/${id}${query}`, {
    method: "DELETE",
    headers: { authorization: "Bearer fixture-router-secret" },
    signal: AbortSignal.timeout(10_000),
  });
}

const storedAccounts = (path: string) =>
  (JSON.parse(readFileSync(path, "utf-8")) as AccountRecord[]).map(r => `${r.provider}:${r.id}`);

it("deletes xAI accounts from the server's own accounts file and nothing else", { timeout: 60_000 }, async () => {
  // The default file describes a different pool than the one this server runs.
  const records = {
    defaultFile: [anthropic("other-claude"), xai("other-grok"), xai("grok-custom")],
    custom: [anthropic("fixture"), xai("grok-custom")],
  };
  await withAccountsServer(records, async ({ port, customPath, defaultPath }) => {
    const defaultBefore = readFileSync(defaultPath, "utf-8");
    const remove = (id: string) => deleteAccount(port, id);

    // Only in the default file, as Claude: another pool's credential.
    expect((await remove("other-claude")).status).toBe(404);
    // Only in the default file, as xAI: not an account of this server either.
    expect((await remove("other-grok")).status).toBe(404);

    const deleted = await remove("grok-custom");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ deleted: "grok-custom" });

    const custom = JSON.parse(readFileSync(customPath, "utf-8")) as AccountRecord[];
    expect(custom.map(r => r.id)).toEqual(["fixture"]);
    expect(readFileSync(defaultPath, "utf-8")).toBe(defaultBefore);
  });
});

it("deletes only the provider the CLI names", { timeout: 60_000 }, async () => {
  // A Claude and an xAI account sharing an id: an older live add allowed it.
  const records = { custom: [anthropic("fixture"), anthropic("shared"), xai("shared"), xai("grok-only")] };
  await withAccountsServer(records, async ({ port, customPath }) => {
    expect((await deleteAccount(port, "fixture", "bogus")).status).toBe(400);
    expect((await deleteAccount(port, "grok-only", "anthropic_subscription")).status).toBe(404);

    // The live Claude pool holds "shared" too; only the xAI record goes.
    expect((await deleteAccount(port, "shared", "xai_subscription")).status).toBe(200);
    expect(storedAccounts(customPath)).toEqual([
      "anthropic_subscription:fixture", "anthropic_subscription:shared", "xai_subscription:grok-only",
    ]);
  });
});

it("refuses to add a Claude account under an id an xAI account holds", { timeout: 60_000 }, async () => {
  const records = { custom: [anthropic("fixture"), xai("grok-only")] };
  await withAccountsServer(records, async ({ port, customPath }) => {
    const added = await fetch(`http://127.0.0.1:${port}/cc-router/accounts`, {
      method: "POST",
      headers: { authorization: "Bearer fixture-router-secret", "content-type": "application/json" },
      body: JSON.stringify({ ...anthropic("grok-only"), replace: true }),
      signal: AbortSignal.timeout(10_000),
    });
    expect(added.status).toBe(409);
    expect(storedAccounts(customPath)).toEqual(["anthropic_subscription:fixture", "xai_subscription:grok-only"]);
  });
});
