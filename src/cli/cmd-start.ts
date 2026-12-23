import { Option, type Command } from "commander";
import { select, confirm, password as passwordPrompt } from "@inquirer/prompts";
import chalk from "chalk";
import { join, resolve } from "path";
import { PROXY_PORT, LITELLM_PORT, LITELLM_URL, ACCOUNTS_PATH, CONFIG_DIR } from "../config/paths.js";
import {
  accountsFileExists,
  readConfig,
  readConfigStrict,
  writeConfig,
  generateProxySecret,
  type RunPreferences,
} from "../config/manager.js";
import { writeClaudeSettings } from "../utils/claude-config.js";
import { checkForUpdate, performUpdate, PKG_NAME } from "../utils/self-update.js";
import { launchDaemon, waitForHealth } from "../daemon/launcher.js";
import { isProxyRunning, managesPidFile } from "../daemon/pid.js";
import { installService, isServiceInstalled } from "../daemon/service.js";
import { getLocalIPs } from "../utils/network.js";

/**
 * How long service-mode start waits for the proxy to answer after the
 * LaunchAgent/systemd unit is loaded. This must outlast more than daemon
 * startup: a stop→start restart re-bootstraps a label whose process exited
 * moments earlier, and launchd throttles that spawn by up to ~10s (default
 * ThrottleInterval) before the daemon even begins booting. The previous 10s
 * budget ended right as throttled spawns typically landed, reporting
 * "nothing answering" for a service that came up seconds later.
 */
export const SERVICE_HEALTH_TIMEOUT_MS = 30_000;

