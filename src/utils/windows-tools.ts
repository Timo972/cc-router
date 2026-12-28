import { win32 } from "node:path";

/**
 * Full path of a program in Windows' System32 folder.
 *
 * A program started by bare name is looked up in the current directory
 * before PATH, so `netstat` run from a cloned repository that contains a
 * netstat.exe would start that file instead of the real tool.
 */
export function windowsSystemTool(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env["SystemRoot"] ?? env["SYSTEMROOT"] ?? env["windir"] ?? env["WINDIR"] ?? "C:\\Windows";
  return win32.join(root, "System32", name);
}

/** Windows PowerShell 5.1, which every supported Windows version ships. */
export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  return windowsSystemTool(win32.join("WindowsPowerShell", "v1.0", "powershell.exe"), env);
}
