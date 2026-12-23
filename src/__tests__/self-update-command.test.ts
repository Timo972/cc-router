import { describe, it, expect } from "vitest";
import {
  detectInstallManager,
  installPrefixFromScript,
  manualUpdateCommand,
  mayUpdateInPlace,
  resolveUpdateCommand,
  restartArgv,
  type UpdateEnvironment,
} from "../utils/self-update.js";

const SPEC = "@timo972/cc-router@1.2.3";

const NPM_SCRIPT_POSIX = "/usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js";
const PNPM_SCRIPT_POSIX =
  "/home/u/.local/share/pnpm/global/5/.pnpm/@timo972+cc-router@1.2.2/node_modules/@timo972/cc-router/dist/cli/index.js";
const NPM_SCRIPT_WIN = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
const PNPM_SCRIPT_WIN =
  "C:\\Users\\u\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@timo972+cc-router@1.2.2\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js";
const NODE_WIN = "C:\\Program Files\\nodejs\\node.exe";
const NPM_CLI_WIN = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
const NPM_GLOBAL_WIN = "C:\\Users\\u\\AppData\\Roaming\\npm";

function env(
  overrides: Partial<UpdateEnvironment> & { files?: string[]; contents?: Record<string, string> },
): UpdateEnvironment {
  const { files: fileList, contents = {}, ...rest } = overrides;
  const files = new Set([...(fileList ?? []), ...Object.keys(contents)]);
  return {
    platform: "linux",
    execPath: "/usr/bin/node",
    scriptPath: NPM_SCRIPT_POSIX,
    prefix: "/usr/local",
    pathEnv: "",
    exists: (path) => files.has(path),
    readFile: (path) => contents[path],
    ...rest,
  };
}

describe("installPrefixFromScript", () => {
  const hasShim = (folder: string) => (path: string) => path === `${folder}\\cc-router.cmd`;
  const nothing = () => false;

  it("walks up from lib/node_modules on macOS and Linux", () => {
    expect(installPrefixFromScript(NPM_SCRIPT_POSIX, "linux", nothing)).toBe("/usr/local");
    expect(
      installPrefixFromScript("/opt/homebrew/lib/node_modules/@timo972/cc-router/dist/cli/index.js", "darwin", nothing),
    ).toBe("/opt/homebrew");
    expect(
      installPrefixFromScript(
        "/home/u/.nvm/versions/node/v22.11.0/lib/node_modules/@timo972/cc-router/dist/cli/index.js",
        "linux",
        nothing,
      ),
    ).toBe("/home/u/.nvm/versions/node/v22.11.0");
  });

  it("uses the folder that holds node_modules on Windows, where npm has no lib folder", () => {
    expect(installPrefixFromScript(NPM_SCRIPT_WIN, "win32", hasShim(NPM_GLOBAL_WIN))).toBe(NPM_GLOBAL_WIN);
    expect(
      installPrefixFromScript(
        "C:\\Users\\u\\AppData\\Local\\nvm\\v22.11.0\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js",
        "win32",
        hasShim("C:\\Users\\u\\AppData\\Local\\nvm\\v22.11.0"),
      ),
    ).toBe("C:\\Users\\u\\AppData\\Local\\nvm\\v22.11.0");
  });

  it("finds no prefix outside a global npm layout", () => {
    const exists = () => true;
    for (const script of [
      "/home/u/src/cc-router/dist/cli/index.js",
      "/home/u/app/node_modules/@timo972/cc-router/dist/cli/index.js",
      "/home/u/.bun/install/global/node_modules/@timo972/cc-router/dist/cli/index.js",
      "/home/u/.npm/_npx/0a1b2c/node_modules/@timo972/cc-router/dist/cli/index.js",
    ]) expect(installPrefixFromScript(script, "linux", exists), script).toBeNull();
  });

  it("does not take a local node_modules on Windows for the global one", () => {
    for (const folder of ["C:\\src\\app", "C:\\Users\\u\\.bun\\install\\global", "C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\0a1b2c"]) {
      const script = `${folder}\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js`;
      expect(installPrefixFromScript(script, "win32", nothing), folder).toBeNull();
    }
  });
});

describe("restartArgv", () => {
  const PNPM_GLOBAL = "/home/u/.local/share/pnpm/global/5";
  const STABLE = `${PNPM_GLOBAL}/node_modules/@timo972/cc-router/dist/cli/index.js`;

  it("restarts a pnpm install through the link that follows the update", () => {
    const exists = (path: string) => path === `${PNPM_GLOBAL}/node_modules/@timo972/cc-router` || path === STABLE;
    expect(restartArgv(["node", PNPM_SCRIPT_POSIX, "start", "--port", "4000"], { exists, readdir: () => [] })).toEqual([
      STABLE,
      "start",
      "--port",
      "4000",
    ]);
  });

  it("keeps the script path of an npm install and when the pnpm link is missing", () => {
    const fs = (exists: boolean) => ({ exists: () => exists, readdir: () => [] });
    expect(restartArgv(["node", NPM_SCRIPT_POSIX, "start"], fs(true))).toEqual([NPM_SCRIPT_POSIX, "start"]);
    expect(restartArgv(["node", PNPM_SCRIPT_POSIX, "start"], fs(false))).toEqual([PNPM_SCRIPT_POSIX, "start"]);
  });
});

