import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../utils/platform.js";
import { windowsSystemTool } from "../utils/windows-tools.js";

/**
 * The interceptor manager runs mitmdump, OS services and certificate tools.
 * Every process call is faked here and HOME points at a temporary directory,
 * so nothing touches the real ~/.cc-router, services, registry or trust store.
 */

const state = vi.hoisted(() => ({
  platform: "linux" as Platform,
  calls: [] as Array<{ cmd: string; args: string[] }>,
  respond: (_cmd: string, _args: string[]): { stdout: string; stderr: string } | Error => ({ stdout: "", stderr: "" }),
  /** What the synchronous `reg query` prints. */
  query: (): string => "",
}));

vi.mock("../utils/platform.js", () => ({
  detectPlatform: () => state.platform,
  isWindows: () => state.platform === "windows",
  isMacos: () => state.platform === "macos",
}));

vi.mock("child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("child_process")>();
  const execFile = (cmd: string, args: string[], ...rest: unknown[]) => {
    const callback = rest.find(arg => typeof arg === "function") as (error: Error | null, result?: unknown) => void;
    state.calls.push({ cmd, args });
    const result = state.respond(cmd, args);
    queueMicrotask(() => result instanceof Error ? callback(result) : callback(null, result));
  };
  const execFileSync = (cmd: string, args: string[]) => {
    state.calls.push({ cmd, args });
    return state.query();
  };
  const spawn = () => { throw new Error("spawn is not expected in these tests"); };
  return { ...actual, default: { ...actual, execFile, execFileSync, spawn }, execFile, execFileSync, spawn };
});

// The suite fakes child_process; the Python probe below needs the real one.
const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shippedAddon = join(repoRoot, "src", "interceptor", "addon.py");
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home: string;
let manager: typeof import("../interceptor/mitmproxy-manager.js");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "cc-router-interceptor-"));
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows; the module
  // derives every path from it on import.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  manager = await import("../interceptor/mitmproxy-manager.js");
});

afterAll(() => {
  process.env.HOME = savedEnv.HOME;
  process.env.USERPROFILE = savedEnv.USERPROFILE;
  if (savedEnv.HOME === undefined) delete process.env.HOME;
  if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  state.calls = [];
  state.respond = () => ({ stdout: "", stderr: "" });
  state.query = () => "";
  rmSync(join(home, ".cc-router"), { recursive: true, force: true });
});

// Windows tools run from System32 by full path: by bare name the current
// directory is searched before PATH.
const REG = windowsSystemTool("reg.exe");
const CERTUTIL = windowsSystemTool("certutil.exe");
const WHERE = windowsSystemTool("where.exe");

const addonPath = () => join(home, ".cc-router", "interceptor", "addon.py");
const pidPath = () => join(home, ".cc-router", "interceptor", "mitmdump.pid");

describe("writeAddonScript", () => {
  it("writes the shipped addon.py with the target and secret embedded", () => {
    manager.writeAddonScript("http://localhost:4567", "s3cret");
    const expected = readFileSync(shippedAddon, "utf-8")
      .replace('os.environ.get("CC_ROUTER_TARGET", "http://localhost:3456")', '"http://localhost:4567"')
      .replace('os.environ.get("CC_ROUTER_SECRET", "")', '"s3cret"');
    expect(readFileSync(addonPath(), "utf-8")).toBe(expected);
  });

  it("embeds a secret and target holding `$` replacement patterns literally", () => {
    // String.prototype.replace reads $&, $`, $' and $$ in a replacement string.
    const secret = "a$&b$$c$'d$`e";
    const target = "http://localhost:4567/$&$'";
    manager.writeAddonScript(target, secret);
    const written = readFileSync(addonPath(), "utf-8");
    expect(written).toContain(`_target_raw = ${JSON.stringify(target)}.strip()\n`);
    expect(written).toContain(`_secret = ${JSON.stringify(secret)}.strip()\n`);
    // Only the two values changed: the rest of the template is untouched.
    expect(written.length).toBe(
      readFileSync(shippedAddon, "utf-8").length
        + JSON.stringify(target).length - 'os.environ.get("CC_ROUTER_TARGET", "http://localhost:3456")'.length
        + JSON.stringify(secret).length - 'os.environ.get("CC_ROUTER_SECRET", "")'.length,
    );
  });

  it.runIf(process.platform !== "win32")("keeps the addon (which holds the secret) owner-only", () => {
    mkdirSync(dirname(addonPath()), { recursive: true });
    writeFileSync(addonPath(), "old", { mode: 0o644 });
    chmodSync(addonPath(), 0o644);
    manager.writeAddonScript("http://localhost:3456", "s3cret");
    expect(statSync(addonPath()).mode & 0o777).toBe(0o600);
  });
});

