import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * `cc-router stop` asks the proxy to shut itself down over loopback HTTP, so
 * the real shutdown (save tokens, drop the PID file and the accounts lock)
 * runs on Windows too, where a signal is TerminateProcess. The route sits
 * behind the proxy secret like every other route except health.
 */
it("shuts down gracefully over POST /cc-router/shutdown, only with the proxy secret", async () => {
  const home = mkdtempSync(join(tmpdir(), "cc-router-shutdown-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "fixture", provider: "anthropic_subscription",
    accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
  }]));
  writeFileSync(configPath, JSON.stringify({ proxySecret: "fixture-router-secret" }));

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
  try {
    const [{ port }] = await Promise.race([
      once(child, "message"),
      exited.then(() => { throw new Error(`proxy exited: ${output}`); }),
    ]) as [{ port: number }];
    const url = `http://127.0.0.1:${port}/cc-router/shutdown`;

    const denied = await fetch(url, { method: "POST" });
    expect(denied.status).toBe(401);
    expect(child.exitCode).toBeNull();

    const accepted = await fetch(url, { method: "POST", headers: { authorization: "Bearer fixture-router-secret" } });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ status: "shutting_down", pid: child.pid });

    const [code] = await exited;
    expect(code).toBe(0);
    expect(output).toContain("Shutting down");
    expect(existsSync(`${accountsPath}.lock`)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
