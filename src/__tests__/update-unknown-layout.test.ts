import { afterEach, expect, it, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("child_process", async importOriginal => ({
  ...(await importOriginal<typeof import("child_process")>()),
  spawn,
  execFileSync: () => "/npm-prefix", // `npm config get prefix`: must not be used as a guess
}));

const { performUpdate } = await import("../utils/self-update.js");

const argv = process.argv;
afterEach(() => { process.argv = argv; vi.restoreAllMocks(); });

// An update of these used to install a second copy into npm's own prefix and
// report success, while `cc-router` kept starting the old one.
it.each([
  ["bun", "/home/u/.bun/install/global/node_modules/@timo972/cc-router/dist/cli/index.js"],
  ["a project", "/home/u/app/node_modules/@timo972/cc-router/dist/cli/index.js"],
  ["a checkout", "/home/u/src/cc-router/dist/cli/index.js"],
])("installs nothing for a copy from %s and explains it", async (_, script) => {
  process.argv = ["node", script];
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);

  expect(await performUpdate("99.0.0")).toBe(false);

  expect(spawn).not.toHaveBeenCalled();
  const output = error.mock.calls.flat().join("\n");
  expect(output).toContain(script);
  expect(output).toContain("npm i -g @timo972/cc-router@99.0.0");
});
