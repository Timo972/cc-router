import chalk from "chalk";
import { writeClaudeSettings, removeClaudeSettings, readClaudeProxySettings } from "./claude-config.js";
import {
  writeCodexRouterConfig,
  writeCodexRouterConfigFromClient,
  removeCodexRouterConfig,
  readCodexRouterConfig,
  codexBaseUrlFromRouterUrl,
  syncCodexTokenEnvKey,
  CODEX_TOKEN_ENV_KEY,
  type WriteCodexRouterConfigResult,
} from "./codex-config.js";
import { readConfig } from "../config/manager.js";
import { PROXY_PORT, CLAUDE_SETTINGS_PATH } from "../config/paths.js";

export interface ClaudeRoutingStatus {
  target: "claude";
  enabled: boolean;
  baseUrl?: string;
  model?: string;
  path: string;
}

export interface CodexRoutingStatus {
  target: "codex";
  enabled: boolean;
  baseUrl?: string;
  model?: string;
  modelProvider?: string;
  path: string;
}

export interface CliRoutingChange {
  changed: boolean;
  enabled: boolean;
  baseUrl?: string;
  path?: string;
  /** The variable Codex must find the proxy secret in, when one is needed. */
  tokenEnvKey?: string;
}

function configuredPort(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit)) return explicit;
  return readConfig().runPreferences?.port ?? PROXY_PORT;
}

/**
 * Points Codex at the router on this machine. A proxySecret (always set in
 * server mode) puts every request behind the proxy's auth check, so Codex has
 * to send it: env_key names the variable Codex reads it from. Without a
 * secret no env_key is written, since Codex refuses to start while the
 * variable env_key names is unset.
 */
export function writeLocalCodexRouterConfig(port: number, defaultModel?: string): WriteCodexRouterConfigResult {
  return writeCodexRouterConfig({
    baseUrl: `http://localhost:${port}/v1`,
    defaultModel,
    tokenEnvKey: readConfig().proxySecret ? CODEX_TOKEN_ENV_KEY : undefined,
  });
}

/** How to hand Codex the proxy secret, for each common shell. Never prints the secret. */
export function printCodexTokenReminder(envKey: string): void {
  console.log(chalk.yellow(`  Codex auth: set ${envKey} to your cc-router proxy secret before running codex.`));
  console.log(chalk.gray(`    bash/zsh:   export ${envKey}="<your-cc-router-secret>"`));
  console.log(chalk.gray(`    PowerShell: $env:${envKey} = "<your-cc-router-secret>"`));
  console.log(chalk.gray(`    cmd:        set "${envKey}=<your-cc-router-secret>"`));
}

const LOCAL_ROUTER_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i;

/**
 * Call after a router secret was set, changed or removed: Codex gets a 401
 * when its config lacks env_key, and refuses to start when env_key names a
 * variable that is no longer set. `local` is this machine's proxySecret,
 * `remote` the secret of the router this machine is a client of; only the one
 * behind the URL in the Codex config matters.
 *
 * Never throws. The new secret is already saved, so a Codex config that
 * cannot be updated is worth a hint, not a failed command.
 */
export function syncCodexAfterSecretChange(changed: "local" | "remote"): void {
  try {
    const { baseUrl } = readCodexRouterConfig();
    if (!baseUrl) return;
    const cfg = readConfig();
    const remoteUrl = cfg.client?.remoteUrl;
    const usesRemote = remoteUrl !== undefined && baseUrl === codexBaseUrlFromRouterUrl(remoteUrl);

    if (changed === "local" && usesRemote) {
      console.log(chalk.gray(`  Codex uses the router at ${remoteUrl}, so its config was not changed.`));
      console.log(chalk.gray(`  If that router has a new password: cc-router client connect ${remoteUrl} --secret <secret>`));
      return;
    }
    if (changed === "remote" ? !usesRemote : !LOCAL_ROUTER_URL.test(baseUrl)) return;

    const secret = changed === "remote" ? cfg.client?.remoteSecret : cfg.proxySecret;
    const result = syncCodexTokenEnvKey(Boolean(secret));
    if (result.changed) {
      console.log(chalk.green(secret
        ? `✓ Codex now sends the password (added env_key to ${result.path})`
        : `✓ Codex no longer sends a password (removed env_key from ${result.path})`));
    }
    if (secret && result.envKey) printCodexTokenReminder(result.envKey);
  } catch (err) {
    console.log(chalk.yellow(`  Could not update the Codex config: ${err instanceof Error ? err.message : String(err)}`));
    console.log(chalk.gray("  Fix the file, then run: cc-router cli codex start"));
  }
}

export function readClaudeRouting(): ClaudeRoutingStatus {
  const current = readClaudeProxySettings();
  return {
    target: "claude",
    enabled: Boolean(current.baseUrl),
    baseUrl: current.baseUrl,
    model: current.model,
    path: CLAUDE_SETTINGS_PATH,
  };
}

export function readCodexRouting(): CodexRoutingStatus {
  const current = readCodexRouterConfig();
  return {
    target: "codex",
    enabled: current.configured,
    baseUrl: current.baseUrl,
    model: current.model,
    modelProvider: current.modelProvider,
    path: current.path,
  };
}

export function setClaudeRouting(enabled: boolean, opts: { port?: number; model?: string } = {}): CliRoutingChange {
  const current = readClaudeRouting();
  if (!enabled) {
    if (!current.enabled) return { changed: false, enabled: false, path: current.path };
    removeClaudeSettings();
    return { changed: true, enabled: false, path: current.path };
  }

  const cfg = readConfig();
  const port = configuredPort(opts.port);
  if (cfg.client?.remoteUrl) {
    writeClaudeSettings(0, cfg.client.remoteUrl, cfg.client.remoteSecret ?? "proxy-managed", opts.model);
    return { changed: true, enabled: true, baseUrl: cfg.client.remoteUrl, path: current.path };
  }
  writeClaudeSettings(port, undefined, undefined, opts.model);
  return { changed: true, enabled: true, baseUrl: `http://localhost:${port}`, path: current.path };
}

export function setCodexRouting(enabled: boolean, opts: { port?: number; model?: string } = {}): CliRoutingChange {
  const current = readCodexRouting();
  if (!enabled) {
    if (!current.enabled) return { changed: false, enabled: false, path: current.path };
    const result = removeCodexRouterConfig();
    return { changed: result.removed, enabled: false, path: result.path };
  }

  const cfg = readConfig();
  const port = configuredPort(opts.port);
  if (cfg.client?.remoteUrl) {
    const result = writeCodexRouterConfigFromClient(cfg, { defaultModel: opts.model });
    return {
      changed: true,
      enabled: true,
      baseUrl: codexBaseUrlFromRouterUrl(cfg.client.remoteUrl),
      path: result.path,
      tokenEnvKey: result.tokenEnvKey,
    };
  }
  const result = writeLocalCodexRouterConfig(port, opts.model);
  return {
    changed: true,
    enabled: true,
    baseUrl: `http://localhost:${port}/v1`,
    path: result.path,
    tokenEnvKey: result.tokenEnvKey,
  };
}