export function registerStart(program: Command): void {
  program
    .command("start")
    .description("Start the proxy server")
    .option("--foreground", "Run in the foreground (stay in this terminal)")
    .option("--port <port>", "Port to listen on", String(PROXY_PORT))
    .option("--litellm [url]", "Forward to LiteLLM instead of Anthropic directly")
    .option("--accounts <path>", "Path to accounts.json", ACCOUNTS_PATH)
    .option("--reconfigure", "Re-ask run preferences (forget saved preferences)")
    .option("--autostart", "Also start automatically after a reboot (saved for next time)")
    // Internal: what the Windows Run key runs at login (see service.ts).
    .addOption(new Option("--background-service").hideHelp())
    .action(async (opts: {
      foreground?: boolean;
      port: string;
      litellm?: string | boolean;
      accounts: string;
      reconfigure?: boolean;
      autostart?: boolean;
      backgroundService?: boolean;
    }, command: Command) => {
      // A default is not a choice: only what was typed (or set in the
      // environment, for a value the saved preferences may hold) beats them.
      const typed = (name: "port" | "accounts"): boolean => command.getOptionValueSource(name) === "cli";
      const portGiven = typed("port") || process.env["PORT"] !== undefined;
      const accountsGiven = typed("accounts") || process.env["ACCOUNTS_PATH"] !== undefined;

      // Windows login: hand off to the detached, windowless daemon (output in
      // the log file) and exit at once. No prompts: nobody is at this console,
      // and nothing waits for the proxy to answer.
      if (opts.backgroundService) {
        const service = readConfig().runPreferences;
        const launched = await launchDaemon({
          port: parseInt(opts.port, 10),
          accountsPath: accountsGiven ? customAccountsPath(opts.accounts) : service?.accountsPath,
          litellmUrl: service?.litellmUrl,
          quickHandoff: true,
        });
        if (!launched) process.exitCode = 1;
        return;
      }

      // ── Step 0: Check for updates ──────────────────────────────────────────
      await maybeUpdate();

      // ── Step 1: Ensure accounts exist ──────────────────────────────────────
      const savedAccountsPath = opts.foreground || opts.reconfigure ? undefined : readConfig().runPreferences?.accountsPath;
      const accountsPath = accountsGiven ? customAccountsPath(opts.accounts) : savedAccountsPath;
      if (!accountsFileExists(accountsPath)) {
        console.log(chalk.yellow("\n  No accounts configured yet.\n"));
        // Nobody can answer the wizard prompt (a container, CI, a script):
        // it hit the closed stdin, said "Cancelled." and exited 130, and a
        // restart policy looped on that without saying what was missing.
        if (process.stdin.isTTY !== true) {
          console.log(chalk.gray("  Run 'cc-router setup' in a terminal to add accounts, then start again."));
          console.log(chalk.gray("  For Docker: run it on the host, which mounts accounts.json into the container.\n"));
          process.exitCode = 1;
          return;
        }
        const runSetup = await confirm({
          message: "Run the setup wizard now?",
          default: true,
        });
        if (runSetup) {
          const { runSetupWizard } = await import("./cmd-setup.js");
          await runSetupWizard({ addMode: false });
          // After setup, re-check
          if (!accountsFileExists()) {
            console.log(chalk.red("\n✗ Setup did not produce accounts. Cannot start.\n"));
            process.exit(1);
          }
        } else {
          console.log(chalk.gray("  Run 'cc-router setup' when you're ready.\n"));
          return;
        }
      }

      // ── Step 2: Resolve run preferences ────────────────────────────────────
      const cfg = readConfigStrict();

      // --foreground flag overrides everything
      if (opts.foreground) {
        await startForeground(opts);
        return;
      }

      // No terminal to answer the run-mode questions (Docker, CI, scripts):
      // run in the foreground with defaults instead of failing on a prompt.
      // --autostart answers the run-mode question itself.
      if ((!cfg.runPreferences || opts.reconfigure) && !opts.autostart && !canPromptForRunPreferences()) {
        console.log(chalk.gray("  No terminal to ask how to run: starting in the foreground (run 'cc-router start' in a terminal to choose)."));
        await startForeground(opts);
        return;
      }

      // --reconfigure: forget saved preferences
      if (opts.reconfigure) {
        delete cfg.runPreferences;
        writeConfig(cfg);
      }

      let prefs = cfg.runPreferences;

      if (!prefs) {
        // First time: ask the user. With --autostart in a script nobody can
        // answer, so take the defaults and leave Claude Code's settings alone.
        prefs = canPromptForRunPreferences()
          ? await askRunPreferences()
          : { mode: "service", serverMode: false, port: PROXY_PORT, configureClaudeCode: false };
        cfg.runPreferences = prefs;
        writeConfig(cfg);
      }

      if (opts.autostart && prefs.mode !== "service") {
        prefs.mode = "service";
        writeConfig(cfg);
      }

      const port = (portGiven ? parseInt(opts.port, 10) : 0) || prefs.port;
      const litellmUrl = opts.litellm
        ? (typeof opts.litellm === "string" ? opts.litellm : `http://localhost:${LITELLM_PORT}`)
        : LITELLM_URL || prefs.litellmUrl;

      // The service definition is rewritten on every `start`, so what it was
      // installed with has to be saved: a later plain `start` moved it back to
      // the default port and accounts.
      if (prefs.mode === "service") {
        const changed = prefs.port !== port || prefs.accountsPath !== accountsPath || prefs.litellmUrl !== litellmUrl;
        if (changed) {
          prefs.port = port;
          if (accountsPath === undefined) delete prefs.accountsPath; else prefs.accountsPath = accountsPath;
          if (litellmUrl === undefined) delete prefs.litellmUrl; else prefs.litellmUrl = litellmUrl;
          writeConfig(cfg);
        }
      }
      const saved = [
        ...(prefs.port !== PROXY_PORT && prefs.port === port ? [`port ${port}`] : []),
        ...(prefs.accountsPath !== undefined && prefs.accountsPath === accountsPath ? [`accounts ${accountsPath}`] : []),
        ...(prefs.litellmUrl !== undefined && prefs.litellmUrl === litellmUrl ? [`LiteLLM ${litellmUrl}`] : []),
      ];
      if (saved.length > 0) {
        console.log(chalk.gray(`  Saved settings in use: ${saved.join(", ")}. To forget them: cc-router start --reconfigure`));
      }

      // ── Step 3: Handle server mode setup ───────────────────────────────────
      if (prefs.serverMode && !cfg.proxySecret) {
        await maybeSetupPassword(cfg);
      }

      // ── Step 4: Configure Claude Code if not already done ──────────────────
      await ensureClaudeCodeConfigured(prefs, cfg);

      // ── Step 5: Start according to preferences ─────────────────────────────
      if (opts.litellm && typeof opts.litellm !== "string") {
        await ensureLiteLLMRunning();
      }

      if (prefs.mode === "foreground") {
        await startForeground({ port: String(port), litellm: litellmUrl, accounts: accountsPath ?? ACCOUNTS_PATH });
        return;
      }

      if (prefs.mode === "service") {
        if (!await installService({ serverMode: prefs.serverMode, port, accountsPath, litellmUrl })) {
          process.exitCode = 1;
          return;
        }
        // Installing the service is not the same as the proxy being up: if
        // launchd rejects the load, `installService` only warns. Verify, so a
        // failed start is not reported as a success.
        console.log(chalk.gray(`  Waiting for the proxy on port ${port} (a quick restart can be throttled by the service manager)...`));
        if (await waitForHealth(port, SERVICE_HEALTH_TIMEOUT_MS)) {
          console.log(chalk.green(`✓ CC-Router running on port ${port}`));
        } else {
          console.log(chalk.yellow(`\n⚠ Service configured, but nothing answered on port ${port} within ${Math.round(SERVICE_HEALTH_TIMEOUT_MS / 1000)}s.`));
          console.log(chalk.gray(`  It may still come up — check: cc-router status`));
          console.log(chalk.gray(`  If it does not: cc-router logs, then try again: cc-router start`));
          process.exitCode = 1;
          return;
        }
      } else {
        // background mode
        const launched = await launchDaemon({
          port,
          litellmUrl,
          accountsPath,
          serverMode: prefs.serverMode,
        });
        // Not up (busy port, another instance): fail, so `start && claude` stops.
        if (!launched) {
          process.exitCode = 1;
          return;
        }
        if (!isServiceInstalled()) {
          console.log(chalk.gray("  It will not start by itself after a reboot. To change that: cc-router start --autostart"));
        }
      }

      // ── Step 6: Print server mode instructions ─────────────────────────────
      if (prefs.serverMode) {
        printServerModeInstructions(port, cfg.proxySecret);
      }
    });
}

