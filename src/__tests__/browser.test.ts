import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { browserCommandFor, openInBrowser } from "../utils/browser.js";

const DEVICE_URL = "https://auth.openai.com/codex/device";

describe("browserCommandFor", () => {
  it("maps platforms to their opener, never through a shell", () => {
    expect(browserCommandFor("darwin", DEVICE_URL)).toEqual({ command: "open", args: [DEVICE_URL] });
    expect(browserCommandFor("linux", DEVICE_URL)).toEqual({ command: "xdg-open", args: [DEVICE_URL] });
    expect(browserCommandFor("win32", DEVICE_URL, {})).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", DEVICE_URL],
    });
  });

  it("starts rundll32 from System32 by full path, never through a PATH lookup", () => {
    expect(browserCommandFor("win32", DEVICE_URL, { SystemRoot: "D:\\Win" }).command)
      .toBe("D:\\Win\\System32\\rundll32.exe");
    expect(browserCommandFor("win32", DEVICE_URL, { windir: "E:\\Windows" }).command)
      .toBe("E:\\Windows\\System32\\rundll32.exe");
  });

  it("hands Windows the whole URL as one argument, & and all", () => {
    // `cmd /c start` cut this at `&` and ran `login_hint=...` as a command.
    const url = "https://auth.openai.com/codex/device?user_code=AB-12&login_hint=x%40y.com";
    expect(browserCommandFor("win32", url, {})).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", url],
    });
  });

  it("passes the normalised URL, so no space or quote reaches the opener", () => {
    expect(browserCommandFor("win32", "https://accounts.x.ai/device?code=a b\"c").args[1])
      .toBe("https://accounts.x.ai/device?code=a%20b%22c");
  });

  it("refuses anything that is not an http or https URL, on every platform", () => {
    const rejected = [
      "file:///C:/Windows/System32/calc.exe",
      "javascript:alert(1)",
      "ms-settings:",
      "calc.exe & whoami",
      "",
    ];
    for (const platform of ["darwin", "linux", "win32"] as const) {
      for (const url of rejected) {
        expect(() => browserCommandFor(platform, url), `${platform} ${url}`).toThrow(/http/);
      }
    }
  });
});

/** A fake child: emits `event` on the next tick and never exits. */
function fakeSpawn(event: "spawn" | "error") {
  const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const spawn = vi.fn((command: string, args: string[], options: unknown) => {
    calls.push({ command, args, options });
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    setImmediate(() => child.emit(event, event === "error" ? new Error("ENOENT") : undefined));
    return child;
  }) as never;
  return { spawn, calls };
}

describe("openInBrowser", () => {
  it("resolves true once the opener has launched, without waiting for it to exit", async () => {
    const { spawn, calls } = fakeSpawn("spawn");
    await expect(openInBrowser(DEVICE_URL, { spawn, platform: "linux", env: {} })).resolves.toBe(true);
    expect(calls[0]).toMatchObject({ command: "xdg-open", args: [DEVICE_URL], options: { detached: true, stdio: "ignore" } });
  });

  it("resolves false instead of throwing when the opener cannot be spawned", async () => {
    const { spawn } = fakeSpawn("error");
    await expect(openInBrowser("https://x", { spawn, platform: "linux", env: {} })).resolves.toBe(false);
  });

  it("resolves false when spawn itself throws", async () => {
    const spawn = vi.fn(() => { throw new Error("boom"); }) as never;
    await expect(openInBrowser("https://x", { spawn, platform: "darwin", env: {} })).resolves.toBe(false);
  });

  it("launches rundll32 with the URL intact on Windows", async () => {
    const { spawn, calls } = fakeSpawn("spawn");
    const url = "https://accounts.x.ai/device?user_code=AB-12&x=1";
    await expect(openInBrowser(url, { spawn, platform: "win32", env: {} })).resolves.toBe(true);
    expect(calls[0]).toMatchObject({ command: "C:\\Windows\\System32\\rundll32.exe", args: ["url.dll,FileProtocolHandler", url] });
  });

  it("rejects a non-web URL without launching anything", async () => {
    const spawn = vi.fn() as never;
    await expect(openInBrowser("file:///etc/passwd", { spawn, platform: "linux", env: {} }))
      .rejects.toThrow(/only http: and https: URLs/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does nothing when CC_ROUTER_NO_BROWSER=1", async () => {
    const spawn = vi.fn() as never;
    await expect(
      openInBrowser("https://x", { spawn, platform: "darwin", env: { CC_ROUTER_NO_BROWSER: "1" } }),
    ).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });
});
