import { spawn as nodeSpawn } from "node:child_process";
import { win32 } from "node:path";

/**
 * Only web links reach an opener: any other scheme (file:, a custom protocol)
 * would hand a URL from a remote server to a local program. The normalised
 * form never contains a space or a quote.
 */
function webUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Not opening the browser: the link is not a valid http: or https: URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Not opening the browser: only http: and https: URLs are allowed (got ${parsed.protocol}).`);
  }
  return parsed.href;
}

/** rundll32 by full path: a bare name is looked up in the current directory first. */
function windowsRundll32(env: NodeJS.ProcessEnv): string {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? "C:\\Windows";
  return win32.join(systemRoot, "System32", "rundll32.exe");
}

export function browserCommandFor(
  platform: NodeJS.Platform,
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
  const target = webUrl(url);
  if (platform === "darwin") return { command: "open", args: [target] };
  // Not `cmd /c start`: cmd splits the URL at `&` and runs the rest as a command.
  if (platform === "win32") return { command: windowsRundll32(env), args: ["url.dll,FileProtocolHandler", target] };
  return { command: "xdg-open", args: [target] };
}

/**
 * Best-effort: a headless box, a missing opener or an odd desktop must never
 * fail a sign-in. The caller always prints the URL as well. Rejects only for
 * a URL that is not http(s), which is never opened.
 *
 * Resolves as soon as the opener has been launched, never when it exits:
 * on some Linux desktops `xdg-open` blocks until the browser it started
 * closes, and a sign-in that awaited that would never reach its polling
 * loop while the operator was approving it in that very browser.
 */
export function openInBrowser(
  url: string,
  deps: { spawn?: typeof nodeSpawn; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  if (env.CC_ROUTER_NO_BROWSER === "1") return Promise.resolve(false);
  let opener: { command: string; args: string[] };
  try {
    opener = browserCommandFor(deps.platform ?? process.platform, url, env);
  } catch (error) {
    return Promise.reject(error);
  }
  const { command, args } = opener;
  const spawn = deps.spawn ?? nodeSpawn;
  return new Promise(resolve => {
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore" });
      child.once("spawn", () => resolve(true));
      child.once("error", () => resolve(false));
      // Let the process exit without waiting on the opener.
      child.unref();
    } catch {
      resolve(false);
    }
  });
}
