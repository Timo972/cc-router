import { describe, it, expect } from "vitest";
import {
  listListeningPids,
  manualStopHint,
  parseNetstatListeningPids,
  type ListeningPidDeps,
} from "../daemon/launcher.js";

/**
 * Real `netstat -ano -p TCP` / `-p TCPv6` output, trimmed. netstat prints the
 * state column in the display language and in the OEM code page, so on German
 * Windows a listener reads "ABHÖREN", which Node decodes as "ABH�REN".
 * The old parser looked for the English word "LISTENING" and found nothing.
 */
const NETSTAT_EN_TCP = [
  "",
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984",
  "  TCP    0.0.0.0:3456           0.0.0.0:0              LISTENING       7001",
  "  TCP    0.0.0.0:34560          0.0.0.0:0              LISTENING       7002",
  "  TCP    127.0.0.1:3456         0.0.0.0:0              LISTENING       5000",
  "  TCP    127.0.0.1:3456         127.0.0.1:52651        ESTABLISHED     5000",
  "  TCP    127.0.0.1:52651        127.0.0.1:3456         ESTABLISHED     9999",
  "  TCP    127.0.0.1:53155        127.0.0.1:3456         TIME_WAIT       0",
  "",
].join("\r\n");

const NETSTAT_DE_TCP = [
  "",
  "Aktive Verbindungen",
  "",
  "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              ABH�REN         1984",
  "  TCP    0.0.0.0:34569          0.0.0.0:0              ABH�REN         7003",
  "  TCP    127.0.0.1:3456         0.0.0.0:0              ABH�REN         106580",
  "  TCP    127.0.0.1:3456         127.0.0.1:49673        HERGESTELLT     106580",
  "  TCP    127.0.0.1:49673        127.0.0.1:3456         HERGESTELLT     5960",
  "  TCP    127.0.0.1:53156        127.0.0.1:3456         WARTEND         0",
  "",
].join("\r\n");

const NETSTAT_DE_TCPV6 = [
  "",
  "Aktive Verbindungen",
  "",
  "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
  "  TCP    [::]:135               [::]:0                 ABH�REN         1984",
  "  TCP    [::1]:3456             [::]:0                 ABH�REN         106580",
  "  TCP    [::1]:3456             [::1]:52651            HERGESTELLT     106580",
  "  TCP    [::1]:52651            [::1]:3456             HERGESTELLT     9999",
  "",
].join("\r\n");

describe("parseNetstatListeningPids", () => {
  it("finds the listener in English output", () => {
    expect(parseNetstatListeningPids(NETSTAT_EN_TCP, 3456).sort()).toEqual([5000, 7001]);
  });

  it("finds the listener in German output without relying on the state word", () => {
    expect(parseNetstatListeningPids(NETSTAT_DE_TCP, 3456)).toEqual([106580]);
    expect(parseNetstatListeningPids(NETSTAT_DE_TCPV6, 3456)).toEqual([106580]);
  });

  it("matches the port exactly, never a longer port that starts with it", () => {
    // `line.includes(":3456")` also matched :34560-:34569, and netstat lists
    // 0.0.0.0 rows first, so the old `.find()` picked another program's PID.
    expect(parseNetstatListeningPids(NETSTAT_EN_TCP, 3456)).not.toContain(7002);
    expect(parseNetstatListeningPids(NETSTAT_DE_TCP, 3456)).not.toContain(7003);
    expect(parseNetstatListeningPids(NETSTAT_EN_TCP, 34560)).toEqual([7002]);
  });

  it("ignores connected clients and closing sockets", () => {
    const pids = parseNetstatListeningPids(NETSTAT_DE_TCP + NETSTAT_DE_TCPV6, 3456);
    expect(pids).not.toContain(5960);
    expect(pids).not.toContain(9999);
    expect(pids).not.toContain(0);
  });

  it("accepts the *:* remote column some netstat builds print for listeners", () => {
    const output = "  TCP    [::]:3456              *:*                    LISTEN          4242\r\n";
    expect(parseNetstatListeningPids(output, 3456)).toEqual([4242]);
  });

  it("returns nothing for empty or unrelated output", () => {
    expect(parseNetstatListeningPids("", 3456)).toEqual([]);
    expect(parseNetstatListeningPids("netstat: unknown option", 3456)).toEqual([]);
  });
});

function fakeRun(outputs: Record<string, string | Error>) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const run: ListeningPidDeps["run"] = async (file, args) => {
    calls.push({ file, args });
    const out = outputs[[file, ...args].join(" ")];
    if (out === undefined || out instanceof Error) throw out ?? new Error(`unexpected command ${file}`);
    return out;
  };
  return { run, calls };
}

describe("listListeningPids", () => {
  it("on Windows reads both IPv4 and IPv6 tables and merges the PIDs", async () => {
    const { run, calls } = fakeRun({
      "netstat -ano -p TCP": NETSTAT_EN_TCP,
      "netstat -ano -p TCPv6": "  TCP    [::1]:3456             [::]:0                 LISTENING       6000\r\n",
    });

    const pids = await listListeningPids(3456, { platform: "win32", run, selfPid: 1 });

    expect(pids.sort()).toEqual([5000, 6000, 7001]);
    expect(calls.every(c => c.file === "netstat")).toBe(true);
  });

  it("on Windows still answers when one of the two tables cannot be read", async () => {
    const { run } = fakeRun({
      "netstat -ano -p TCP": new Error("boom"),
      "netstat -ano -p TCPv6": NETSTAT_DE_TCPV6,
    });

    expect(await listListeningPids(3456, { platform: "win32", run, selfPid: 1 })).toEqual([106580]);
  });

  it("never lists the calling process", async () => {
    const { run } = fakeRun({
      "netstat -ano -p TCP": NETSTAT_DE_TCP,
      "netstat -ano -p TCPv6": "",
    });

    expect(await listListeningPids(3456, { platform: "win32", run, selfPid: 106580 })).toEqual([]);
  });

  for (const platform of ["darwin", "linux"] as const) {
    it(`on ${platform} asks lsof for the LISTEN socket only`, async () => {
      const { run, calls } = fakeRun({ "lsof -ti tcp:3456 -sTCP:LISTEN": "4242\n4243\n" });

      expect(await listListeningPids(3456, { platform, run, selfPid: 4243 })).toEqual([4242]);
      expect(calls).toEqual([{ file: "lsof", args: ["-ti", "tcp:3456", "-sTCP:LISTEN"] }]);
    });

    it(`on ${platform} returns nothing when lsof fails`, async () => {
      const { run } = fakeRun({});
      expect(await listListeningPids(3456, { platform, run, selfPid: 1 })).toEqual([]);
    });
  }
});

describe("manualStopHint", () => {
  it("gives Windows a command that exists there", () => {
    const hint = manualStopHint(4000, "win32");
    expect(hint).toContain("netstat -ano -p TCP");
    expect(hint).toContain(":4000");
    expect(hint).toContain("taskkill /PID");
    expect(hint).not.toContain("lsof");
  });

  it("gives unix the lsof one-liner for the LISTEN socket", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const hint = manualStopHint(4000, platform);
      expect(hint).toContain("lsof -ti tcp:4000 -sTCP:LISTEN");
      expect(hint).not.toContain("taskkill");
    }
  });
});
