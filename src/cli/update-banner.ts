import { printUpdateBanner } from "../utils/self-update.js";

type UpdateCheck = Parameters<typeof printUpdateBanner>[0];

/**
 * The exit banner is for a person at a terminal. Piped or redirected stdout
 * and `--json` output are read by programs (`| jq`), where trailing text
 * would break the parse.
 */
export function shouldShowUpdateBanner(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  stdoutIsTTY: boolean | undefined,
): boolean {
  if (env["NO_UPDATE_NOTIFIER"] || env["CI"]) return false;
  if (stdoutIsTTY !== true) return false;
  return !argv.includes("--json");
}

/**
 * `printUpdateBanner` writes with console.log; for this one call that output
 * goes to stderr instead, so stdout carries only the command's own output.
 */
export function printUpdateBannerToStderr(
  check: UpdateCheck,
  print: (check: UpdateCheck) => void = printUpdateBanner,
): void {
  const log = console.log;
  console.log = console.error;
  try {
    print(check);
  } finally {
    console.log = log;
  }
}
