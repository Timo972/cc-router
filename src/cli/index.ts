#!/usr/bin/env node
import { Command } from "commander";
import { registerSetup } from "./cmd-setup.js";
import { registerStart } from "./cmd-start.js";
import { registerStop, registerRevert } from "./cmd-stop.js";
import { registerUsage } from "./cmd-usage.js";
import { registerStatus } from "./cmd-status.js";
import { registerAccounts } from "./cmd-accounts.js";
import { registerConfigure } from "./cmd-configure.js";
import { registerDocker } from "./cmd-docker.js";
import { registerUpdate } from "./cmd-update.js";
import { registerClient } from "./cmd-client.js";
import { registerTelemetry } from "./cmd-telemetry.js";
import { registerLogs } from "./cmd-logs.js";
import { registerModels } from "./cmd-models.js";
import { registerCliTargets } from "./cmd-cli-targets.js";
import { registerRc } from "./cmd-rc.js";
import { getCurrentVersion, checkForUpdate } from "../utils/self-update.js";
import { printUpdateBannerToStderr, shouldShowUpdateBanner } from "./update-banner.js";
import { recordApplicationStart, shutdownTelemetryWithin } from "../telemetry/facade.js";
import { isTelemetryTracingActive } from "../telemetry/runtime.js";
import { describeExpectedCliError } from "./cli-errors.js";

const program = new Command();

program
  .name("cc-router")
  .description(
    "Round-robin proxy for Claude Max and ChatGPT/Codex subscriptions, with a Grok CLI overview."
  )
  .version(getCurrentVersion())
  .addHelpText("after", `
Examples:
  $ cc-router setup              # First-time wizard: extract tokens + configure Claude Code
  $ cc-router start              # Start proxy (asks preferences on first run, then remembers)
  $ cc-router start --foreground # Start in foreground (this terminal)
  $ cc-router start --reconfigure# Re-ask run preferences
  $ cc-router stop               # Stop proxy (offers to remove auto-start / config)
  $ cc-router status             # Live dashboard with account stats
  $ cc-router usage              # Persistent token usage and its API-equivalent cost
  $ cc-router models list        # List dynamically discovered provider models
  $ cc-router logs               # View proxy logs (background mode)
  $ cc-router accounts list      # Show Claude, ChatGPT, and Grok accounts
  $ cc-router accounts login     # Sign in to a Claude, OpenAI or Grok account
  $ cc-router accounts reauth <id>   # Sign an existing account in again, same id
  $ cc-router revert             # Restore Claude Code to normal (remove all proxy config)
  $ cc-router docker up          # Full stack: cc-router + LiteLLM in Docker
  $ cc-router client connect <url>   # Route Claude Code through a remote CC-Router
  $ cc-router cli claude stop        # Point Claude Code at native auth (proxy stays up)
  $ cc-router cli claude resume      # Point Claude Code back at the running proxy
  $ cc-router rc                     # One session past the router, with Remote Control (/rc)
  $ cc-router rc --continue          # Same, continuing the latest conversation here
  $ cc-router cli codex start        # Point Codex CLI at the running proxy
  $ cc-router cli                    # Show Claude Code + Codex routing state
`);

registerSetup(program);
registerStart(program);
registerStop(program);
registerRevert(program);
registerStatus(program);
registerUsage(program);
registerModels(program);
registerAccounts(program);
registerConfigure(program);
registerCliTargets(program);
registerRc(program);
registerDocker(program);
registerUpdate(program);
registerClient(program);
registerTelemetry(program);
registerLogs(program);

// Background update check: fires on interactive CLI invocations and uses a 6h
// disk cache, so it's essentially free after the first check. Notify on
// process exit, on stderr, and never into piped or --json output.
if (shouldShowUpdateBanner(process.argv, process.env, process.stdout.isTTY)) {
  checkForUpdate().then((check) => {
    if (check.updateAvailable) {
      process.on("exit", () => printUpdateBannerToStderr(check));
    }
  }).catch(() => { /* silent */ });
}

// Claimed only once a command action runs: Commander exits synchronously for
// --version/--help before any action, which would otherwise consume the
// one-time first-start claim without ever draining it.
program.hook("preAction", () => { recordApplicationStart(); });

// Short-lived commands get a bounded flush of whatever they queued. Commands
// that call process.exit() early simply lose their in-flight telemetry. A
// `start` that is serving requests keeps its runtime: startServer() resolves
// once it is listening, and its signal handler owns telemetry shutdown.
void program.parseAsync()
  // A missing `claude` binary, a sign-in the operator closed, a mistyped
  // provider or Ctrl+C at a prompt is news, not a crash: one line, no stack.
  // Anything else is rethrown untouched so a real bug still surfaces in full.
  .catch((error: unknown) => {
    const expected = describeExpectedCliError(error);
    if (!expected) throw error;
    console.error(expected.message);
    process.exitCode = expected.exitCode;
  })
  .finally(() => {
    if (isTelemetryTracingActive()) return undefined;
    return shutdownTelemetryWithin(500);
  });
