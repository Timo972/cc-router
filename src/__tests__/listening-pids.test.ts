import { describe, it, expect } from "vitest";
import { windowsSystemTool } from "../utils/windows-tools.js";
import {
  listListeningPids,
  manualStopHint,
  parseNetstatListeningPids,
  parseProcNetListenInodes,
  parseSsListeningPids,
  type ListeningPidDeps,
  type ProcFs,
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

const NETSTAT = windowsSystemTool("netstat.exe");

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
      [`${NETSTAT} -ano -p TCP`]: NETSTAT_EN_TCP,
      [`${NETSTAT} -ano -p TCPv6`]: "  TCP    [::1]:3456             [::]:0                 LISTENING       6000\r\n",
    });

    const pids = await listListeningPids(3456, { platform: "win32", run, selfPid: 1 });

    expect(pids.sort()).toEqual([5000, 6000, 7001]);
    // By full path: a netstat.exe in the current directory must never run.
    expect(calls.every(c => c.file === NETSTAT)).toBe(true);
  });

  it("on Windows still answers when one of the two tables cannot be read", async () => {
    const { run } = fakeRun({
      [`${NETSTAT} -ano -p TCP`]: new Error("boom"),
      [`${NETSTAT} -ano -p TCPv6`]: NETSTAT_DE_TCPV6,
    });

    expect(await listListeningPids(3456, { platform: "win32", run, selfPid: 1 })).toEqual([106580]);
  });

  it("never lists the calling process", async () => {
    const { run } = fakeRun({
      [`${NETSTAT} -ano -p TCP`]: NETSTAT_DE_TCP,
      [`${NETSTAT} -ano -p TCPv6`]: "",
    });

    expect(await listListeningPids(3456, { platform: "win32", run, selfPid: 106580 })).toEqual([]);
  });

  for (const platform of ["darwin", "linux"] as const) {
    it(`on ${platform} asks lsof for the LISTEN socket only`, async () => {
      const { run, calls } = fakeRun({ "lsof -ti tcp:3456 -sTCP:LISTEN": "4242\n4243\n" });
      const proc = fakeProc();

      expect(await listListeningPids(3456, { platform, run, selfPid: 4243, proc: proc.fs })).toEqual([4242]);
      expect(calls).toEqual([{ file: "lsof", args: ["-ti", "tcp:3456", "-sTCP:LISTEN"] }]);
      expect(proc.reads).toEqual([]);
    });
  }

  it("on macOS returns nothing when lsof fails (lsof ships with macOS)", async () => {
    const { run, calls } = fakeRun({});
    const proc = fakeProc();

    expect(await listListeningPids(3456, { platform: "darwin", run, selfPid: 1, proc: proc.fs })).toEqual([]);
    expect(calls.map(c => c.file)).toEqual(["lsof"]);
    expect(proc.reads).toEqual([]);
  });

  // Debian, Alpine and most container images ship without lsof.
  it("on Linux without lsof asks ss for the LISTEN socket", async () => {
    const { run, calls } = fakeRun({
      "lsof -ti tcp:3456 -sTCP:LISTEN": enoent("lsof"),
      "ss -Hltnp sport = :3456": SS_OUTPUT,
    });
    const proc = fakeProc();

    const pids = await listListeningPids(3456, { platform: "linux", run, selfPid: 1, proc: proc.fs });

    expect(pids.sort((a, b) => a - b)).toEqual([99, 100, 4242]);
    expect(calls.map(c => c.file)).toEqual(["lsof", "ss"]);
    expect(proc.reads).toEqual([]);
  });

  // Alpine's busybox lsof ignores the flags and lists every open file.
  it("on Linux treats output that is not a PID list as no lsof", async () => {
    const busybox = "1\t/bin/busybox\t0\t/dev/null\n8\t/usr/local/bin/node\t18\tsocket:[111]\n";
    const { run } = fakeRun({ "lsof -ti tcp:3456 -sTCP:LISTEN": busybox, "ss -Hltnp sport = :3456": enoent("ss") });
    const proc = fakeProc(PROC);

    const pids = await listListeningPids(3456, { platform: "linux", run, selfPid: 1, proc: proc.fs });

    expect(pids.sort((a, b) => a - b)).toEqual([4242, 4243]);
  });

  it("on Linux without lsof and ss reads /proc", async () => {
    const { run } = fakeRun({ "lsof -ti tcp:3456 -sTCP:LISTEN": enoent("lsof"), "ss -Hltnp sport = :3456": enoent("ss") });
    const proc = fakeProc(PROC);

    const pids = await listListeningPids(3456, { platform: "linux", run, selfPid: 1, proc: proc.fs });

    // 4242 holds the IPv4 listener, 4243 (a fork) the IPv6 one. The client
    // (9999), the other port (7002) and the unreadable PID 1 are not listed.
    expect(pids.sort((a, b) => a - b)).toEqual([4242, 4243]);
  });

  it("on Linux the /proc fallback never lists the calling process", async () => {
    const { run } = fakeRun({});
    const proc = fakeProc(PROC);

    expect(await listListeningPids(3456, { platform: "linux", run, selfPid: 4243, proc: proc.fs })).toEqual([4242]);
  });

  it("on Linux returns nothing when lsof, ss and /proc all fail", async () => {
    const { run } = fakeRun({});
    const proc = fakeProc();

    expect(await listListeningPids(3456, { platform: "linux", run, selfPid: 1, proc: proc.fs })).toEqual([]);
  });
});

