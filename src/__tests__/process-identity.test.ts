import { describe, expect, it } from "vitest";
import { isCcRouterProcess, readCommandLine, type ProcessIdentityDeps } from "../daemon/process-identity.js";

function deps(overrides: Partial<ProcessIdentityDeps> & { commands?: Record<string, string> } = {}) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const commands = overrides.commands ?? {};
  const base: ProcessIdentityDeps = {
    platform: "linux",
    run: async (file, args) => {
      calls.push({ file, args });
      const out = commands[file];
      if (out === undefined) throw new Error(`no ${file}`);
      return out;
    },
    readFile: () => { throw new Error("ENOENT"); },
    answersHealth: async () => false,
  };
  return { deps: { ...base, ...overrides }, calls };
}

describe("readCommandLine", () => {
  it("reads /proc on Linux without starting a process", async () => {
    const { deps: d, calls } = deps({
      platform: "linux",
      readFile: path => {
        expect(path).toBe("/proc/4242/cmdline");
        return "/usr/bin/node\0/usr/lib/node_modules/@timo972/cc-router/dist/cli/index.js\0start\0--foreground\0";
      },
    });

    expect(await readCommandLine(4242, d))
      .toBe("/usr/bin/node /usr/lib/node_modules/@timo972/cc-router/dist/cli/index.js start --foreground");
    expect(calls).toEqual([]);
  });

  it("asks ps on macOS with an argument array", async () => {
    const { deps: d, calls } = deps({ platform: "darwin", commands: { ps: "node /opt/cc-router/dist/cli/index.js start\n" } });

    expect(await readCommandLine(4242, d)).toBe("node /opt/cc-router/dist/cli/index.js start");
    expect(calls).toEqual([{ file: "ps", args: ["-o", "command=", "-p", "4242"] }]);
  });

  it("asks CIM through PowerShell on Windows with an argument array", async () => {
    const { deps: d, calls } = deps({
      platform: "win32",
      commands: { "powershell.exe": "\"C:\\Program Files\\nodejs\\node.exe\" C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js start --foreground\r\n" },
    });

    expect(await readCommandLine(4242, d)).toContain("@timo972\\cc-router");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe("powershell.exe");
    expect(calls[0]!.args.at(-1)).toBe("(Get-CimInstance Win32_Process -Filter 'ProcessId=4242').CommandLine");
  });

  it("returns null when the process cannot be inspected", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const { deps: d } = deps({ platform });
      expect(await readCommandLine(4242, d)).toBeNull();
    }
  });

  it("never builds a query from something that is not a PID", async () => {
    const { deps: d, calls } = deps({ platform: "win32", commands: { "powershell.exe": "x" } });

    expect(await readCommandLine(Number.NaN, d)).toBeNull();
    expect(await readCommandLine(-1, d)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("isCcRouterProcess", () => {
  it("accepts a PID whose proxy answers on the recorded port", async () => {
    const { deps: d, calls } = deps({ platform: "darwin", answersHealth: async port => port === 4100 });

    expect(await isCcRouterProcess(4242, 4100, d)).toBe(true);
    expect(calls).toEqual([]); // no process query needed
  });

  it("accepts a PID whose command line names cc-router while it is still starting", async () => {
    const { deps: d } = deps({ platform: "darwin", commands: { ps: "node /usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js start" } });

    expect(await isCcRouterProcess(4242, 4100, d)).toBe(true);
  });

  it("rejects a recycled PID that now belongs to another program", async () => {
    const { deps: d } = deps({ platform: "win32", commands: { "powershell.exe": "C:\\Windows\\system32\\svchost.exe -k netsvcs" } });

    expect(await isCcRouterProcess(4242, 4100, d)).toBe(false);
  });

  it("rejects a PID it cannot inspect", async () => {
    const { deps: d } = deps({ platform: "linux" });

    expect(await isCcRouterProcess(4242, undefined, d)).toBe(false);
  });
});