describe("detectInstallManager", () => {
  it("recognises a pnpm global install by its .pnpm store folder", () => {
    expect(detectInstallManager(PNPM_SCRIPT_POSIX)).toBe("pnpm");
    expect(detectInstallManager(PNPM_SCRIPT_WIN)).toBe("pnpm");
    expect(
      detectInstallManager(
        "/Users/u/Library/pnpm/global/5/.pnpm/@timo972+cc-router@1.2.2/node_modules/@timo972/cc-router/dist/cli/index.js",
      ),
    ).toBe("pnpm");
  });

  it("recognises pnpm 11, which has no .pnpm folder", () => {
    for (const script of [
      "/home/u/.local/share/pnpm/store/v11/links/@timo972/cc-router/0.13.1/c4b7/node_modules/@timo972/cc-router/dist/cli/index.js",
      "C:\\Users\\u\\AppData\\Local\\pnpm\\store\\v11\\links\\@timo972\\cc-router\\0.13.1\\c4b7\\node_modules\\@timo972\\cc-router\\dist\\cli\\index.js",
      "/Users/u/Library/pnpm/global/v11/2f60-1a2a356301e/node_modules/@timo972/cc-router/dist/cli/index.js",
    ]) expect(detectInstallManager(script), script).toBe("pnpm");
  });

  it("treats everything else as npm", () => {
    expect(detectInstallManager(NPM_SCRIPT_POSIX)).toBe("npm");
    expect(detectInstallManager(NPM_SCRIPT_WIN)).toBe("npm");
  });
});

describe("resolveUpdateCommand on macOS and Linux", () => {
  it("installs with npm into the detected prefix", () => {
    expect(resolveUpdateCommand("1.2.3", env({}))).toEqual({
      manager: "npm",
      file: "npm",
      args: ["install", "-g", SPEC, "--prefix=/usr/local"],
    });
  });

  it("updates a pnpm global install with pnpm, not npm into the pnpm store", () => {
    expect(resolveUpdateCommand("1.2.3", env({ scriptPath: PNPM_SCRIPT_POSIX }))).toEqual({
      manager: "pnpm",
      file: "pnpm",
      args: ["add", "-g", SPEC],
    });
  });
});

