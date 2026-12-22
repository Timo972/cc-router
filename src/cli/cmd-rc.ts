import type { Command } from "commander";
import { confirm } from "@inquirer/prompts";
import chalk from "chalk";
import {
  resolveClaudeCli,
  runClaudeInTerminal,
  type ClaudeCliDeps,
  type ClaudeCommand,
} from "../providers/anthropic/claude-cli.js";
import {
  DIRECT_SETTINGS,
  isRouterOnlyModel,
  readClaudeLogin,
  withoutRouterEnv,
} from "../providers/anthropic/claude-direct.js";
import { readClaudeProxySettings } from "../utils/claude-config.js";
import { CliUsageError } from "./cli-errors.js";

export interface RcDeps extends ClaudeCliDeps {
  /** Whether a question can be asked; defaults to this process having a terminal. */
  interactive?: boolean;
}

interface RcOptions {
  continue?: boolean;
  resume?: string | boolean;
}

/**
 * Arguments for a direct session with Remote Control on. `--resume` and
 * `--remote-control` take an optional value, so each is followed by its value,
 * another option, or nothing: a bare word after them would be swallowed.
 */
export function buildRcArgs(input: {
  name?: string;
  continue?: boolean;
  resume?: string | boolean;
  model?: string;
  passthrough: string[];
}): string[] {
  return [
    "--settings", DIRECT_SETTINGS,
    ...(input.continue ? ["--continue"] : []),
    ...(input.resume ? ["--resume", ...(typeof input.resume === "string" ? [input.resume] : [])] : []),
    ...(input.model ? ["--model", input.model] : []),
    // `--remote-control` names the session in the Claude app only; `--name` does
    // it on this computer, where `cc-router status` reads it.
    ...(input.name ? ["--name", input.name] : []),
    "--remote-control", ...(input.name ? [input.name] : []),
    ...input.passthrough,
  ];
}

function hasOption(args: string[], option: string): boolean {
  return args.some(arg => arg === option || arg.startsWith(`${option}=`));
}

/** The model a new session would start with, when only the router knows it. */
function routerOnlyDefault(env: NodeJS.ProcessEnv): string | undefined {
  const model = env["ANTHROPIC_MODEL"] || readClaudeProxySettings().model;
  return isRouterOnlyModel(model) ? model : undefined;
}

/** Resolves to false when the operator declined to sign in. */
async function ensureClaudeLogin(claude: ClaudeCommand, env: NodeJS.ProcessEnv, deps: RcDeps): Promise<boolean> {
  const login = await readClaudeLogin(claude, deps);
  if (login.state === "other_credential") {
    // `/login managed key`: an API key that an earlier Console sign-in saved.
    const remove = login.source.startsWith("/login")
      ? "Run `claude auth logout`"
      : "Remove it from your shell or from ~/.claude/settings.json";
    throw new CliUsageError(
      `Remote Control needs your claude.ai login, but ${login.source} is active and takes precedence. ` +
      `${remove}, then run cc-router rc again.`,
    );
  }
  if (login.state !== "signed_out") return true;

  if (!(deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true))) {
    throw new CliUsageError("Claude Code is not signed in to claude.ai. Run `claude auth login` first.");
  }
  console.log(chalk.yellow("  Claude Code is not signed in to claude.ai, and Remote Control needs that login."));
  console.log(chalk.gray("  Use the same account as in the Claude app on your phone. Your router accounts stay as they are.\n"));
  if (!await confirm({ message: "Sign in now?", default: true })) return false;

  const code = await runClaudeInTerminal(claude, ["--settings", DIRECT_SETTINGS, "auth", "login", "--claudeai"], env, deps);
  if (code !== 0 || (await readClaudeLogin(claude, deps)).state === "signed_out") {
    throw new CliUsageError("Still not signed in to claude.ai. Run cc-router rc again to retry.");
  }
  return true;
}

async function startRemoteControl(args: string[], options: RcOptions, deps: RcDeps): Promise<void> {
  const name = args[0]?.startsWith("-") ? undefined : args[0];
  const passthrough = name === undefined ? args : args.slice(1);
  if (hasOption(passthrough, "--settings")) {
    throw new CliUsageError("cc-router rc needs --settings itself to bypass the router, so it cannot take another one.");
  }
  if (options.continue && options.resume) {
    throw new CliUsageError("Use either --continue or --resume, not both.");
  }

  const env = withoutRouterEnv(deps.env ?? process.env);
  const claude = await resolveClaudeCli(deps).catch((cause: unknown) => {
    throw new CliUsageError("Claude Code CLI not found on PATH. Install it first.", { cause });
  });
  if (!await ensureClaudeLogin(claude, env, deps)) {
    process.exitCode = 1;
    return;
  }

  const unavailable = hasOption(passthrough, "--model") ? undefined : routerOnlyDefault(env);
  console.log(chalk.gray("  Direct session for Remote Control: one account, no failover. Other sessions stay on the router."));
  if (unavailable) {
    console.log(chalk.gray(`  ${unavailable} is only available through the router, so this session uses Claude Code's default model.`));
  }
  process.exitCode = await runClaudeInTerminal(
    claude,
    buildRcArgs({ ...options, name, model: unavailable ? "default" : undefined, passthrough }),
    env,
    deps,
  );
}

export function registerRc(program: Command, deps: RcDeps = {}): void {
  program
    .command("rc")
    .description("Start one Claude Code session past the router, with Remote Control (/rc) on")
    .argument("[args...]", "Session name, then any arguments for Claude Code")
    .option("-c, --continue", "Continue the latest conversation in this folder")
    .option("-r, --resume [id]", "Resume a conversation by id, or pick one")
    // Claude Code's own options pass through. PowerShell drops a bare `--`, so
    // they have to work without one.
    .allowUnknownOption()
    .action(async (args: string[], options: RcOptions) => {
      await startRemoteControl(args, options, deps);
    });
}
