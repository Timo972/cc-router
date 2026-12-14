import { describe, it, expect } from "vitest";
import {
  detectInstallManager,
  manualUpdateCommand,
  mayUpdateInPlace,
  resolveUpdateCommand,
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

function env(overrides: Partial<UpdateEnvironment> & { files?: string[] }): UpdateEnvironment {
  const files = new Set(overrides.files ?? []);
  return {
    platform: "linux",
    execPath: "/usr/bin/node",
    scriptPath: NPM_SCRIPT_POSIX,
    prefix: "/usr/local",
    pathEnv: "",
    exists: (path) => files.has(path),
    ...overrides,
  };
}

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