describe("resolveUpdateCommand on Windows", () => {
  const win = { platform: "win32" as const, execPath: NODE_WIN, scriptPath: NPM_SCRIPT_WIN, prefix: NPM_GLOBAL_WIN };

  it("runs npm's JavaScript entry with this Node instead of the npm.cmd shim", () => {
    // Node refuses to spawn .cmd/.bat files without a shell (CVE-2024-27980): spawn EINVAL.
    expect(resolveUpdateCommand("1.2.3", env({ ...win, files: [NPM_CLI_WIN] }))).toEqual({
      manager: "npm",
      file: NODE_WIN,
      args: [NPM_CLI_WIN, "install", "-g", SPEC, `--prefix=${NPM_GLOBAL_WIN}`],
    });
  });

  it("gives up instead of spawning a shim when npm's entry is missing", () => {
    expect(resolveUpdateCommand("1.2.3", env(win))).toBeNull();
  });

  it("runs pnpm installed through npm via its pnpm.cjs entry", () => {
    const pnpmCjs = `${NPM_GLOBAL_WIN}\\node_modules\\pnpm\\bin\\pnpm.cjs`;
    const result = resolveUpdateCommand(
      "1.2.3",
      env({
        ...win,
        scriptPath: PNPM_SCRIPT_WIN,
        pathEnv: `C:\\Windows\\system32;${NPM_GLOBAL_WIN}`,
        files: [`${NPM_GLOBAL_WIN}\\pnpm.cmd`, pnpmCjs],
      }),
    );
    expect(result).toEqual({ manager: "pnpm", file: NODE_WIN, args: [pnpmCjs, "add", "-g", SPEC] });
  });

  it("runs a standalone pnpm.exe directly, first match on PATH wins", () => {
    const pnpmHome = "C:\\Users\\u\\AppData\\Local\\pnpm";
    const result = resolveUpdateCommand(
      "1.2.3",
      env({
        ...win,
        scriptPath: PNPM_SCRIPT_WIN,
        pathEnv: `${pnpmHome};${NPM_GLOBAL_WIN}`,
        files: [
          `${pnpmHome}\\pnpm.exe`,
          `${NPM_GLOBAL_WIN}\\pnpm.cmd`,
          `${NPM_GLOBAL_WIN}\\node_modules\\pnpm\\bin\\pnpm.cjs`,
        ],
      }),
    );
    expect(result).toEqual({ manager: "pnpm", file: `${pnpmHome}\\pnpm.exe`, args: ["add", "-g", SPEC] });
  });

  it("runs corepack's pnpm through the JavaScript entry its pnpm.cmd shim names", () => {
    const nodeDir = "C:\\Program Files\\nodejs";
    const shim = `${nodeDir}\\pnpm.cmd`;
    const entry = `${nodeDir}\\node_modules\\corepack\\dist\\pnpm.js`;
    const corepackShim = [
      "@SETLOCAL",
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*',
      ") ELSE (",
      "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
      '  node  "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*',
      ")",
    ].join("\r\n");
    const result = resolveUpdateCommand(
      "1.2.3",
      env({ ...win, scriptPath: PNPM_SCRIPT_WIN, pathEnv: nodeDir, files: [entry], contents: { [shim]: corepackShim } }),
    );
    expect(result).toEqual({ manager: "pnpm", file: NODE_WIN, args: [entry, "add", "-g", SPEC] });
  });

  it("runs a pnpm that installed itself into PNPM_HOME through its shim", () => {
    const pnpmHome = "C:\\Users\\u\\AppData\\Local\\pnpm";
    const relative = "global\\5\\.pnpm\\pnpm@10.24.0\\node_modules\\pnpm\\bin\\pnpm.cjs";
    const shimText = `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\${relative}" %*\r\n)`;
    const result = resolveUpdateCommand(
      "1.2.3",
      env({
        ...win,
        scriptPath: PNPM_SCRIPT_WIN,
        pathEnv: `"${pnpmHome}" ;C:\\Windows\\system32`,
        files: [`${pnpmHome}\\${relative}`],
        contents: { [`${pnpmHome}\\pnpm.cmd`]: shimText },
      }),
    );
    expect(result).toEqual({
      manager: "pnpm",
      file: NODE_WIN,
      args: [`${pnpmHome}\\${relative}`, "add", "-g", SPEC],
    });
  });

  it("skips a shim whose entry is gone and keeps looking on PATH", () => {
    const stale = "C:\\stale";
    const pnpmCjs = `${NPM_GLOBAL_WIN}\\node_modules\\pnpm\\bin\\pnpm.cjs`;
    const result = resolveUpdateCommand(
      "1.2.3",
      env({
        ...win,
        scriptPath: PNPM_SCRIPT_WIN,
        pathEnv: `${stale};${NPM_GLOBAL_WIN}`,
        files: [`${NPM_GLOBAL_WIN}\\pnpm.cmd`, pnpmCjs],
        contents: { [`${stale}\\pnpm.cmd`]: '"%~dp0\\node_modules\\pnpm\\bin\\pnpm.cjs" %*' },
      }),
    );
    expect(result).toEqual({ manager: "pnpm", file: NODE_WIN, args: [pnpmCjs, "add", "-g", SPEC] });
  });

  it("gives up when pnpm cannot be found without a shell", () => {
    const result = resolveUpdateCommand(
      "1.2.3",
      env({ ...win, scriptPath: PNPM_SCRIPT_WIN, pathEnv: NPM_GLOBAL_WIN, files: [`${NPM_GLOBAL_WIN}\\pnpm.cmd`] }),
    );
    expect(result).toBeNull();
  });
});

describe("mayUpdateInPlace", () => {
  // A daemon or a launchd/systemd service starts the versioned pnpm store path,
  // which `pnpm add -g` replaces: restarting it after the update would fail.
  it("leaves a pnpm install alone in the background daemon and the service", () => {
    expect(mayUpdateInPlace("pnpm", { CC_ROUTER_DAEMON: "1" })).toBe(false);
    expect(mayUpdateInPlace("pnpm", { CC_ROUTER_SERVICE: "1" })).toBe(false);
  });

  it("updates a pnpm install from the terminal, and npm installs everywhere", () => {
    expect(mayUpdateInPlace("pnpm", {})).toBe(true);
    expect(mayUpdateInPlace("npm", { CC_ROUTER_DAEMON: "1" })).toBe(true);
    expect(mayUpdateInPlace("npm", { CC_ROUTER_SERVICE: "1" })).toBe(true);
  });
});

describe("manualUpdateCommand", () => {
  it("names the package manager the install came from", () => {
    expect(manualUpdateCommand("1.2.3", "npm")).toBe(`npm i -g ${SPEC}`);
    expect(manualUpdateCommand("1.2.3", "pnpm")).toBe(`pnpm add -g ${SPEC}`);
  });
});
