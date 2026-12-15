import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_ROTATE_BYTES, rotateLogIfLarge } from "../daemon/log-rotation.js";

/**
 * The daemon log is opened for appending and gets a line per request, so it
 * grew without bound. A start now moves a large log to `.1` first.
 */
let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cc-router-log-"));
  log = join(dir, "cc-router.log");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("rotateLogIfLarge", () => {
  it("rotates at about 10 MB by default", () => {
    expect(LOG_ROTATE_BYTES).toBe(10 * 1024 * 1024);
  });

  it("leaves a small log alone", () => {
    writeFileSync(log, "short\n");

    expect(rotateLogIfLarge(log, 100)).toBe(false);
    expect(readFileSync(log, "utf-8")).toBe("short\n");
    expect(existsSync(`${log}.1`)).toBe(false);
  });

  it("moves a large log to .1, replacing an older .1", () => {
    writeFileSync(log, "x".repeat(200));
    writeFileSync(`${log}.1`, "older generation");

    expect(rotateLogIfLarge(log, 100)).toBe(true);
    expect(existsSync(log)).toBe(false);
    expect(readFileSync(`${log}.1`, "utf-8")).toBe("x".repeat(200));
  });

  it("does nothing when there is no log yet", () => {
    expect(rotateLogIfLarge(log, 100)).toBe(false);
  });

  it("skips rotation silently when the rename fails (file in use on Windows)", () => {
    writeFileSync(log, "x".repeat(200));
    const busy = {
      statSync: () => ({ size: 200 }),
      renameSync: () => { throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); },
    };

    expect(rotateLogIfLarge(log, 100, busy)).toBe(false);
    expect(readFileSync(log, "utf-8")).toBe("x".repeat(200));
  });
});
