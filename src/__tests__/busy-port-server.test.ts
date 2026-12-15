import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `start --foreground` against a busy port ended in an unhandled-rejection
 * stack. It now prints one explanation and exits 1, or 0 under a service
 * manager, which would otherwise respawn it every few seconds forever.
 */
async function startOnBusyPort(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  const home = mkdtempSync(join(tmpdir(), "cc-router-busy-port-"));
  mkdirSync(join(home, ".cc-router"));
  const accountsPath = join(home, ".cc-router", "accounts.json");
  const configPath = join(home, ".cc-router", "config.json");
  writeFileSync(accountsPath, JSON.stringify([{
    id: "fixture", provider: "anthropic_subscription",
    accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
    expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
  }]));
  writeFileSync(configPath, JSON.stringify({}));
  const occupied = createServer();
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  const { port } = occupied.address() as { port: number };

  const child = fork(fileURLToPath(new URL("./fixtures/instance-lock-server.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
      ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath, HOST: "127.0.0.1", FIXTURE_PORT: String(port),
      CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
      CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "0", CC_ROUTER_NO_AUTO_UPDATE: "1", NO_UPDATE_NOTIFIER: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  try {
    const [code] = await once(child, "exit") as [number | null];
    return { code, output: output.replaceAll(String(port), "<port>") };
  } finally {
    await new Promise<void>(resolve => occupied.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}

describe("busy port", () => {
  it("prints one explanation and exits 1, without a stack trace", async () => {
    const { code, output } = await startOnBusyPort({});

    expect(code).toBe(1);
    expect(output).toContain("Port <port> is already in use");
    // The holder PID is a hint with a 1 s budget (startup-conflict tests cover
    // it); a loaded machine may run out of it. If it is named, it is this test.
    expect(output).toMatch(new RegExp(`already in use( by PID ${process.pid})? \\(EADDRINUSE\\)`));
    expect(output).toContain("cc-router stop");
    expect(output).not.toMatch(/^\s+at /m);
  }, 30_000);

  it("exits 0 under a service manager so it is not respawned forever", async () => {
    const { code, output } = await startOnBusyPort({ CC_ROUTER_SERVICE: "1" });

    expect(code).toBe(0);
    expect(output).toContain("already in use");
  }, 30_000);
});
