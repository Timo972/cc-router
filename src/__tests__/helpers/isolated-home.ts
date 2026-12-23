import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/**
 * Every test file starts with its own empty home directory, so no test can
 * read or write the developer's real ~/.cc-router, ~/.claude or ~/.codex,
 * not even through a module it forgot to mock. os.homedir() reads HOME on
 * POSIX and USERPROFILE on Windows; forked fixtures inherit both. Tests that
 * need a particular home still set their own.
 */
const home = mkdtempSync(join(tmpdir(), "cc-router-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
// Overrides from the developer's shell would point back at real files.
delete process.env.ACCOUNTS_PATH;
delete process.env.CONFIG_PATH;

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
