import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SHUTDOWN_TOKEN_HEADER } from "../daemon/shutdown.js";

interface RunningProxy {
  child: ChildProcess;
  port: number;
  accountsPath: string;
  configPath: string;
  output: () => string;
  exited: Promise<unknown[]>;
  cleanup: () => Promise<void>;
}

async function startProxy(config: Record<string, unknown>): Promise<RunningProxy> {
  const home = mkdtempSync(join(tmpdir(), "cc-router-shutdown-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "fixture", provider: "anthropic_subscription",
    accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
  }]));
  writeFileSync(configPath, JSON.stringify(config));

  const child = fork(fileURLToPath(new URL("./fixtures/instance-lock-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath, HOST: "127.0.0.1",
      CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
      CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "0", CC_ROUTER_NO_AUTO_UPDATE: "1", NO_UPDATE_NOTIFIER: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  const exited = once(child, "exit");
  const cleanup = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    rmSync(home, { recursive: true, force: true });
  };
  try {
    const [{ port }] = await Promise.race([
      once(child, "message"),
      exited.then(() => { throw new Error(`proxy exited: ${output}`); }),
    ]) as [{ port: number }];
    return { child, port, accountsPath, configPath, output: () => output, exited, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * `cc-router stop` asks the proxy to shut itself down over loopback HTTP, so
 * the real shutdown (save tokens, drop the PID file and the accounts lock)
 * runs on Windows too, where a signal is TerminateProcess. The route sits
 * behind the proxy secret like every other route except health.
 */
it("shuts down gracefully over POST /cc-router/shutdown, only with the proxy secret", async () => {
  const proxy = await startProxy({ proxySecret: "fixture-router-secret" });
  try {
    const url = `http://127.0.0.1:${proxy.port}/cc-router/shutdown`;

    const denied = await fetch(url, { method: "POST" });
    expect(denied.status).toBe(401);
    expect(proxy.child.exitCode).toBeNull();

    const accepted = await fetch(url, { method: "POST", headers: { authorization: "Bearer fixture-router-secret" } });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ status: "shutting_down", pid: proxy.child.pid });

    const [code] = await proxy.exited;
    expect(code).toBe(0);
    expect(proxy.output()).toContain("Shutting down");
    expect(existsSync(`${proxy.accountsPath}.lock`)).toBe(false);
  } finally {
    await proxy.cleanup();
  }
}, 30_000);

/**
 * `configure --set-password` (or --generate/--remove-password) changes the
 * secret in config.json, but the running proxy keeps checking the one it
 * started with. `stop` sent the new one, got 401 and fell back to signals:
 * TerminateProcess on Windows, tokens unsaved, lock left behind. The per-run
 * token in the owner-only lock file still opens the graceful path.
 */
it("accepts this run's token from the lock after the password was changed", async () => {
  const proxy = await startProxy({ proxySecret: "secret-at-start" });
  try {
    writeFileSync(proxy.configPath, JSON.stringify({ proxySecret: "secret-changed-later" }));
    const url = `http://127.0.0.1:${proxy.port}/cc-router/shutdown`;

    const staleSecret = await fetch(url, { method: "POST", headers: { authorization: "Bearer secret-changed-later" } });
    expect(staleSecret.status).toBe(401);

    const wrongToken = await fetch(url, { method: "POST", headers: { [SHUTDOWN_TOKEN_HEADER]: "f".repeat(64) } });
    expect(wrongToken.status).toBe(401);
    expect(proxy.child.exitCode).toBeNull();

    const { shutdownToken } = JSON.parse(readFileSync(`${proxy.accountsPath}.lock`, "utf-8")) as { shutdownToken?: string };
    expect(shutdownToken).toMatch(/^[0-9a-f]{64}$/);
    // The token opens only the shutdown route, never the proxy itself.
    const proxied = await fetch(`http://127.0.0.1:${proxy.port}/cc-router/accounts`, {
      headers: { [SHUTDOWN_TOKEN_HEADER]: shutdownToken! },
    });
    expect(proxied.status).toBe(401);

    const accepted = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer secret-changed-later", [SHUTDOWN_TOKEN_HEADER]: shutdownToken! },
    });
    expect(accepted.status).toBe(202);

    const [code] = await proxy.exited;
    expect(code).toBe(0);
    expect(existsSync(`${proxy.accountsPath}.lock`)).toBe(false);
  } finally {
    await proxy.cleanup();
  }
}, 30_000);

/**
 * A save that throws at shutdown used to reject the shutdown promise: an
 * unhandled rejection with a stack trace, and the later steps never ran. Each
 * final step now stands alone, the lock is always dropped, the process always
 * exits, and code 1 tells the service manager that something was not saved.
 */
it("still drops the lock and exits, with code 1, when saving the tokens fails", async () => {
  const proxy = await startProxy({ proxySecret: "fixture-router-secret" });
  try {
    // A directory where accounts.json was: every save to it fails, on every OS.
    rmSync(proxy.accountsPath);
    mkdirSync(proxy.accountsPath);
    writeFileSync(join(proxy.accountsPath, "keep"), "");

    const accepted = await fetch(`http://127.0.0.1:${proxy.port}/cc-router/shutdown`, {
      method: "POST",
      headers: { authorization: "Bearer fixture-router-secret" },
    });
    expect(accepted.status).toBe(202);

    const [code] = await proxy.exited;
    expect(code).toBe(1);
    expect(proxy.output()).toContain("Shutting down");
    expect(proxy.output()).toMatch(/Could not save the Claude accounts/);
    expect(proxy.output()).not.toMatch(/\n\s+at /);
    expect(existsSync(`${proxy.accountsPath}.lock`)).toBe(false);
  } finally {
    await proxy.cleanup();
  }
}, 30_000);
