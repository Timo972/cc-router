import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SHUTDOWN_TOKEN_HEADER, requestShutdown } from "../daemon/shutdown.js";
import { instanceLockPath, readInstanceRecord } from "../daemon/instance-lock.js";

interface RunningProxy {
  child: ChildProcess;
  port: number;
  accountsPath: string;
  configPath: string;
  output: () => string;
  exited: Promise<unknown[]>;
  cleanup: () => Promise<void>;
}

const account = (id: string, expiresAt = Date.now() + 86_400_000) => ({
  id, provider: "anthropic_subscription",
  accessToken: "fixture-access-secret", refreshToken: `${id}-refresh-old`,
  expiresAt, scopes: ["user:profile", "user:inference"],
});

/** This run's token, from the lock file, as `stop` reads it. */
const runToken = (proxy: RunningProxy): string =>
  readInstanceRecord(instanceLockPath(proxy.accountsPath))!.shutdownToken!;

async function startProxy(
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {},
  accounts: unknown[] = [account("fixture")],
): Promise<RunningProxy> {
  const home = mkdtempSync(join(tmpdir(), "cc-router-shutdown-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify(accounts));
  writeFileSync(configPath, JSON.stringify(config));

  const child = fork(fileURLToPath(new URL("./fixtures/instance-lock-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath, HOST: "127.0.0.1",
      CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
      CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "0", CC_ROUTER_NO_AUTO_UPDATE: "1", NO_UPDATE_NOTIFIER: "1",
      ...env,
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
 * runs on Windows too, where a signal is TerminateProcess. Only this run's
 * token opens the route. Without a password it used to be open to any local
 * POST, so a web page in a browser on this machine could stop the proxy.
 */
it.each([
  ["without a password", {}, {}],
  ["with a password, which is not enough", { proxySecret: "fixture-router-secret" }, { authorization: "Bearer fixture-router-secret" }],
])("shuts down gracefully over POST /cc-router/shutdown, only with this run's token (%s)", async (_name, config, credentials) => {
  const proxy = await startProxy(config);
  try {
    const url = `http://127.0.0.1:${proxy.port}/cc-router/shutdown`;

    for (const headers of [credentials, { ...credentials, origin: "https://evil.example" }]) {
      const denied = await fetch(url, { method: "POST", headers });
      // 401 from the route, or 403 when a guard in front of it refuses the Origin.
      expect([401, 403]).toContain(denied.status);
    }
    expect(proxy.child.exitCode).toBeNull();

    const accepted = await fetch(url, { method: "POST", headers: { [SHUTDOWN_TOKEN_HEADER]: runToken(proxy) } });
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
 * token in the owner-only lock file does not depend on either.
 */
it("accepts this run's token from the lock after the password was changed", async () => {
  const proxy = await startProxy({ proxySecret: "secret-at-start" });
  try {
    writeFileSync(proxy.configPath, JSON.stringify({ proxySecret: "secret-changed-later" }));
    const url = `http://127.0.0.1:${proxy.port}/cc-router/shutdown`;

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

    const accepted = await fetch(url, { method: "POST", headers: { [SHUTDOWN_TOKEN_HEADER]: shutdownToken! } });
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
 * exits, and code 1 tells a script that something was not saved. Not under a
 * service manager: launchd and systemd would start the proxy again right
 * after `stop`.
 */
it.each([
  ["1", "0"],
  ["0 as a service", "1"],
])("still drops the lock and exits when saving the tokens fails, with code %s", async (expected, service) => {
  const proxy = await startProxy({}, { CC_ROUTER_SERVICE: service });
  try {
    const token = runToken(proxy);
    // A directory where accounts.json was: every save to it fails, on every OS.
    rmSync(proxy.accountsPath);
    mkdirSync(proxy.accountsPath);
    writeFileSync(join(proxy.accountsPath, "keep"), "");

    const accepted = await fetch(`http://127.0.0.1:${proxy.port}/cc-router/shutdown`, {
      method: "POST",
      headers: { [SHUTDOWN_TOKEN_HEADER]: token },
    });
    expect(accepted.status).toBe(202);

    const [code] = await proxy.exited;
    expect(code).toBe(parseInt(expected, 10));
    expect(proxy.output()).toContain("Shutting down");
    expect(proxy.output()).toMatch(/Could not save the Claude accounts/);
    expect(proxy.output()).not.toMatch(/\n\s+at /);
    expect(existsSync(`${proxy.accountsPath}.lock`)).toBe(false);
  } finally {
    await proxy.cleanup();
  }
}, 30_000);

/**
 * The refresh loop goes through the accounts one by one. A shutdown that only
 * waited for the refresh in flight let the loop start the next one, and the
 * process exited before that answer arrived: the server had rotated the
 * token, the disk still had the old one, and the account was logged out.
 */
it("saves the token of a slow refresh in flight, and starts no other refresh", async () => {
  const expired = Date.now() - 1_000;
  const proxy = await startProxy(
    {},
    { FIXTURE_REFRESH_DELAY_MS: "2500" },
    [account("first", expired), account("second", expired)],
  );
  try {
    await expect.poll(() => proxy.output(), { timeout: 10_000 }).toContain("fixture refresh: first-refresh-old");

    expect(await requestShutdown({ port: proxy.port, host: "127.0.0.1" }, runToken(proxy)))
      .toEqual({ status: "accepted", pid: proxy.child.pid });

    const [code] = await proxy.exited;
    expect(code).toBe(0);
    expect(proxy.output()).toContain("Waiting for a token refresh to finish");
    expect(proxy.output()).not.toContain("fixture refresh: second-refresh-old");
    const saved = JSON.parse(readFileSync(proxy.accountsPath, "utf-8")) as Array<{ id: string; refreshToken: string }>;
    expect(saved.map(({ id, refreshToken }) => [id, refreshToken])).toEqual([
      ["first", "first-refresh-old-rotated"],
      ["second", "second-refresh-old"],
    ]);
  } finally {
    await proxy.cleanup();
  }
}, 30_000);

/**
 * With HOST set to one address nothing listens on localhost, where `stop`
 * used to ask. The lock names the address. 127.0.0.2 stands in for a LAN
 * address here (macOS has only 127.0.0.1 on its loopback interface).
 */
it.skipIf(process.platform === "darwin")("is reachable for stop when HOST is one specific address", async () => {
  const proxy = await startProxy({ proxySecret: "fixture-router-secret" }, { HOST: "127.0.0.2" });
  try {
    const record = readInstanceRecord(instanceLockPath(proxy.accountsPath))!;
    expect(record.host).toBe("127.0.0.2");
    expect(await requestShutdown({ port: proxy.port }, record.shutdownToken)).toEqual({ status: "unavailable" });

    expect(await requestShutdown({ port: proxy.port, host: record.host }, record.shutdownToken))
      .toEqual({ status: "accepted", pid: proxy.child.pid });
    expect((await proxy.exited)[0]).toBe(0);
  } finally {
    await proxy.cleanup();
  }
}, 30_000);
