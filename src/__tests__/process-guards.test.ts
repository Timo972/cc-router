import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { installProcessGuards } from "../proxy/process-guards.js";

describe("installProcessGuards", () => {
  it("logs an unhandled rejection instead of letting it end the process", () => {
    const proc = new EventEmitter();
    const log = vi.fn();
    installProcessGuards(proc, log);

    proc.emit("unhandledRejection", new TypeError("Cannot read properties of undefined (reading 'map')"), Promise.resolve());

    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("TypeError: Cannot read properties of undefined (reading 'map')");
  });

  it("describes a rejection reason that is not an Error", () => {
    const proc = new EventEmitter();
    const log = vi.fn();
    installProcessGuards(proc, log);

    proc.emit("unhandledRejection", "plain string reason", Promise.resolve());
    proc.emit("unhandledRejection", undefined, Promise.resolve());

    expect(log.mock.calls[0]![0]).toContain("plain string reason");
    expect(log.mock.calls[1]![0]).toContain("undefined");
  });

  it("installs its listener only once per process", () => {
    const proc = new EventEmitter();
    const log = vi.fn();
    installProcessGuards(proc, log);
    installProcessGuards(proc, log);

    expect(proc.listenerCount("unhandledRejection")).toBe(1);
  });

  it("leaves the real process alone until it is asked to guard it", () => {
    expect(process.listeners("unhandledRejection").some(listener => listener.name === "logUnhandledRejection")).toBe(false);
  });
});

/**
 * The CLI ends a failed start through an unhandled rejection. These run the
 * real entry point: a fixture that awaits startServer() at the top level exits
 * on a failure no matter what the guard does.
 */
describe("cc-router start --foreground with the process guard", () => {
  // Nothing may leave the machine. One rejection nobody handles, once the
  // proxy serves, stands in for a request handler that forgot a catch.
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { Server } from "node:net";
    // Windows has no SIGTERM to deliver, so the test asks for it by message.
    process.once("message", signal => process.emit(signal));
    process.channel.unref();
    globalThis.fetch = async () => { throw new Error("offline fixture"); };
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once("listening", () => {
        process.send({ port: this.address().port });
        setTimeout(() => { Promise.reject(new Error("fixture rejection while serving")); }, 50);
      });
      return listen.apply(this, args);
    };
  `)}`;

  async function withStart(
    options: { port: string; host?: string; config?: Record<string, unknown> },
    run: (child: ChildProcess, output: () => string, exited: Promise<unknown[]>, accountsPath: string) => Promise<void>,
  ): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), "cc-router-start-guard-"));
    mkdirSync(join(home, ".cc-router"));
    const accountsPath = join(home, ".cc-router", "accounts.json");
    const configPath = join(home, ".cc-router", "config.json");
    writeFileSync(accountsPath, JSON.stringify([{
      id: "fixture", provider: "anthropic_subscription",
      accessToken: "fixture-access-secret", refreshToken: "fixture-refresh-secret",
      expiresAt: Date.now() + 86_400_000, scopes: ["user:profile", "user:inference"],
    }]));
    writeFileSync(configPath, JSON.stringify(options.config ?? {}));
    const child = fork(
      fileURLToPath(new URL("../cli/index.ts", import.meta.url)),
      ["start", "--foreground", "--port", options.port],
      {
        execArgv: ["--import", "tsx", "--import", preload],
        env: {
          ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"),
          ACCOUNTS_PATH: accountsPath, CONFIG_PATH: configPath, USAGE_DIR: join(home, ".cc-router", "usage"),
          HOST: options.host, CC_ROUTER_TELEMETRY: "0", DO_NOT_TRACK: "1",
          CC_ROUTER_DAEMON: "0", CC_ROUTER_SERVICE: "0", CC_ROUTER_NO_AUTO_UPDATE: "1", NO_UPDATE_NOTIFIER: "1",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    let output = "";
    child.stdout?.on("data", chunk => { output += String(chunk); });
    child.stderr?.on("data", chunk => { output += String(chunk); });
    const exited = once(child, "exit");
    try {
      await run(child, () => output, exited, accountsPath);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      rmSync(home, { recursive: true, force: true });
    }
  }

  async function exitCodeOf(exited: Promise<unknown[]>): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const stillAlive = new Promise<string>(resolve => { timer = setTimeout(resolve, 20_000, "still alive"); });
    const outcome = await Promise.race([exited.then(([exitCode]) => exitCode), stillAlive]);
    clearTimeout(timer);
    return outcome;
  }

  async function waitForPort(child: ChildProcess, output: () => string, exited: Promise<unknown[]>): Promise<number> {
    const [{ port }] = await Promise.race([
      once(child, "message"),
      exited.then(() => { throw new Error(`start exited: ${output()}`); }),
    ]) as [{ port: number }];
    return port;
  }

  async function expectFailedStart(options: Parameters<typeof withStart>[0], code: string): Promise<void> {
    await withStart(options, async (_child, output, exited) => {
      expect(await exitCodeOf(exited), output()).toBe(1);
      expect(output()).toContain(code);
    });
  }

  it("exits 1 when the port is taken, instead of living on without serving", async () => {
    const occupied = createServer();
    occupied.listen(0, "127.0.0.1");
    await once(occupied, "listening");
    try {
      const { port } = occupied.address() as { port: number };
      await expectFailedStart({ port: String(port) }, "EADDRINUSE");
    } finally {
      await new Promise<void>(resolve => occupied.close(() => resolve()));
    }
  }, 40_000);

  it("exits 1 when HOST is not an address of this machine", async () => {
    // 192.0.2.1 is TEST-NET-1. A non-loopback HOST needs a secret to get as far as binding.
    await expectFailedStart(
      { port: "0", host: "192.0.2.1", config: { proxySecret: "fixture-router-secret" } },
      "EADDRNOTAVAIL",
    );
  }, 40_000);

  it("exits 1 when the port is not a valid port number", async () => {
    await expectFailedStart({ port: "70000", host: "127.0.0.1" }, "ERR_SOCKET_BAD_PORT");
  }, 40_000);

  it("keeps serving after an unhandled rejection once the start succeeded", async () => {
    await withStart({ port: "0", host: "127.0.0.1" }, async (child, output, exited) => {
      const port = await waitForPort(child, output, exited);
      await vi.waitFor(() => expect(output()).toContain("fixture rejection while serving"), { timeout: 10_000 });

      expect(output()).toContain("kept running");
      expect((await fetch(`http://127.0.0.1:${port}/cc-router/health`)).status).toBe(200);
      expect(child.exitCode).toBeNull();
    });
  }, 40_000);

  it("exits 1 when the shutdown cannot save the accounts, instead of living on half shut down", async () => {
    await withStart({ port: "0", host: "127.0.0.1" }, async (child, output, exited, accountsPath) => {
      await waitForPort(child, output, exited);
      await vi.waitFor(() => expect(output()).toContain("kept running"), { timeout: 10_000 });
      // Saving refuses to overwrite a file it cannot read.
      writeFileSync(accountsPath, "{ broken");
      child.send("SIGTERM");

      expect(await exitCodeOf(exited), output()).toBe(1);
      expect(output()).toContain("not valid JSON");
    });
  }, 40_000);
});
