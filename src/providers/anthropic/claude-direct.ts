/**
 * Running Claude Code past the router, for one process only.
 *
 * Claude Code turns Remote Control off while ANTHROPIC_BASE_URL points at
 * another host or ANTHROPIC_AUTH_TOKEN stands in for the claude.ai login, and
 * `writeClaudeSettings` sets both in ~/.claude/settings.json. That file wins
 * over the shell environment, so unsetting the variables is not enough:
 * `--settings` ranks above it and leaves the file alone.
 */
import { execFile as nodeExecFile } from "node:child_process";
import type { ClaudeCommand } from "./claude-cli.js";

const ROUTER_ENV_KEYS = new Set(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]);

/** Value for `claude --settings`. An empty token counts as unset; without it the router's token stays active. */
export const DIRECT_SETTINGS = JSON.stringify({
  env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_AUTH_TOKEN: "" },
});

/** A copy without the router's variables. Windows treats env names case-insensitively, a plain object does not. */
export function withoutRouterEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !ROUTER_ENV_KEYS.has(name.toUpperCase())),
  );
}

/** `openai/…`, `claude/…` and bare `gpt-…` names mean something to the router only, not to Anthropic. */
export function isRouterOnlyModel(model: string | undefined): boolean {
  if (!model) return false;
  return model.includes("/") || model.toLowerCase().startsWith("gpt-");
}

export type ClaudeLogin =
  /** A claude.ai login is the active credential. */
  | { state: "ready" }
  | { state: "signed_out" }
  /** Something else outranks the login; `source` is what the operator has to remove. */
  | { state: "other_credential"; source: string }
  /** No usable answer. Claude Code itself is the better judge then. */
  | { state: "unknown" };

/** `authMethod` values of `claude auth status` that are not a claude.ai login (Claude Code 2.1.355). */
const OTHER_CREDENTIALS: Record<string, string> = {
  api_key: "an API key",
  api_key_helper: "apiKeyHelper",
  oauth_token: "CLAUDE_CODE_OAUTH_TOKEN",
  third_party: "a third-party provider",
};

function parseLogin(output: string): ClaudeLogin {
  let answer: unknown;
  try {
    answer = JSON.parse(output);
  } catch {
    return { state: "unknown" };
  }
  if (typeof answer !== "object" || answer === null) return { state: "unknown" };
  const { loggedIn, authMethod, apiKeySource, apiProvider } = answer as Record<string, unknown>;
  if (loggedIn === false) return { state: "signed_out" };
  if (loggedIn !== true) return { state: "unknown" };
  const other = typeof authMethod === "string" ? OTHER_CREDENTIALS[authMethod] : undefined;
  if (!other) return { state: "ready" };
  const named = authMethod === "third_party" ? apiProvider : apiKeySource;
  return { state: "other_credential", source: typeof named === "string" && named ? named : other };
}

/**
 * Which credential a direct session would use. Reads the login state only,
 * never a token. `claude auth status` exits 1 when signed out, so the output
 * decides and not the exit code.
 */
export function readClaudeLogin(
  claude: ClaudeCommand,
  deps: { execFile?: typeof nodeExecFile; env?: NodeJS.ProcessEnv } = {},
): Promise<ClaudeLogin> {
  const execFile = deps.execFile ?? nodeExecFile;
  const env = withoutRouterEnv(deps.env ?? process.env);
  return new Promise(resolve => {
    execFile(
      claude.command,
      [...claude.args, "--settings", DIRECT_SETTINGS, "auth", "status"],
      { env, encoding: "utf8" },
      (_error, stdout) => resolve(parseLogin(stdout)),
    );
  });
}
