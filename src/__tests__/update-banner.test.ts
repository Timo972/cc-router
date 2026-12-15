import { afterEach, describe, expect, it, vi } from "vitest";
import { printUpdateBannerToStderr, shouldShowUpdateBanner } from "../cli/update-banner.js";

describe("shouldShowUpdateBanner", () => {
  it("shows the banner to a person at a terminal", () => {
    expect(shouldShowUpdateBanner(["node", "cc-router", "status"], {}, true)).toBe(true);
  });

  it("stays quiet when stdout is piped or redirected", () => {
    expect(shouldShowUpdateBanner(["node", "cc-router", "accounts", "list"], {}, false)).toBe(false);
    expect(shouldShowUpdateBanner(["node", "cc-router", "accounts", "list"], {}, undefined)).toBe(false);
  });

  it("stays quiet for --json output even on a terminal", () => {
    for (const argv of [
      ["node", "cc-router", "accounts", "list", "--json"],
      ["node", "cc-router", "status", "--json"],
      ["node", "cc-router", "usage", "--json"],
      ["node", "cc-router", "models", "list", "--json"],
      ["node", "cc-router", "cli", "--json"],
    ]) {
      expect(shouldShowUpdateBanner(argv, {}, true)).toBe(false);
    }
  });

  it("honours NO_UPDATE_NOTIFIER and CI", () => {
    expect(shouldShowUpdateBanner(["node", "cc-router", "status"], { NO_UPDATE_NOTIFIER: "1" }, true)).toBe(false);
    expect(shouldShowUpdateBanner(["node", "cc-router", "status"], { CI: "true" }, true)).toBe(false);
  });
});

describe("printUpdateBannerToStderr", () => {
  const check = { current: "0.13.1", latest: "0.14.0", diff: "minor" as const, updateAvailable: true };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes the banner to stderr and nothing to stdout", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    printUpdateBannerToStderr(check);
    expect(out).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join("\n")).toContain("cc-router update");
  });

  it("restores console.log afterwards, even when printing throws", () => {
    const original = console.log;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => printUpdateBannerToStderr(check, () => { throw new Error("boom"); })).toThrow("boom");
    expect(console.log).toBe(original);
  });
});
