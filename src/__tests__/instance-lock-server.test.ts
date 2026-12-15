import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * Two proxies on one accounts file both run the refresh loop and rotate the
 * same refresh tokens, which breaks the accounts. A second `start` on the same
 * file must refuse to start and name the running one's port.
 *
 * The proxies run the real CLI entry (`src/cli/index.ts start`), because the
 * lock trusts a holder by its command line: a PID whose command line is not
 * this CLI running `start` is treated as recycled.
 */
it("refuses a second proxy on the same accounts file and names the running one's port", async () => {
  const home = mkdtempSync(join(tmpdir(), "cc-router-instance-lock-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "fixture", provider: "anthropic_subscription",
    accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
  }]));
  writeFileSync(configPath, JSON.stringify({}));

  const start = (): { child: ChildProcess; output: () => string; exited: Promise<unknown[]> } => {
    const child = fork(fileURLToPath(new URL("../cli/index.ts", import.meta.url)), ["start", "--foreground", "--port", "0"], {
      execArgv: ["--import", "tsx", "--import", new URL("./fixtures/offline-preload.ts", import.meta.url).href],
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
    return { child, output: () => output, exited: once(child, "exit") };
  };

  const first = start();
  let second: ReturnType<typeof start> | undefined;
  try {
    const [{ port }] = await Promise.race([
      once(first.child, "message"),
      first.exited.then(() => { throw new Error(`first proxy exited: ${first.output()}`); }),
    ]) as [{ port: number }];

    // Started on port 0: the lock records the port actually bound (written
    // just after the listen event this test was told about).
    const readLock = (): { pid?: number; port?: number } => {
      try { return JSON.parse(readFileSync(`${accountsPath}.lock`, "utf-8")) as { pid: number; port: number }; } catch { return {}; }
    };
    for (let i = 0; i < 50 && readLock().port !== port; i++) await new Promise(r => setTimeout(r, 100));
    expect(readLock()).toMatchObject({ pid: first.child.pid, port });

    second = start();
    const [code] = await second.exited;
    expect(code).toBe(1);
    expect(second.output()).toContain("already running");
    expect(second.output()).toContain(`port ${port}`);
    // The running proxy keeps its lock.
    expect(readLock()).toMatchObject({ pid: first.child.pid });
  } finally {
    if (second && second.child.exitCode === null) { second.child.kill("SIGKILL"); await second.exited; }
    first.child.kill();
    await first.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
