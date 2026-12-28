import { describe, expect, it } from "vitest";
import { windowsPowerShell, windowsSystemTool } from "../utils/windows-tools.js";

describe("windowsSystemTool", () => {
  it("resolves System32 from SystemRoot, then windir, then C:\\Windows", () => {
    expect(windowsSystemTool("netstat.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\netstat.exe");
    expect(windowsSystemTool("netstat.exe", { windir: "E:\\Windows" })).toBe("E:\\Windows\\System32\\netstat.exe");
    expect(windowsSystemTool("netstat.exe", {})).toBe("C:\\Windows\\System32\\netstat.exe");
  });

  it("finds Windows PowerShell 5.1 under System32", () => {
    expect(windowsPowerShell({})).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });
});