/**
 * An accounts file other than the default one, as an absolute path: the
 * daemon and the service do not run in this directory. `ACCOUNTS_PATH` counts
 * as chosen too, because a service does not inherit this shell's environment.
 */
function customAccountsPath(accounts: string): string | undefined {
  const path = resolve(accounts);
  return path === join(CONFIG_DIR, "accounts.json") ? undefined : path;
}

// ─── Interactive preferences ─────────────────────────────────────────────────

async function askRunPreferences(): Promise<RunPreferences> {
  console.log(chalk.bold(`\n${"━".repeat(40)}\n  First-time setup\n${"━".repeat(40)}\n`));

  const mode = await select({
    message: "How do you want to run CC-Router?",
    choices: [
      { name: "In the background  (recommended — runs silently, auto-restarts)", value: "background" as const },
      { name: "In the foreground  (stays in this terminal, Ctrl+C to stop)", value: "foreground" as const },
    ],
  });

  let autoStart = false;
  if (mode === "background") {
    autoStart = await confirm({
      message: "Start automatically when your computer boots?",
      default: true,
    });
  }

  const serverMode = await confirm({
    message: "Will this machine serve other devices on the network? (server mode)",
    default: false,
  });

  // For local (non-server) mode, ask about auto-configuring Claude Code
  let configureClaudeCode = true;
  if (!serverMode) {
    configureClaudeCode = await confirm({
      message: "Configure Claude Code to use the proxy automatically? (recommended)",
      default: true,
    });
  }

  const prefs: RunPreferences = {
    mode: autoStart ? "service" : mode,
    serverMode,
    port: PROXY_PORT,
    configureClaudeCode,
  };

  console.log(chalk.green(`\n  ✓ Preferences saved. Next time 'cc-router start' will use these automatically.`));
  console.log(chalk.gray(`    Change anytime with: cc-router start --reconfigure\n`));

  return prefs;
}

async function maybeSetupPassword(cfg: ReturnType<typeof readConfig>): Promise<void> {
  console.log(chalk.yellow(
    "\n  Server mode binds the proxy to the network. A password is REQUIRED —" +
    "\n  without it, anyone who can reach the port could use your accounts.\n",
  ));

  const pwChoice = await select({
    message: "Set a proxy password?",
    choices: [
      { name: "Generate automatically  (recommended)", value: "generate" },
      { name: "Enter my own password", value: "manual" },
    ],
  });

  if (pwChoice === "manual") {
    const raw = await passwordPrompt({
      message: "Enter proxy password:",
      validate: (v) => v.trim().length >= 8 || "Minimum 8 characters",
    });
    cfg.proxySecret = raw.trim();
    writeConfig(cfg);
    console.log(chalk.green("  ✓ Password saved.\n"));
    return;
  }

  const secret = generateProxySecret();
  cfg.proxySecret = secret;
  writeConfig(cfg);
  console.log(chalk.yellow("\n  *** Save this password — you cannot recover it later ***"));
  console.log("      " + chalk.bold(secret));
  console.log(chalk.gray("  Clients will need this to connect.\n"));
}

