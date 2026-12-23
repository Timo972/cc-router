import { describe, expect, it } from "vitest";
import { identifyProcess, isCcRouterProcess, isProxyCommandLine, readCommandLine, type ProcessIdentityDeps } from "../daemon/process-identity.js";
import { windowsPowerShell } from "../utils/windows-tools.js";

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
      commands: { [windowsPowerShell()]: "\"C:\\Program Files\\nodejs\\node.exe\" C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js start --foreground\r\n" },
    });

    expect(await readCommandLine(4242, d)).toContain("@timo972\\cc-router");
    expect(calls).toHaveLength(1);
    // By full path: a powershell.exe in the current directory must never run.
    expect(calls[0]!.file).toBe(windowsPowerShell());
    expect(calls[0]!.args.at(-1)).toBe("(Get-CimInstance Win32_Process -Filter 'ProcessId=4242').CommandLine");
  });

  it("returns null when the process cannot be inspected", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const { deps: d } = deps({ platform });
      expect(await readCommandLine(4242, d)).toBeNull();
    }
  });

  it("never builds a query from something that is not a PID", async () => {
    const { deps: d, calls } = deps({ platform: "win32", commands: { [windowsPowerShell()]: "x" } });

    expect(await readCommandLine(Number.NaN, d)).toBeNull();
    expect(await readCommandLine(-1, d)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("isProxyCommandLine", () => {
  it.each([
    ["npm global on Linux", "/usr/bin/node /usr/lib/node_modules/@timo972/cc-router/dist/cli/index.js start --foreground --port 3456"],
    ["the npm bin link a shell starts", "/usr/local/bin/node /usr/local/bin/cc-router start --foreground"],
    ["npm on Windows", "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js\" start --foreground"],
    ["the npm PowerShell shim with mixed separators", "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Users\\me\\AppData\\Roaming\\npm/node_modules/@timo972/cc-router/dist/cli/index.js\" start"],
    ["the pnpm store path", "node /home/me/.local/share/pnpm/global/5/.pnpm/@timo972+cc-router@0.13.1/node_modules/@timo972/cc-router/dist/cli/index.js start"],
    ["the Docker image", "node dist/cli/index.js start"],
    ["a dev run through tsx", "/usr/bin/node --require /repo/node_modules/tsx/dist/preflight.cjs --import file:///repo/node_modules/tsx/dist/loader.mjs src/cli/index.ts start --foreground"],
    // PM2 sets process.title to "node " + the script and drops the arguments.
    ["an npm install under PM2", "node /usr/lib/node_modules/@timo972/cc-router/dist/cli/index.js"],
    ["the npm bin link under PM2", "node /home/me/.nvm/versions/node/v22.11.0/bin/cc-router"],
    ["a checkout under PM2", "node /home/jane doe/cc-router/dist/cli/index.js"],
  ])("accepts %s", (_name, commandLine) => {
    expect(isProxyCommandLine(commandLine)).toBe(true);
  });

  it.each([
    ["the Ink dashboard", "node /usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js status"],
    ["another cc-router command", "node /usr/local/bin/cc-router accounts list"],
    ["tsserver inside a cc-router checkout", "node /home/me/cc-router/node_modules/typescript/lib/tsserver.js --serverMode partialSemantic --useInferredProjectPerProjectRoot"],
    ["the test runner in a checkout", "node /home/me/cc-router/node_modules/vitest/vitest.mjs run"],
    ["an unrelated program", "C:\\Windows\\system32\\svchost.exe -k netsvcs"],
    ["a cmd.exe wrapper around the shim", "C:\\WINDOWS\\system32\\cmd.exe /d /s /c \"\"C:\\Users\\me\\AppData\\Roaming\\npm\\cc-router.cmd\" start\""],
    ["a word that only contains start", "node /usr/local/bin/cc-router restarter"],
    ["another project under PM2", "node /srv/shop/dist/cli/index.js"],
    ["PM2's wrapper on Windows, which names no script", "\"C:\\Program Files\\nodejs\\node.exe\" C:\\npm\\node_modules\\pm2\\lib\\ProcessContainerFork.js start"],
    ["an editor with the entry file open", "vim /home/me/cc-router/dist/cli/index.js"],
    ["a project folder that only ends in cc-router", "node /home/me/not-cc-router/dist/cli/index.js"],
  ])("rejects %s", (_name, commandLine) => {
    expect(isProxyCommandLine(commandLine)).toBe(false);
  });
});

describe("identifyProcess", () => {
  it("tells a process it cannot inspect from one that is another program", async () => {
    const program = (line: string) => deps({ platform: "darwin", commands: { ps: line } }).deps;

    expect(await identifyProcess(4242, program("node /x/cc-router/dist/cli/index.js start"))).toBe("cc-router");
    expect(await identifyProcess(4242, program("/usr/sbin/cupsd -l"))).toBe("other");
    expect(await identifyProcess(4242, deps({ platform: "darwin" }).deps)).toBe("unknown");
  });
});

describe("isCcRouterProcess", () => {
  it("accepts a PID whose command line is this CLI's entry running start", async () => {
    const { deps: d } = deps({ platform: "darwin", commands: { ps: "node /usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js start" } });

    expect(await isCcRouterProcess(4242, d)).toBe(true);
  });

  it("rejects a recycled PID that now belongs to another program", async () => {
    const { deps: d } = deps({ platform: "win32", commands: { [windowsPowerShell()]: "C:\\Windows\\system32\\svchost.exe -k netsvcs" } });

    expect(await isCcRouterProcess(4242, d)).toBe(false);
  });

  it("rejects a recycled PID that went to a cc-router dashboard", async () => {
    // A lock that named this PID used to block every start until deleted by hand.
    const { deps: d } = deps({ platform: "linux", readFile: () => "node\0/usr/lib/node_modules/@timo972/cc-router/dist/cli/index.js\0status\0" });

    expect(await isCcRouterProcess(4242, d)).toBe(false);
  });

  it("rejects a PID it cannot inspect", async () => {
    const { deps: d } = deps({ platform: "linux" });

    expect(await isCcRouterProcess(4242, d)).toBe(false);
  });
});
