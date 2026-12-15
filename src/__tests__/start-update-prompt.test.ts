import { describe, it, expect } from "vitest";
import { canPromptForUpdate, restartArgs } from "../cli/cmd-start.js";

/**
 * `cc-router start` asks "Update now?" when npm has a newer version. The
 * background daemon (`launchDaemon`) and the OS service start the same
 * `start --foreground` command with stdin ignored, so that prompt cannot be
 * answered: inquirer rejects on the closed stdin and the daemon dies before it
 * binds. The proxy then fails to start the moment an update is published.
 */
describe("canPromptForUpdate", () => {
  it("offers the update in an interactive terminal start", () => {
    expect(canPromptForUpdate({}, true)).toBe(true);
  });

  it("never prompts inside the background daemon", () => {
    expect(canPromptForUpdate({ CC_ROUTER_DAEMON: "1" }, true)).toBe(false);
  });

  it("never prompts under the OS service manager", () => {
    expect(canPromptForUpdate({ CC_ROUTER_SERVICE: "1" }, true)).toBe(false);
  });

  it("never prompts when stdin is not a terminal", () => {
    expect(canPromptForUpdate({}, false)).toBe(false);
    expect(canPromptForUpdate({}, undefined)).toBe(false);
  });
});

describe("restartArgs", () => {
  /**
   * pnpm's bin shim starts the versioned store path. After `pnpm add -g` that
   * folder still holds the old version, so "Restarting with new version..."
   * ran the old code again, from a folder pnpm prunes later.
   */
  it("restarts through pnpm's stable link, not the versioned store path", () => {
    const store = "/home/me/.local/share/pnpm/global/5/.pnpm/@timo972+cc-router@0.13.1/node_modules/@timo972/cc-router/dist/cli/index.js";
    const stable = "/home/me/.local/share/pnpm/global/5/node_modules/@timo972/cc-router/dist/cli/index.js";

    expect(restartArgs(["/usr/bin/node", store, "start", "--port", "4100"], () => true))
      .toEqual([stable, "start", "--port", "4100"]);
  });

  it("keeps every other entry as it was started", () => {
    const npm = "/usr/local/bin/cc-router";
    expect(restartArgs(["/usr/bin/node", npm, "start"], () => true)).toEqual([npm, "start"]);
  });
});
