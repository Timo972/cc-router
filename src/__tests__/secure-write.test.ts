import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeFileSecureSync, type SecureWriteFs } from "../config/manager.js";

/**
 * Credential files are replaced by writing a temp file and renaming it over
 * the target. On Windows that rename fails for a moment whenever an editor,
 * indexer or antivirus has the target open, and on a Docker single-file bind
 * mount it can never succeed, because the mount pins the target's inode.
 */

let dir: string;
let target: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ccr-secure-write-"));
  target = join(dir, "accounts.json");
  writeFileSync(target, "old", "utf-8");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

/** The real fs, with renameSync failing as `fail` decides for each attempt. */
function fsWithRename(fail: (attempt: number) => string | undefined): { fs: SecureWriteFs; attempts: () => number } {
  let attempts = 0;
  return {
    fs: {
      ...fs,
      renameSync: (from: fs.PathLike, to: fs.PathLike) => {
        const code = fail(attempts++);
        if (code) throw errno(code);
        fs.renameSync(from, to);
      },
    },
    attempts: () => attempts,
  };
}

function leftovers(): string[] {
  return readdirSync(dir).filter(name => name !== "accounts.json");
}

describe("writeFileSecureSync", () => {
  it("replaces the file and leaves no temp file behind", () => {
    writeFileSecureSync(target, "new");

    expect(readFileSync(target, "utf-8")).toBe("new");
    expect(leftovers()).toEqual([]);
  });

  it("gives every write its own temp file next to the target", () => {
    const temps: string[] = [];
    const recording: SecureWriteFs = {
      ...fs,
      writeFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (typeof file === "string") temps.push(file);
        return (fs.writeFileSync as (...args: unknown[]) => void)(file, ...rest);
      }) as typeof fs.writeFileSync,
    };

    writeFileSecureSync(target, "one", { fs: recording });
    writeFileSecureSync(target, "two", { fs: recording });

    expect(temps).toHaveLength(2);
    expect(temps[0]).not.toBe(temps[1]);
    for (const temp of temps) {
      expect(temp.startsWith(`${target}.${process.pid}.`)).toBe(true);
      expect(temp.endsWith(".tmp")).toBe(true);
    }
  });

  it.each(["EPERM", "EBUSY", "EACCES"])("retries a Windows rename that fails with %s for a moment", code => {
    const delays: number[] = [];
    const { fs: flaky, attempts } = fsWithRename(attempt => (attempt < 2 ? code : undefined));

    writeFileSecureSync(target, "new", { fs: flaky, sleep: ms => delays.push(ms), platform: "win32" });

    expect(readFileSync(target, "utf-8")).toBe("new");
    expect(attempts()).toBe(3);
    expect(delays).toHaveLength(2);
    expect(delays[1]!).toBeGreaterThan(delays[0]!);
    expect(leftovers()).toEqual([]);
  });

  // Defender or the indexer often hold a file for longer than 150 ms; the
  // save of a rotated refresh token must outlast that. The sleep is faked.
  it("keeps retrying a Windows rename lock for about 1 to 2 seconds in total", () => {
    const delays: number[] = [];
    const { fs: locked, attempts } = fsWithRename(() => "EPERM");

    expect(() => writeFileSecureSync(target, "new", { fs: locked, sleep: ms => delays.push(ms), platform: "win32" }))
      .toThrow(/EPERM/);

    const total = delays.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(1_000);
    expect(total).toBeLessThanOrEqual(2_000);
    expect(attempts()).toBe(delays.length + 1);
    for (let i = 1; i < delays.length; i++) expect(delays[i]!).toBeGreaterThanOrEqual(delays[i - 1]!);
  });

  it.each(["EPERM", "EBUSY", "EACCES"])("saves on Windows once a %s lock held for a second clears", code => {
    let clock = 0;
    const { fs: scanned } = fsWithRename(() => (clock < 1_000 ? code : undefined));

    writeFileSecureSync(target, "new", { fs: scanned, sleep: ms => { clock += ms; }, platform: "win32" });

    expect(readFileSync(target, "utf-8")).toBe("new");
    expect(leftovers()).toEqual([]);
  });

  it("keeps the wait short elsewhere, where these errors do not clear by waiting", () => {
    // EBUSY there is a bind-mounted file: the in-place write follows quickly,
    // because the synchronous sleep blocks the whole proxy.
    const delays: number[] = [];
    const { fs: mounted } = fsWithRename(() => "EBUSY");

    writeFileSecureSync(target, "new", { fs: mounted, sleep: ms => delays.push(ms), platform: "linux" });

    expect(readFileSync(target, "utf-8")).toBe("new");
    expect(delays.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(200);
  });

  it.each(["EPERM", "EACCES"])("fails at once with %s elsewhere, where it is about permissions", code => {
    const { fs: denied, attempts } = fsWithRename(() => code);

    expect(() => writeFileSecureSync(target, "new", { fs: denied, sleep: () => { throw new Error("slept"); }, platform: "linux" }))
      .toThrow(code);

    expect(attempts()).toBe(1);
    expect(readFileSync(target, "utf-8")).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it("gives up on a rename that keeps failing with EPERM, keeps the old file and removes its temp file", () => {
    const { fs: locked, attempts } = fsWithRename(() => "EPERM");

    expect(() => writeFileSecureSync(target, "new", { fs: locked, sleep: () => {}, platform: "win32" })).toThrow(/EPERM/);

    expect(attempts()).toBeGreaterThan(1);
    expect(readFileSync(target, "utf-8")).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it("does not retry a rename error that cannot clear by itself", () => {
    const { fs: broken, attempts } = fsWithRename(() => "ENOSPC");

    expect(() => writeFileSecureSync(target, "new", { fs: broken, sleep: () => {} })).toThrow(/ENOSPC/);

    expect(attempts()).toBe(1);
    expect(readFileSync(target, "utf-8")).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it.each(["EBUSY", "EXDEV"])("writes in place when a rename onto the file keeps failing with %s (bind-mounted file)", code => {
    const before = statSync(target).ino;
    const { fs: mounted } = fsWithRename(() => code);

    writeFileSecureSync(target, "a longer replacement", { fs: mounted, sleep: () => {} });
    writeFileSecureSync(target, "short", { fs: mounted, sleep: () => {} });

    expect(readFileSync(target, "utf-8")).toBe("short");
    expect(statSync(target).ino).toBe(before);
    expect(leftovers()).toEqual([]);
  });

  // File modes are not enforced on Windows; the profile ACL protects the file.
  it.skipIf(process.platform === "win32")("leaves the file owner-only, including after an in-place write", () => {
    fs.chmodSync(target, 0o644);
    writeFileSecureSync(target, "new");
    expect(statSync(target).mode & 0o777).toBe(0o600);

    fs.chmodSync(target, 0o644);
    const { fs: mounted } = fsWithRename(() => "EBUSY");
    writeFileSecureSync(target, "newer", { fs: mounted, sleep: () => {} });
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  // Creating symlinks on Windows needs Developer Mode or elevation.
  it.skipIf(process.platform === "win32")("writes through a symlink instead of replacing the link", () => {
    const real = join(dir, "real-settings.json");
    writeFileSync(real, "old", "utf-8");
    const link = join(dir, "settings.json");
    fs.symlinkSync(real, link);

    writeFileSecureSync(link, "new");

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf-8")).toBe("new");
  });
});
