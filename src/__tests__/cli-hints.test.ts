import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerStart } from "../cli/cmd-start.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/**
 * `cc-router service` was never registered, so following the hint ended in
 * "unknown command". Auto-start is a run-mode answer of `cc-router start`,
 * asked again with `--reconfigure`.
 */
describe("auto-start hints", () => {
  it("never recommend the unregistered `cc-router service` command", () => {
    for (const file of ["src/cli/cmd-setup.ts", "docs/troubleshooting.md"]) {
      expect(read(file), file).not.toMatch(/cc-router service\b/);
    }
  });

  it("point at `cc-router start --reconfigure`, which exists", () => {
    expect(read("src/cli/cmd-setup.ts")).toContain("cc-router start --reconfigure");
    expect(read("docs/troubleshooting.md")).toContain("cc-router start --reconfigure");
    const program = new Command();
    registerStart(program);
    const start = program.commands.find(command => command.name() === "start");
    expect(start?.options.map(option => option.long)).toContain("--reconfigure");
  });
});
