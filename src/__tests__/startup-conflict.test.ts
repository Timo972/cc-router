import { describe, expect, it } from "vitest";
import {
  describeInstanceConflict,
  describeListenError,
  describePortInUse,
  portHoldersWithin,
  startupConflictExitCode,
} from "../daemon/startup-conflict.js";

describe("describeListenError", () => {
  const error = (code: string) => Object.assign(new Error(`listen ${code}`), { code });

  it("points at HOST when the address is not on this machine", () => {
    const text = describeListenError("192.0.2.1", 3456, error("EADDRNOTAVAIL")).join("\n");

    expect(text).toContain("Cannot listen on 192.0.2.1:3456 (EADDRNOTAVAIL)");
    expect(text).toContain("HOST");
  });

  it("names the Windows excluded port ranges for EACCES", () => {
    const text = describeListenError("127.0.0.1", 50000, error("EACCES")).join("\n");

    expect(text).toContain("(EACCES)");
    expect(text).toContain("--port");
    expect(text).toContain("excludedportrange");
  });

  it("still explains an error without a code", () => {
    expect(describeListenError("127.0.0.1", 1, new Error("boom"))[0]).toContain("boom");
  });
});

describe("startupConflictExitCode", () => {
  it("fails a start from a terminal or script, so `cc-router start && claude` stops", () => {
    expect(startupConflictExitCode({})).toBe(1);
    expect(startupConflictExitCode({ CC_ROUTER_DAEMON: "1" })).toBe(1);
  });

  it("exits cleanly under launchd/systemd, which would otherwise respawn it forever", () => {
    expect(startupConflictExitCode({ CC_ROUTER_SERVICE: "1" })).toBe(0);
  });
});

describe("describePortInUse", () => {
  it("names the PID holding the port and both ways out", () => {
    const text = describePortInUse(3456, [4242]).join("\n");

    expect(text).toContain("Port 3456 is already in use by PID 4242");
    expect(text).toContain("EADDRINUSE");
    expect(text).toContain("--port");
    expect(text).toContain("cc-router stop");
  });

  it("still explains itself when the holder cannot be found", () => {
    const text = describePortInUse(3456, []).join("\n");

    expect(text).toContain("Port 3456 is already in use");
    expect(text).not.toContain("PID");
  });
});

describe("describeInstanceConflict", () => {
  it("names the running proxy's port and PID", () => {
    const text = describeInstanceConflict("/home/me/.cc-router/accounts.json", {
      pid: 4242, port: 4100, startedAt: "2026-12-15T10:00:00.000Z",
    }).join("\n");

    expect(text).toContain("already running");
    expect(text).toContain("port 4100");
    expect(text).toContain("PID 4242");
    expect(text).toContain("cc-router stop");
  });
});

describe("portHoldersWithin", () => {
  it("returns the listing when it is quick", async () => {
    await expect(portHoldersWithin(Promise.resolve([4242]), 500)).resolves.toEqual([4242]);
  });

  it("gives up on a slow or failing listing, so a busy port still exits promptly", async () => {
    const started = Date.now();
    await expect(portHoldersWithin(new Promise<number[]>(() => {}), 50)).resolves.toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(portHoldersWithin(Promise.reject(new Error("netstat missing")), 500)).resolves.toEqual([]);
  });
});