/**
 * `ss -Hltnp 'sport = :3456'` (iproute2). The filter already limits the port;
 * the 34560 row checks the parser does not rely on it. The last row is a
 * listener of another user, whose process ss may not name.
 */
const SS_OUTPUT = [
  "LISTEN 0      511        127.0.0.1:3456       0.0.0.0:*    users:((\"node\",pid=4242,fd=21))",
  "LISTEN 0      511            [::1]:3456          [::]:*    users:((\"node\",pid=4242,fd=22))",
  "LISTEN 0      4096               *:3456             *:*    users:((\"node\",pid=99,fd=3),(\"node\",pid=100,fd=3))",
  "LISTEN 0      511          0.0.0.0:34560      0.0.0.0:*    users:((\"node\",pid=7002,fd=3))",
  "LISTEN 0      128          0.0.0.0:3456       0.0.0.0:*",
  "",
].join("\n");

describe("parseSsListeningPids", () => {
  it("collects every PID of a listener on exactly this port", () => {
    expect(parseSsListeningPids(SS_OUTPUT, 3456).sort((a, b) => a - b)).toEqual([99, 100, 4242, 4242]);
    expect(parseSsListeningPids(SS_OUTPUT, 34560)).toEqual([7002]);
  });

  it("returns nothing for empty output or a header line", () => {
    expect(parseSsListeningPids("", 3456)).toEqual([]);
    expect(parseSsListeningPids("State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n", 3456)).toEqual([]);
  });
});

/** `/proc/net/tcp` and `/proc/net/tcp6`, trimmed. Port 3456 is 0x0D80. */
const PROC_NET_TCP = [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 0100007F:0D80 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0000000000000000 100 0 0 10 0",
  "   1: 0100007F:0D80 0100007F:CDAB 01 00000000:00000000 00:00000000 00000000  1000        0 222 1 0000000000000000 20 4 30 10 -1",
  "   2: 0100007F:CDAB 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 444 1 0000000000000000 20 4 30 10 -1",
  "   3: 00000000:8700 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333 1 0000000000000000 100 0 0 10 0",
  "   4: 0100007F:0D81 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 0 1 0000000000000000 100 0 0 10 0",
  "",
].join("\n");

const PROC_NET_TCP6 = [
  "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 00000000000000000000000001000000:0D80 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0000000000000000 100 0 0 10 0",
  "",
].join("\n");

describe("parseProcNetListenInodes", () => {
  it("keeps LISTEN sockets on exactly this port", () => {
    expect(parseProcNetListenInodes(PROC_NET_TCP, 3456)).toEqual(["111"]);
    expect(parseProcNetListenInodes(PROC_NET_TCP6, 3456)).toEqual(["555"]);
    expect(parseProcNetListenInodes(PROC_NET_TCP, 34560)).toEqual(["333"]);
  });

  it("skips connected sockets and sockets without an inode", () => {
    expect(parseProcNetListenInodes(PROC_NET_TCP, 0xcdab)).toEqual([]);
    expect(parseProcNetListenInodes(PROC_NET_TCP, 3457)).toEqual([]);
    expect(parseProcNetListenInodes("", 3456)).toEqual([]);
  });
});

interface ProcTree {
  files: Record<string, string>;
  dirs: Record<string, string[] | Error>;
  links: Record<string, string>;
}

const PROC: ProcTree = {
  files: { "/proc/net/tcp": PROC_NET_TCP, "/proc/net/tcp6": PROC_NET_TCP6 },
  dirs: {
    "/proc": ["1", "4242", "4243", "7002", "9999", "self", "net"],
    "/proc/1/fd": Object.assign(new Error("EACCES"), { code: "EACCES" }),
    "/proc/4242/fd": ["0", "21"],
    "/proc/4243/fd": ["3"],
    "/proc/7002/fd": ["3"],
    "/proc/9999/fd": ["5"],
  },
  links: {
    "/proc/4242/fd/0": "/dev/null",
    "/proc/4242/fd/21": "socket:[111]",
    "/proc/4243/fd/3": "socket:[555]",
    "/proc/7002/fd/3": "socket:[333]",
    "/proc/9999/fd/5": "socket:[444]",
  },
};

function fakeProc(tree: ProcTree = { files: {}, dirs: {}, links: {} }) {
  const reads: string[] = [];
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const fs: ProcFs = {
    readFile: async path => { reads.push(path); if (path in tree.files) return tree.files[path]!; throw missing(path); },
    readdir: async path => {
      reads.push(path);
      const entry = tree.dirs[path];
      if (entry === undefined) throw missing(path);
      if (entry instanceof Error) throw entry;
      return entry;
    },
    readlink: async path => { reads.push(path); if (path in tree.links) return tree.links[path]!; throw missing(path); },
  };
  return { fs, reads };
}

function enoent(file: string): Error {
  return Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
}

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

  it("gives Linux a way that works without lsof", () => {
    expect(manualStopHint(4000, "linux")).toContain("ss -ltnp 'sport = :4000'");
    expect(manualStopHint(4000, "darwin")).not.toContain("ss -ltnp");
  });
});