describe("refreshInstalledAddon", () => {
  const client = { remoteUrl: "http://localhost:4567", desktopEnabled: true };

  function writeOldAddon(): void {
    mkdirSync(dirname(addonPath()), { recursive: true });
    writeFileSync(addonPath(), "# addon.py of an older version\n");
  }

  it("replaces an addon an older version wrote", () => {
    writeOldAddon();
    manager.refreshInstalledAddon({ ...client, remoteSecret: "s3cret" });
    const refreshed = readFileSync(addonPath(), "utf-8");
    manager.writeAddonScript(client.remoteUrl, "s3cret");
    expect(refreshed).toBe(readFileSync(addonPath(), "utf-8"));
    expect(refreshed).toContain("x-cc-router-interceptor");
  });

  it("does not touch an addon that is current, so mitmdump does not reload it", () => {
    manager.writeAddonScript(client.remoteUrl);
    const past = new Date("2026-01-01T00:00:00Z");
    utimesSync(addonPath(), past, past);
    manager.refreshInstalledAddon(client);
    expect(statSync(addonPath()).mtimeMs).toBe(past.getTime());
  });

  it("installs nothing where Desktop interception is not set up", () => {
    manager.refreshInstalledAddon(client);
    expect(existsSync(addonPath())).toBe(false);
    writeOldAddon();
    manager.refreshInstalledAddon(undefined);
    manager.refreshInstalledAddon({ ...client, desktopEnabled: false });
    expect(readFileSync(addonPath(), "utf-8")).toBe("# addon.py of an older version\n");
  });

  it("reports a failure instead of stopping the proxy start", () => {
    mkdirSync(addonPath(), { recursive: true }); // a directory: reading it fails
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      manager.refreshInstalledAddon(client);
      expect(warn.mock.calls.flat().join("\n")).toMatch(/Could not update.*start-desktop/s);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("resolveAddonSourcePath", () => {
  it("finds addon.py next to the module when running from src/", () => {
    expect(manager.resolveAddonSourcePath(join(repoRoot, "src", "interceptor"))).toBe(shippedAddon);
  });

  it("finds the shipped src/interceptor/addon.py when running from dist/", () => {
    // tsc never copies .py files, so dist/interceptor has no addon.py.
    expect(manager.resolveAddonSourcePath(join(repoRoot, "dist", "interceptor"))).toBe(shippedAddon);
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as { files: string[] };
    expect(pkg.files).toContain("dist/");
    expect(pkg.files).toContain("src/interceptor/addon.py");
  });

  it("fails loudly instead of writing a stale copy when the addon is missing", () => {
    const empty = mkdtempSync(join(tmpdir(), "cc-router-no-addon-"));
    try {
      expect(() => manager.resolveAddonSourcePath(join(empty, "dist", "interceptor"))).toThrow(/addon/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("installInterceptorService", () => {
  const target = "http://localhost:3456";
  const secret = "cc-rtr-service-secret";

  it("macOS: the LaunchAgent plist does not carry the secret", async () => {
    state.platform = "macos";
    state.respond = cmd => cmd === "which" ? { stdout: "/opt/homebrew/bin/mitmdump\n", stderr: "" } : { stdout: "", stderr: "" };
    await manager.installInterceptorService(target, secret);
    const plist = readFileSync(join(home, "Library", "LaunchAgents", "com.cc-router.interceptor.plist"), "utf-8");
    expect(plist).toContain("<string>/opt/homebrew/bin/mitmdump</string>");
    expect(plist).toContain(`<string>${target}</string>`);
    expect(plist).not.toContain(secret);
    expect(plist).not.toContain("CC_ROUTER_SECRET");
    expect(readFileSync(addonPath(), "utf-8")).toContain(secret);
  });

  it("Linux: the systemd user unit does not carry the secret", async () => {
    state.platform = "linux";
    state.respond = cmd => cmd === "which" ? { stdout: "/usr/bin/mitmdump\n", stderr: "" } : { stdout: "", stderr: "" };
    await manager.installInterceptorService(target, secret);
    const unit = readFileSync(join(home, ".config", "systemd", "user", "cc-router-interceptor.service"), "utf-8");
    expect(unit).toContain(`Environment="CC_ROUTER_TARGET=${target}"\n`);
    expect(unit).not.toContain(secret);
    expect(unit).not.toContain("CC_ROUTER_SECRET");
    expect(readFileSync(addonPath(), "utf-8")).toContain(secret);
  });

  it("Windows: the Run value has no secret and no trailing space in CC_ROUTER_TARGET", async () => {
    state.platform = "windows";
    // `where` lists every match, CRLF-terminated.
    state.respond = cmd => cmd === WHERE
      ? { stdout: "C:\\Tools\\mitmdump.exe\r\nC:\\Other\\mitmdump.exe\r\n", stderr: "" }
      : { stdout: "", stderr: "" };
    await manager.installInterceptorService(target, secret);
    const reg = state.calls.find(call => call.cmd === REG && call.args[0] === "add");
    expect(reg).toBeDefined();
    const value = reg!.args[reg!.args.indexOf("/d") + 1]!;
    expect(value).toBe(
      `cmd /c "set CC_ROUTER_TARGET=${target}&& "C:\\Tools\\mitmdump.exe" --mode local:Claude.exe ` +
      `-s "${addonPath()}" --set connection_strategy=lazy --quiet"`,
    );
    expect(value).not.toContain(secret);
  });

  it.runIf(process.platform === "win32")("Windows: cmd.exe hands the exact target to the process", async () => {
    // Run the Run value the way Windows does at login, with a probe script in
    // place of mitmdump that prints what it got.
    const dir = mkdtempSync(join(tmpdir(), "cc-router-runvalue-"));
    try {
      const probe = join(dir, "probe.cmd");
      writeFileSync(probe, "@echo [%CC_ROUTER_TARGET%]\r\n");
      state.platform = "windows";
      state.respond = cmd => cmd === WHERE ? { stdout: `${probe}\r\n`, stderr: "" } : { stdout: "", stderr: "" };
      await manager.installInterceptorService(target, secret);
      const reg = state.calls.find(call => call.cmd === REG && call.args[0] === "add")!;
      const value = reg.args[reg.args.indexOf("/d") + 1]!;
      expect(value.startsWith("cmd /c ")).toBe(true);
      const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const env = { ...process.env, CC_ROUTER_TARGET: undefined };
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile("cmd.exe", ["/c", value.slice("cmd /c ".length)], { env, windowsVerbatimArguments: true }, (error, out) => {
          if (error) reject(error); else resolve(String(out));
        });
      });
      expect(stdout.trim()).toBe(`[${target}]`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Windows: checks and removes the Run value with reg.exe from System32", async () => {
    state.platform = "windows";
    expect(manager.isInterceptorServiceInstalled()).toBe(true);
    await manager.uninstallInterceptorService();
    expect(state.calls.map(call => [call.cmd, call.args[0]])).toEqual([
      [REG, "query"],
      [REG, "delete"],
    ]);
  });
});

describe("interceptorServiceHoldsSecret", () => {
  const plist = () => join(home, "Library", "LaunchAgents", "com.cc-router.interceptor.plist");
  const unit = () => join(home, ".config", "systemd", "user", "cc-router-interceptor.service");

  afterEach(() => {
    for (const file of [plist(), unit()]) rmSync(file, { force: true });
  });

  it.each([
    ["macos", plist, "<key>CC_ROUTER_SECRET</key>\n<string>old-secret</string>\n"],
    ["linux", unit, "Environment=CC_ROUTER_SECRET=old-secret\n"],
  ] as const)("%s: finds the entry an older version wrote, and reinstalling removes the secret", async (platform, file, definition) => {
    state.platform = platform;
    rmSync(file(), { force: true });
    expect(manager.interceptorServiceHoldsSecret()).toBe(false);
    mkdirSync(dirname(file()), { recursive: true });
    writeFileSync(file(), definition);
    expect(manager.interceptorServiceHoldsSecret()).toBe(true);
    await manager.installInterceptorService("http://localhost:3456", "new-secret");
    expect(manager.interceptorServiceHoldsSecret()).toBe(false);
    expect(readFileSync(file(), "utf-8")).not.toMatch(/old-secret|new-secret/);
  });

  it("Windows: reads the Run value with reg.exe", () => {
    state.platform = "windows";
    state.query = () => '    CC-Router-Interceptor    REG_SZ    cmd /c "set CC_ROUTER_TARGET=http://localhost:3456 && set CC_ROUTER_SECRET=old && ...';
    expect(manager.interceptorServiceHoldsSecret()).toBe(true);
    state.query = () => '    CC-Router-Interceptor    REG_SZ    cmd /c "set CC_ROUTER_TARGET=http://localhost:3456&& ...';
    expect(manager.interceptorServiceHoldsSecret()).toBe(false);
    state.query = () => { throw new Error("exit 1"); }; // no such value
    expect(manager.interceptorServiceHoldsSecret()).toBe(false);
    expect(state.calls.map(call => [call.cmd, call.args[0]])).toEqual([[REG, "query"], [REG, "query"], [REG, "query"]]);
  });
});

describe("installInterceptorService with unusual paths", () => {
  // A home with a space, `&` and `%`, a mitmdump path with a space and `$`,
  // and a PATH with all of them plus `<`.
  const target = "http://localhost:3456";
  const mitmdump = "/opt/my tools & co/$mitm/mitmdump";
  const odd = { PATH: "/mnt/c/Program Files/x&y:/opt/<odd>%h/bin:/usr/bin" };
  let oddHome: string;
  let oddManager: typeof manager;
  let quoting: typeof import("../utils/service-quoting.js");
  const savedPath = process.env.PATH;

  beforeAll(async () => {
    oddHome = mkdtempSync(join(tmpdir(), "cc router & 100%-"));
    process.env.HOME = oddHome;
    process.env.USERPROFILE = oddHome;
    vi.resetModules();
    oddManager = await import("../interceptor/mitmproxy-manager.js");
    quoting = await import("../utils/service-quoting.js");
  });

  afterAll(() => {
    process.env.PATH = savedPath;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    rmSync(oddHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.env.PATH = odd.PATH;
    state.respond = cmd => cmd === "which" ? { stdout: `${mitmdump}\n`, stderr: "" } : { stdout: "", stderr: "" };
  });

  const addon = () => join(oddHome, ".cc-router", "interceptor", "addon.py");
  const log = () => join(oddHome, ".cc-router", "interceptor", "mitmdump.log");

  it("macOS: every plist string is XML-escaped", async () => {
    state.platform = "macos";
    try {
      await oddManager.installInterceptorService(target);
    } finally {
      process.env.PATH = savedPath;
    }
    const plist = readFileSync(join(oddHome, "Library", "LaunchAgents", "com.cc-router.interceptor.plist"), "utf-8");
    expect(plist).toContain("<string>/opt/my tools &amp; co/$mitm/mitmdump</string>");
    expect(plist).toContain("<string>/mnt/c/Program Files/x&amp;y:/opt/&lt;odd&gt;%h/bin:/usr/bin</string>");
    expect(plist).toContain(`<string>${quoting.xmlEscape(addon())}</string>`);
    expect(plist).toContain(`<string>${quoting.xmlEscape(log())}</string>`);
    expect(plist).toContain(`<string>${quoting.xmlEscape(oddHome)}</string>`);
    // No bare `&`, and `<` only opens tags.
    expect(plist).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
    expect(plist).not.toMatch(/<(?![?!/a-zA-Z])/);
    expect(plist).not.toContain("<odd>");
  });

  it("Linux: ExecStart words and Environment assignments are quoted for systemd", async () => {
    state.platform = "linux";
    try {
      await oddManager.installInterceptorService(target);
    } finally {
      process.env.PATH = savedPath;
    }
    const unit = readFileSync(join(oddHome, ".config", "systemd", "user", "cc-router-interceptor.service"), "utf-8");
    const lines = unit.split("\n");
    expect(lines).toContain(
      'ExecStart="/opt/my tools & co/$$mitm/mitmdump" "--mode" "local:claude" '
      + `"-s" ${quoting.systemdQuote(addon(), true)} "--set" "connection_strategy=lazy" "--quiet"`,
    );
    expect(lines).toContain('Environment="PATH=/mnt/c/Program Files/x&y:/opt/<odd>%%h/bin:/usr/bin"');
    expect(lines).toContain(`Environment="CC_ROUTER_TARGET=${target}"`);
    // The home's `%` reaches systemd doubled, never as a specifier.
    expect(unit).not.toMatch(/(^|[^%])%(?!%)/m);
  });
});

describe("lookupProcessCommand", () => {
  it("Windows: reads the image name from tasklist CSV output", async () => {
    const calls: Array<[string, string[]]> = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push([cmd, args]);
      return { stdout: '"mitmdump.exe","4242","Console","1","45,120 K"\r\n', stderr: "" };
    };
    expect(await manager.lookupProcessCommand(4242, "windows", run)).toBe("mitmdump.exe");
    expect(calls).toEqual([[windowsSystemTool("tasklist.exe"), ["/FI", "PID eq 4242", "/FO", "CSV", "/NH"]]]);
  });

  it("Windows: no matching task reads as no process, in any language", async () => {
    const run = async () => ({ stdout: "INFO: No tasks are running which match the specified criteria.\r\n", stderr: "" });
    expect(await manager.lookupProcessCommand(4242, "windows", run)).toBeNull();
  });

  it.each(["macos", "linux"] as const)("%s: reads name and command line from ps", async platform => {
    const calls: Array<[string, string[]]> = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push([cmd, args]);
      return { stdout: "Python /opt/homebrew/bin/mitmdump --mode local:Claude\n", stderr: "" };
    };
    expect(await manager.lookupProcessCommand(4242, platform, run)).toBe("Python /opt/homebrew/bin/mitmdump --mode local:Claude");
    expect(calls).toEqual([["ps", ["-ww", "-p", "4242", "-o", "comm=", "-o", "args="]]]);
  });

  it("a failing lookup (ps exits 1 for an unknown PID) reads as no process", async () => {
    const run = async () => { throw new Error("exit 1"); };
    expect(await manager.lookupProcessCommand(4242, "linux", run)).toBeNull();
    expect(await manager.lookupProcessCommand(4242, "windows", run)).toBeNull();
  });
});

describe("stopInterceptor", () => {
  // Never a live PID (int32 max, rounded to Windows' multiple of 4), so not
  // even the pre-fix code that signalled blindly could reach a real process.
  const PID = 2_147_483_644;

  function writePidFile(pid: number): void {
    mkdirSync(dirname(pidPath()), { recursive: true });
    writeFileSync(pidPath(), String(pid));
  }

  it("stops a PID that is mitmdump", async () => {
    writePidFile(PID);
    const killed: number[] = [];
    await manager.stopInterceptor({ lookupProcess: async () => "mitmdump.exe", kill: pid => { killed.push(pid); } });
    expect(killed).toEqual([PID]);
    expect(existsSync(pidPath())).toBe(false);
  });

  it.each([
    ["another program reusing the PID", "chrome.exe"],
    ["no process at all", null],
  ])("leaves %s alone and drops the stale PID file", async (_label, command) => {
    writePidFile(PID);
    const killed: number[] = [];
    await manager.stopInterceptor({ lookupProcess: async () => command, kill: pid => { killed.push(pid); } });
    expect(killed).toEqual([]);
    expect(existsSync(pidPath())).toBe(false);
  });

  it("does nothing without a PID file", async () => {
    const lookupProcess = vi.fn(async () => "mitmdump");
    await manager.stopInterceptor({ lookupProcess, kill: () => { throw new Error("must not kill"); } });
    expect(lookupProcess).not.toHaveBeenCalled();
  });

  it.each([
    ["mitmdump.exe", true],
    ["MITMDUMP.EXE", true],
    ["/usr/bin/python3 /home/u/.local/bin/mitmdump --mode local:claude", true],
    ["mitmproxy", true],
    ["chrome.exe", false],
    ["", false],
  ])("isMitmproxyProcess(%j) is %s", (command, expected) => {
    expect(manager.isMitmproxyProcess(command)).toBe(expected);
  });
});

describe("CA certificate trust", () => {
  function writeCa(): string {
    const ca = join(home, ".mitmproxy", "mitmproxy-ca-cert.pem");
    mkdirSync(dirname(ca), { recursive: true });
    writeFileSync(ca, "-----BEGIN CERTIFICATE-----\n");
    return ca;
  }

  it("Windows: installs into the current user's Root store, which needs no admin", async () => {
    state.platform = "windows";
    const ca = writeCa();
    expect(await manager.installCaCert()).toBe(true);
    expect(state.calls).toEqual([{ cmd: CERTUTIL, args: ["-user", "-addstore", "root", ca] }]);
  });

  it("Windows: removes from the current user's Root store, then best-effort from the legacy machine store", async () => {
    state.platform = "windows";
    expect(await manager.removeCaCert()).toBe(true);
    expect(state.calls).toEqual([
      { cmd: CERTUTIL, args: ["-user", "-delstore", "root", "mitmproxy"] },
      { cmd: CERTUTIL, args: ["-delstore", "root", "mitmproxy"] },
    ]);
  });

  it("Windows: removal succeeds when only the legacy machine-store copy was there", async () => {
    state.platform = "windows";
    state.respond = (_cmd, args) => args[0] === "-user" ? new Error("CRYPT_E_NOT_FOUND") : { stdout: "", stderr: "" };
    expect(await manager.removeCaCert()).toBe(true);
  });

  it("Windows: removal reports failure when neither store had it", async () => {
    state.platform = "windows";
    state.respond = () => new Error("CRYPT_E_NOT_FOUND");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await manager.removeCaCert()).toBe(false);
    error.mockRestore();
  });

  it("macOS and Linux keep the machine-wide trust store", async () => {
    const ca = writeCa();
    state.platform = "macos";
    await manager.installCaCert();
    state.platform = "linux";
    await manager.installCaCert();
    expect(state.calls).toEqual([
      { cmd: "sudo", args: ["security", "add-trusted-cert", "-d", "-r", "trustRoot", "-k", "/Library/Keychains/System.keychain", ca] },
      { cmd: "sudo", args: ["cp", ca, join("/usr/local/share/ca-certificates", "mitmproxy.crt")] },
      { cmd: "sudo", args: ["update-ca-certificates"] },
    ]);
  });

  it("describes what trusting the CA asks of the user on each platform", () => {
    state.platform = "windows";
    expect(manager.caTrustPrivilegeNote()).toMatch(/no admin rights/);
    state.platform = "macos";
    expect(manager.caTrustPrivilegeNote()).toMatch(/admin password/);
    state.platform = "linux";
    expect(manager.caTrustPrivilegeNote()).toMatch(/admin password/);
  });

  it("prints the same manual install command that installCaCert runs", () => {
    state.platform = "windows";
    expect(manager.manualCaInstallCommand()).toEqual([
      'certutil -user -addstore root "%USERPROFILE%\\.mitmproxy\\mitmproxy-ca-cert.pem"',
    ]);
    state.platform = "macos";
    expect(manager.manualCaInstallCommand().join(" ")).toContain(
      "sudo security add-trusted-cert -d -r trustRoot",
    );
    state.platform = "linux";
    expect(manager.manualCaInstallCommand()).toEqual([
      "sudo cp ~/.mitmproxy/mitmproxy-ca-cert.pem /usr/local/share/ca-certificates/mitmproxy.crt",
      "sudo update-ca-certificates",
    ]);
  });
});

/** A real Python 3 on PATH, or null (the addon tests are skipped then). */
function findPython(): string | null {
  for (const candidate of ["python3", "python"]) {
    try {
      const out = execFileSync(candidate, ["--version"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
      if (/^Python 3\./.test(out.trim())) return candidate;
    } catch { /* try the next one */ }
  }
  return null;
}

const python = findPython();

describe.runIf(python)("addon.py under Python (mitmproxy stubbed)", () => {
  const driver = String.raw`
import json, runpy, sys, types
http = types.ModuleType("mitmproxy.http")
http.HTTPFlow = object
mitmproxy = types.ModuleType("mitmproxy")
mitmproxy.http = http
sys.modules["mitmproxy"] = mitmproxy
sys.modules["mitmproxy.http"] = http
addon = runpy.run_path(sys.argv[1])
class Request:
    def __init__(self):
        self.pretty_host = "api.anthropic.com"
        self.host = "api.anthropic.com"
        self.port = 443
        self.scheme = "https"
        self.path = "/v1/messages"
        self.headers = {}
class Flow:
    def __init__(self):
        self.request = Request()
flow = Flow()
for key, value in json.loads(sys.argv[2]).items():
    setattr(flow.request, key, value)
addon["request"](flow)
r = flow.request
print(json.dumps({"scheme": r.scheme, "host": r.host, "port": r.port, "headers": r.headers}))
`;

  function runAddon(addonFile: string, env: Record<string, string>, request: Record<string, unknown> = {}): { scheme: string; host: string; port: number; headers: Record<string, string> } {
    const dir = mkdtempSync(join(tmpdir(), "cc-router-addon-driver-"));
    try {
      const driverPath = join(dir, "driver.py");
      writeFileSync(driverPath, driver);
      const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
      for (const key of ["CC_ROUTER_TARGET", "CC_ROUTER_SECRET"]) if (!(key in env)) delete childEnv[key];
      const out = execFileSync(python!, ["-I", driverPath, addonFile, JSON.stringify(request)], { encoding: "utf-8", env: childEnv, timeout: 20_000 });
      return JSON.parse(out);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("ignores the trailing space cmd.exe stores in `set VAR=value && ...`", () => {
    const result = runAddon(shippedAddon, { CC_ROUTER_TARGET: "http://localhost:3456 ", CC_ROUTER_SECRET: "s3cret " });
    expect(result).toEqual({
      scheme: "http", host: "localhost", port: 3456,
      headers: { host: "localhost:3456", "x-api-key": "s3cret" },
    });
  });

  it("brackets an IPv6 target in the Host header so cc-router's Host check accepts it", () => {
    const result = runAddon(shippedAddon, { CC_ROUTER_TARGET: "http://[::1]:3456" });
    expect(result.host).toBe("::1");
    expect(result.headers.host).toBe("[::1]:3456");
  });

  it("runs from the written addon without any environment, using the embedded values", () => {
    manager.writeAddonScript("http://127.0.0.1:4567", "embedded-secret");
    const result = runAddon(addonPath(), {});
    expect(result.headers).toEqual({ host: "127.0.0.1:4567", "x-api-key": "embedded-secret" });
  });

  it("keeps an embedded secret with `$` patterns and quotes exact and the Python valid", () => {
    const secret = "a$&b$$c$'d$`e\"f\\g";
    manager.writeAddonScript("http://127.0.0.1:4567", secret);
    const result = runAddon(addonPath(), {});
    expect(result.headers).toEqual({ host: "127.0.0.1:4567", "x-api-key": secret });
  });

  it("does not let the secret of an old auto-start entry win over the configured one", () => {
    const stale = { CC_ROUTER_TARGET: "http://localhost:9999 ", CC_ROUTER_SECRET: "old-secret " };
    manager.writeAddonScript("http://127.0.0.1:4567", "new-secret");
    expect(runAddon(addonPath(), stale).headers).toEqual({ host: "127.0.0.1:4567", "x-api-key": "new-secret" });
    // The secret was removed: nothing to authenticate with any more.
    manager.writeAddonScript("http://127.0.0.1:4567");
    expect(runAddon(addonPath(), stale).headers).toEqual({ host: "127.0.0.1:4567" });
  });

  it("vouches for browser headers on requests it redirects, and only on those", () => {
    manager.writeAddonScript("http://127.0.0.1:4567");
    const browser = { origin: "https://claude.ai", "sec-fetch-site": "cross-site" };
    expect(runAddon(addonPath(), {}, { headers: browser }).headers).toEqual({
      ...browser, host: "127.0.0.1:4567", "x-cc-router-interceptor": "1",
    });
    expect(runAddon(addonPath(), {}, { headers: { "sec-fetch-site": "cross-site" } }).headers).toHaveProperty("x-cc-router-interceptor");
    // Nothing to vouch for: Claude Code and SDKs outside a browser.
    expect(runAddon(addonPath(), {}).headers).not.toHaveProperty("x-cc-router-interceptor");
    // Sent to the router directly: a page shown inside Desktop could do that too.
    const direct = { pretty_host: "127.0.0.1", host: "127.0.0.1", port: 4567, scheme: "http", headers: browser };
    expect(runAddon(addonPath(), {}, direct).headers).toEqual(browser);
  });
});
