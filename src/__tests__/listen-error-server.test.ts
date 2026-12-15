import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * A listen error other than EADDRINUSE (EACCES for a port in a Windows
 * excluded range, EADDRNOTAVAIL for a HOST the machine no longer has) used to
 * be rethrown. Behind the CLI that became an unhandled rejection, and the
 * refresh loop kept a proxy alive that served nothing but held the accounts
 * lock. It must print one explanation, drop the lock and exit 1, so a service
 * manager restarts it.
 */
it("exits 1 with one explanation when the address cannot be bound", async () => {
  const home = mkdtempSync(join(tmpdir(), "cc-router-listen-error-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "fixture", provider: "anthropic_subscription",
    accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
  }]));
  // A non-loopback HOST needs a secret before the proxy even tries to bind.
  writeFileSync(configPath, JSON.stringify({ proxySecret: "fixture-router-secret" }));

  const child = fork(fileURLToPath(new URL("./fixtures/instance-lock-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      // 192.0.2.1 is TEST-NET-1: no machine has it, so the bind fails with EADDRNOTAVAIL.
      ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath, HOST: "192.0.2.1",
      CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
      CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "1", CC_ROUTER_NO_AUTO_UPDATE: "1", NO_UPDATE_NOTIFIER: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  try {
    const [code] = await once(child, "exit") as [number | null];

    // 1 even under a service manager: unlike a busy port, this is a failure
    // a restart can cure (the network was not up yet at boot).
    expect(code).toBe(1);
    expect(output).toContain("Cannot listen on 192.0.2.1");
    expect(output).toContain("EADDRNOTAVAIL");
    expect(output).toContain("HOST");
    expect(output).not.toMatch(/^\s+at /m);
    expect(existsSync(`${accountsPath}.lock`)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
