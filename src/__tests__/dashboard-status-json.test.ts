import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerStatus } from "../cli/cmd-status.js";

const config = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const inkRender = vi.hoisted(() => vi.fn((_element: { props: Record<string, unknown> }) => ({
  waitUntilExit: () => Promise.resolve(),
})));

vi.mock("ink", async importOriginal => ({
  ...await importOriginal<typeof import("ink")>(),
  render: inkRender,
}));

vi.mock("../config/manager.js", async importOriginal => ({
  ...await importOriginal<typeof import("../config/manager.js")>(),
  readConfig: () => config.current,
}));
// Keep the real merge, but never read ~/.grok from a test.
vi.mock("../providers/xai/overview.js", async importOriginal => ({
  ...await importOriginal<typeof import("../providers/xai/overview.js")>(),
  loadGrokHealthSnapshotsWithSubscription: async () => [],
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Run `status --json` against a stubbed health body; collect what it printed. */
async function statusJson(body: unknown) {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json(body))));
  const errors: string[] = [];
  const logs: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  // `process.exit` is a `never`, so the stub throws to stop the action there.
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit:${code}`);
  }) as never);
  const program = new Command();
  registerStatus(program);
  const run = program.parseAsync(["status", "--json"], { from: "user" });
  return { run, errors, logs, exit };
}

describe("cc-router status --json", () => {
  it("reports a router that rejected the secret instead of one that is down", async () => {
    // A daemon started before `configure --generate-password` still holds the
    // old secret and answers the new one with only `{ status }`.
    config.current = { proxySecret: "new-secret" };
    const { run, errors, logs, exit } = await statusJson({ status: "ok" });
    await expect(run).rejects.toThrow("exit:1");
    const output = errors.join("\n");
    expect(output).toContain("http://localhost:3456 answered but rejected the secret");
    expect(output).toContain("cc-router stop --keep-config && cc-router start");
    expect(output).not.toContain("Cannot connect");
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs).toHaveLength(0);
  });

  it("points a client at client.remoteSecret", async () => {
    config.current = { client: { remoteUrl: "http://10.0.0.5:3456", remoteSecret: "wrong" } };
    const { run, errors } = await statusJson({ status: "ok" });
    await expect(run).rejects.toThrow("exit:1");
    expect(errors.join("\n")).toContain("http://10.0.0.5:3456 answered but rejected the secret");
    expect(errors.join("\n")).toContain("client.remoteSecret");
  });

  it("still prints the health JSON for an accepted secret", async () => {
    config.current = { proxySecret: "secret" };
    const { run, errors, logs } = await statusJson({ status: "ok", accounts: [] });
    await run;
    expect(errors).toHaveLength(0);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ status: "ok", accounts: [] });
  });
});

describe("cc-router status", () => {
  it.each([
    ["a client on a localhost tunnel", { client: { remoteUrl: "http://localhost:4000/", remoteSecret: "s" } }, "http://localhost:4000", true],
    ["the local router", { proxySecret: "s" }, "http://localhost:3456", false],
  ])("tells the dashboard whether the router is this machine's: %s", async (_name, current, baseUrl, clientMode) => {
    config.current = current;
    vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
    inkRender.mockClear();
    const program = new Command();
    registerStatus(program);
    await program.parseAsync(["status"], { from: "user" });
    expect(inkRender).toHaveBeenCalledTimes(1);
    expect(inkRender.mock.calls[0]![0].props).toMatchObject({ baseUrl, authToken: "s", clientMode });
  });
});
