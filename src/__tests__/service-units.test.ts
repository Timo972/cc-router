import { describe, expect, it } from "vitest";
import { buildPlist, buildSystemdUnit, type UnitEnv } from "../daemon/service.js";

const ENV: UnitEnv = {
  execPath: "/usr/local/bin/node",
  cliEntry: "/usr/local/lib/node_modules/@timo972/cc-router/dist/cli/index.js",
  logPath: "/Users/me/.cc-router/cc-router.log",
  home: "/Users/me",
  path: "/usr/local/bin:/usr/bin:/bin",
};

/** The body of one `[Section]` of a systemd unit. */
function section(unit: string, name: string): string {
  const start = unit.indexOf(`[${name}]`);
  if (start < 0) return "";
  const next = unit.indexOf("\n[", start + 1);
  return unit.slice(start, next < 0 ? undefined : next);
}

describe("systemd unit", () => {
  it("puts the start limits in [Unit], where systemd 230+ reads them", () => {
    // Under [Service] they are ignored, so a port conflict restarted forever.
    const unit = buildSystemdUnit(false, ENV);

    expect(section(unit, "Unit")).toContain("StartLimitIntervalSec=60");
    expect(section(unit, "Unit")).toContain("StartLimitBurst=5");
    expect(section(unit, "Service")).not.toContain("StartLimit");
    expect(section(unit, "Service")).toContain("Restart=on-failure");
  });
});

describe("launchd plist", () => {
  it("restarts only a failed run, and not faster than the throttle", () => {
    const plist = buildPlist(false, ENV);

    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  });
});
