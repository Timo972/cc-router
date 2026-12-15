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

describe("escaping", () => {
  const AWKWARD: UnitEnv = {
    execPath: "/Users/Jane Doe/.nvm/versions/node/v22.0.0/bin/node",
    cliEntry: "/Users/Jane Doe/R&D <tools>/cc-router/dist/cli/index.js",
    logPath: "/Users/Jane Doe/.cc-router/cc-router.log",
    home: "/Users/Jane Doe",
    path: "/mnt/c/Program Files/nodejs:/opt/100%\"s'/bin:/usr/bin",
  };

  it("XML-escapes every plist string", () => {
    const plist = buildPlist(true, AWKWARD);

    expect(plist).toContain("<string>/Users/Jane Doe/R&amp;D &lt;tools&gt;/cc-router/dist/cli/index.js</string>");
    expect(plist).toContain("<string>/mnt/c/Program Files/nodejs:/opt/100%&quot;s&apos;/bin:/usr/bin</string>");
    // No raw markup characters are left inside any <string>.
    for (const [, value] of plist.matchAll(/<string>(.*?)<\/string>/g)) {
      expect(value).not.toMatch(/[<>"']|&(?!amp;|lt;|gt;|quot;|apos;)/);
    }
  });

  it("quotes systemd values so spaces, quotes, backslashes and % survive", () => {
    const unit = buildSystemdUnit(false, { ...AWKWARD, path: "/mnt/c/Program Files/nodejs:/opt/100%\"x\\y/bin" });

    // A PATH with spaces (WSL) was cut at the first space; % was a specifier.
    expect(unit).toContain('Environment="PATH=/mnt/c/Program Files/nodejs:/opt/100%%\\"x\\\\y/bin"');
    expect(unit).toContain('Environment="CC_ROUTER_SERVICE=1"');
  });

  it("quotes every ExecStart word and keeps $ literal", () => {
    const unit = buildSystemdUnit(false, { ...AWKWARD, cliEntry: "/home/jane doe/$HOME/50%/index.js" });
    const execStart = unit.split("\n").find(line => line.startsWith("ExecStart="));

    expect(execStart).toBe(
      'ExecStart="/Users/Jane Doe/.nvm/versions/node/v22.0.0/bin/node" "/home/jane doe/$$HOME/50%%/index.js" "start" "--foreground"',
    );
  });

  it("keeps HOST in server mode", () => {
    expect(buildSystemdUnit(true, ENV)).toContain('Environment="HOST=0.0.0.0"');
  });
});
