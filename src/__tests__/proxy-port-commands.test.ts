import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `start --port 4100` used to be forgotten: stop, status and the accounts
 * commands all probed the default port, printed "Proxy is not running." or
 * wrote accounts to disk behind the running proxy's back. They now ask
 * `resolveProxyPort()`, which reads the port the running proxy recorded.
 */
const mocks = vi.hoisted(() => ({
  resolveProxyPort: vi.fn(() => 4100),
  isProxyRunning: vi.fn(async (_port?: number) => true),
  stopDaemon: vi.fn(async (_port?: number): Promise<string> => "stopped"),
  stopServiceJob: vi.fn(async () => {}),
}));

vi.mock("../daemon/proxy-port.js", () => ({ resolveProxyPort: mocks.resolveProxyPort }));
vi.mock("../daemon/pid.js", () => ({ isProxyRunning: mocks.isProxyRunning }));
vi.mock("../daemon/launcher.js", () => ({
  stopDaemon: mocks.stopDaemon,
  manualStopHint: (port: number) => `hint ${port}`,
}));
vi.mock("../daemon/service.js", () => ({
  isServiceInstalled: () => false,
  uninstallService: async () => {},
  stopServiceJob: mocks.stopServiceJob,
}));
vi.mock("../utils/claude-config.js", () => ({
  readClaudeProxySettings: () => ({}),
  removeClaudeSettings: () => {},
}));
vi.mock("../utils/codex-config.js", () => ({
  readCodexRouterConfig: () => ({ configured: false, path: "" }),
  removeCodexRouterConfig: () => {},
}));
vi.mock("../config/manager.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../config/manager.js")>()),
  readConfig: () => ({ proxySecret: "router-secret" }),
  writeConfig: () => {},
}));

const { registerStop } = await import("../cli/cmd-stop.js");
const { tryRemoveAccountFromRunningProxy, tryAddAccountToRunningProxy, isAccountApiReachable } =
  await import("../cli/cmd-accounts.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveProxyPort.mockReturnValue(4100);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("commands follow the running proxy's port", () => {
  it("stop checks and stops the proxy on its recorded port", async () => {
    const program = new Command();
    registerStop(program);

    await program.parseAsync(["stop", "--keep-config"], { from: "user" });

    expect(mocks.isProxyRunning).toHaveBeenCalledWith(4100);
    expect(mocks.stopDaemon).toHaveBeenCalledWith(4100);
  });

  /** The output of `stop` when stopDaemon ends with `result`. */
  async function stopOutput(result: string): Promise<string> {
    mocks.stopDaemon.mockResolvedValueOnce(result);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((line?: unknown) => { lines.push(String(line)); });
    const program = new Command();
    registerStop(program);
    await program.parseAsync(["stop", "--keep-config"], { from: "user" });
    return lines.join("\n");
  }

  it("stops a proxy that does not answer, instead of saying that none runs", async () => {
    // Hung, or on a LAN address: `start` still refuses because of its lock,
    // and sends the user to `stop`.
    mocks.isProxyRunning.mockResolvedValueOnce(false);

    expect(await stopOutput("stopped")).toContain("✓ Proxy process stopped");
    expect(mocks.stopDaemon).toHaveBeenCalledWith(4100);
  });

  it("says that nothing runs only when nothing was found and nothing answers", async () => {
    mocks.isProxyRunning.mockResolvedValueOnce(false);
    expect(await stopOutput("not-found")).toContain("Proxy is not running.");

    expect(await stopOutput("not-found")).toContain("hint 4100"); // it answers, but was not identified
    mocks.isProxyRunning.mockResolvedValueOnce(false);
    expect(await stopOutput("failed")).toContain("hint 4100");
  });

  it("keeps the service manager from restarting a proxy it had to kill", async () => {
    expect(await stopOutput("killed")).toContain("was killed");
    expect(mocks.stopServiceJob).toHaveBeenCalledTimes(1);

    await stopOutput("stopped");
    expect(mocks.stopServiceJob).toHaveBeenCalledTimes(1);
  });

  it("explains a refused shutdown instead of offering to kill the listener", async () => {
    // A compose stack on the host: the listener is Docker's port forwarder.
    const text = await stopOutput("refused");
    expect(text).toContain("refused a shutdown from this machine");
    expect(text).toContain("docker compose stop cc-router");
    expect(text).not.toContain("hint 4100");
  });

  it("accounts talk to the proxy on its recorded port", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));

    await tryRemoveAccountFromRunningProxy("a", { fetch });
    await tryAddAccountToRunningProxy({ id: "b" } as never, { fetch });
    await isAccountApiReachable({ fetch });

    const urls = fetch.mock.calls.map(call => String((call as unknown[])[0]));
    expect(urls).toEqual([
      "http://localhost:4100/cc-router/accounts/a",
      "http://localhost:4100/cc-router/accounts",
      "http://localhost:4100/cc-router/accounts",
    ]);
  });
});
