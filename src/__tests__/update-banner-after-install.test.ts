import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ exitCode: 0 }));
vi.mock("child_process", async importOriginal => ({
  ...(await importOriginal<typeof import("child_process")>()),
  // The package manager, without running one.
  spawn: () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit", mocks.exitCode));
    return child;
  },
  execFileSync: () => "/fixture-prefix",
}));
vi.mock("fs", async importOriginal => ({
  ...(await importOriginal<typeof import("fs")>()),
  existsSync: () => true,
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
}));

const { performUpdate, printUpdateBanner } = await import("../utils/self-update.js");
const check = { current: "0.13.0", latest: "0.13.1", updateAvailable: true, diff: "patch" } as const;

afterEach(() => { vi.restoreAllMocks(); });

it("stops offering an update once this run has installed it", async () => {
  // The check runs before `cc-router update` installs, its banner at exit: a
  // successful update ended with "Update available" for the same version.
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const banner = (): string => {
    log.mockClear();
    printUpdateBanner(check);
    return log.mock.calls.flat().join("\n");
  };

  mocks.exitCode = 1;
  expect(await performUpdate("0.13.1")).toBe(false);
  expect(banner()).toContain("Update available");

  mocks.exitCode = 0;
  expect(await performUpdate("0.13.1")).toBe(true);
  expect(banner()).toBe("");
});