async function ensureClaudeCodeConfigured(
  prefs: RunPreferences,
  cfg: ReturnType<typeof readConfig>,
): Promise<void> {
  // Skip if user opted out (server mode always skips — clients configure themselves)
  if (prefs.configureClaudeCode === false || prefs.serverMode) return;

  try {
    const { readClaudeProxySettings } = await import("../utils/claude-config.js");
    const current = readClaudeProxySettings();
    if (current.baseUrl) return; // already configured

    writeClaudeSettings(prefs.port, `http://localhost:${prefs.port}`);
    console.log(chalk.green("  ✓ Claude Code configured to use the proxy"));
  } catch (err) {
    console.warn(chalk.yellow(`  ⚠ Could not configure Claude Code: ${(err as Error).message}`));
    console.warn(chalk.gray(`    Configure manually: cc-router configure`));
  }
}

// ─── Update check ────────────────────────────────────────────────────────────

/**
 * Whether this start may ask "Update now?". The background daemon and the OS
 * service run `start --foreground` with stdin ignored, so the prompt cannot be
 * answered: inquirer rejects on the closed stdin and the process exits before
 * it binds, which kept the proxy down whenever npm had a newer version. Only an
 * interactive terminal start offers the update; the managed instance still
 * logs the notify-only update notice from the server.
 */
export function canPromptForUpdate(
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTTY: boolean | undefined = process.stdin.isTTY,
): boolean {
  return stdinIsTTY === true && !managesPidFile(env);
}

/** The run-mode questions need someone at the keyboard. */
export function canPromptForRunPreferences(
  stdinIsTTY: boolean | undefined = process.stdin.isTTY,
): boolean {
  return stdinIsTTY === true;
}

async function maybeUpdate(): Promise<void> {
  if (!canPromptForUpdate()) return;
  let check;
  try {
    check = await checkForUpdate(true);  // force fresh check, skip disk cache
    if (!check.updateAvailable) return;
  } catch {
    return; // network check is non-critical
  }

  // From here, errors should be visible
  if (check.diff === "major") {
    console.log(chalk.yellow(`\n  New major version available: v${check.current} → v${check.latest}`));
    console.log(chalk.gray(`  Update manually: npm i -g ${PKG_NAME}@${check.latest}\n`));
    return;
  }

  console.log(chalk.cyan(`\n  Update available: v${check.current} → v${check.latest} (${check.diff})`));
  const doUpdate = await confirm({
    message: "Update now?",
    default: true,
  });
  if (!doUpdate) return;

  try {
    const ok = await performUpdate(check.latest);
    if (ok) {
      console.log(chalk.green("  ✓ Updated. Restarting with new version...\n"));
      const { spawn } = await import("child_process");
      const child = spawn(process.execPath, process.argv.slice(1), {
        stdio: "inherit",
        env: process.env,
      });
      child.on("exit", (code) => process.exit(code ?? 0));
      child.on("error", (err) => {
        console.error(chalk.red(`  Failed to restart after update: ${err.message}`));
        process.exit(1);
      });
      await new Promise(() => {});
    }
  } catch (err) {
    console.error(chalk.yellow(`  ⚠ Update failed: ${(err as Error).message}`));
    console.log(chalk.gray("  Continuing with current version.\n"));
  }
}

// ─── Server mode instructions ────────────────────────────────────────────────

function printServerModeInstructions(port: number, secret?: string): void {
  const ips = getLocalIPs();
  const ip = ips[0] ?? "<your-ip>";

  console.log(chalk.bold.cyan(`\n  ┌${"─".repeat(56)}┐`));
  console.log(chalk.bold.cyan(`  │  Server mode active — clients can connect with:      │`));
  console.log(chalk.bold.cyan(`  ├${"─".repeat(56)}┤`));
  console.log(chalk.cyan(`  │                                                        │`));
  console.log(chalk.cyan(`  │  ${chalk.white(`cc-router client connect http://${ip}:${port}`)}${" ".repeat(Math.max(0, 38 - ip.length - String(port).length))}│`));
  if (secret) {
    console.log(chalk.cyan(`  │    ${chalk.gray(`--secret ${secret}`)}${" ".repeat(Math.max(0, 43 - secret.length))}│`));
  }
  console.log(chalk.cyan(`  │                                                        │`));
  console.log(chalk.cyan(`  │  Or manually in ~/.claude/settings.json:               │`));
  console.log(chalk.cyan(`  │  ${chalk.gray(`{`)}                                                     │`));
  console.log(chalk.cyan(`  │    ${chalk.gray(`"env": {`)}                                             │`));
  console.log(chalk.cyan(`  │      ${chalk.gray(`"ANTHROPIC_BASE_URL": "http://${ip}:${port}"`)}${" ".repeat(Math.max(0, 30 - ip.length - String(port).length))}│`));
  if (secret) {
    console.log(chalk.cyan(`  │      ${chalk.gray(`"ANTHROPIC_AUTH_TOKEN": "${secret}"`)}${" ".repeat(Math.max(0, 30 - secret.length))}│`));
  } else {
    console.log(chalk.cyan(`  │      ${chalk.gray(`"ANTHROPIC_AUTH_TOKEN": "proxy-managed"`)}            │`));
  }
  console.log(chalk.cyan(`  │    ${chalk.gray(`}`)}                                                    │`));
  console.log(chalk.cyan(`  │  ${chalk.gray(`}`)}                                                      │`));
  console.log(chalk.bold.cyan(`  └${"─".repeat(56)}┘\n`));

  // Plaintext-HTTP warning: the proxy speaks HTTP only. Over a non-loopback
  // link the proxy secret and every prompt/response travel in the clear.
  console.log(chalk.yellow.bold("  ⚠ This link is plain HTTP — not encrypted."));
  console.log(chalk.yellow(
    `    The password above and all prompts/responses are sent in cleartext and\n` +
    `    can be read by anyone on the network path. For anything beyond a trusted\n` +
    `    LAN, put CC-Router behind a TLS-terminating reverse proxy (Caddy, nginx,\n` +
    `    Cloudflare Tunnel) and hand clients the https:// URL.\n` +
    `    See: docs/security.md → "Transport security (TLS)".\n`,
  ));
}

// ─── Foreground start (direct server import) ────────────────────────────────

async function startForeground(opts: {
  port: string;
  litellm?: string | boolean;
  accounts: string;
}): Promise<void> {
  const litellmUrl = opts.litellm
    ? (typeof opts.litellm === "string" ? opts.litellm : `http://localhost:${LITELLM_PORT}`)
    : undefined;

  if (opts.litellm && typeof opts.litellm !== "string") {
    await ensureLiteLLMRunning();
  }

  // Apply server mode env if configured
  const cfg = readConfig();
  if (cfg.runPreferences?.serverMode && !process.env["HOST"]) {
    process.env["HOST"] = "0.0.0.0";
  }

  const { startServer } = await import("../proxy/server.js");
  await startServer({
    port: parseInt(opts.port, 10),
    litellmUrl,
    accountsPath: opts.accounts !== ACCOUNTS_PATH ? opts.accounts : undefined,
  });
}

// ─── LiteLLM Docker helper ──────────────────────────────────────────────────

async function ensureLiteLLMRunning(): Promise<void> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const litellmUrl = `http://localhost:${LITELLM_PORT}`;
  try {
    const res = await fetch(`${litellmUrl}/health`, { signal: AbortSignal.timeout(1_000) });
    if (res.ok) {
      console.log(chalk.green(`✓ LiteLLM already running at ${litellmUrl}`));
      return;
    }
  } catch { /* not running */ }

  console.log(chalk.cyan("Starting LiteLLM via Docker..."));
  try {
    await execFileAsync("docker", ["info"]);
  } catch {
    console.error(chalk.red("✗ Docker is not running. Start Docker Desktop first."));
    console.error(chalk.gray("  Or pass a custom LiteLLM URL: cc-router start --litellm http://your-host:4000"));
    process.exit(1);
  }

  try {
    const { spawn } = await import("child_process");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("docker", ["compose", "up", "-d", "litellm"], { stdio: "inherit" });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
    });
    console.log(chalk.green(`✓ LiteLLM starting at ${litellmUrl}/ui`));
  } catch (err) {
    console.error(chalk.red("✗ Failed to start LiteLLM:"), (err as Error).message);
    process.exit(1);
  }
}
