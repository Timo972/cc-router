import { finishUsageAttempt } from "./stats.js";
import { startUsageRuntime } from "../usage/runtime.js";
import { createUsageRouter } from "../usage/http.js";
import { usageDirectoryForAccounts, withUsageRename } from "../usage/account-lifecycle.js";
import { consumeCodexResetCredit, type CodexResetResult } from "../providers/openai/usage-reset.js";
import { createUsageResetHandler } from "./account-usage-reset.js";
import { createClaudeResetConsumer } from "./claude-usage-reset.js";
import { publicLimitResets, type PublicLimitResets } from "./public-limit-resets.js";
import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import { ServerResponse } from "http";
import { timingSafeEqual } from "crypto";
import type { IncomingMessage } from "http";
import type { Socket } from "net";
import type { Request, Response } from "express";
import { EmptyPoolError, NoEligibleAccountError, TokenPool } from "./token-pool.js";
import { expireTokenOnlyAccount, hasPendingAnthropicCredentialWrite, needsRefresh, refreshAccountIfCurrent, refreshAccountsOnce, refreshAfterUpstream401, saveAccounts, startRefreshLoop, waitForAllAccountRefreshes } from "./token-refresher.js";
import { createAccountRefreshRunner, type AccountRefreshResult } from "./account-refresh.js";
import { loadAccounts, loadOpenAIAccounts, saveOpenAIAccountsToPath, accountsFileExists, readAccountsFromPath, readConfig, writeConfig, getAutoFailoverEnabled, getProxyRequestTimeoutMs, migrateLegacyAccountProviders, setProviderAccountsEnabled, upsertAccountRecord, removeAccountRecordById } from "../config/manager.js";
import { createRefreshAllRunner, describeRefreshAll, refreshAllAccounts } from "./pool-refresh.js";
import { checkForUpdate, performUpdate, restartSelf, printUpdateBanner, getCurrentVersion } from "../utils/self-update.js";
import {
  annotateActiveSpan,
  httpOutcome,
  modelFamilyOf,
  recordProxyStarted,
  runtimeMode,
  shutdownTelemetryWithin,
  startProxyHeartbeat,
  telemetryRequestMiddleware,
} from "../telemetry/facade.js";
import { startTelemetryRuntime } from "../telemetry/runtime.js";
import { logRoute, logError, logStartup } from "./logger.js";
import { createLocalRoutingErrorLog, stats } from "./stats.js";
import type { LogEntry } from "./stats.js";
import { applyRateLimitHeaders } from "../providers/anthropic/rate-limit-headers.js";
import { mountAnthropicMessagesRoute, withOAuthBeta } from "./anthropic-messages-route.js";
import { PROXY_PORT, LITELLM_URL, ACCOUNTS_PATH } from "../config/paths.js";
import { loadGrokHealthSnapshots, type GrokAccountSnapshot } from "../providers/xai/overview.js";
import { writePid, removePid, managesPidFile } from "../daemon/pid.js";
import { acquireInstanceLock } from "../daemon/instance-lock.js";
import { describeInstanceConflict, describeListenError, describePortInUse, portHoldersWithin, startupConflictExitCode } from "../daemon/startup-conflict.js";
import { listListeningPids } from "../daemon/launcher.js";
import { presentsShutdownToken, registerShutdownRoute, settleWithin, SHUTDOWN_PATH, shutdownSignals } from "../daemon/shutdown.js";
import type { Account, AccountRateLimits, AccountRecord } from "./types.js";
import { isTokenOnly } from "./types.js";
import { applyOpenAIAccountPatch, validateAccountPatchBody } from "./account-patch.js";
import { validateAccountPostBody } from "./account-post-validation.js";
import { AccountRenameConflictError, renameAccountTransaction } from "./account-rename.js";
import {
  hasPendingCredentialWrite,
  markOpenAICredentialsPersisted,
  needsOpenAIRefresh,
  prepareOpenAIAccountForRequest,
  refreshOpenAIAccountsOnce,
  refreshAndPersistOpenAIAccount,
  startOpenAIRefreshLoop,
  waitForOpenAIRefreshes,
  type OpenAISubscriptionAccount,
} from "../providers/openai/token-refresher.js";
import { createOpenAIAccount } from "../providers/openai/account-state.js";
import type { OpenAIAccount } from "../providers/openai/account-state.js";
import { OpenAITokenPool } from "../providers/openai/token-pool.js";
import type { OpenAICooldownView } from "../providers/openai/token-pool.js";
import { DEFAULT_CODEX_LIMIT_ID } from "../providers/openai/usage.js";
import type { CodexLimitBucket, CodexRateWindow } from "../providers/openai/usage.js";
import { mountResponsesRoutes } from "./responses-server.js";
import { mountMessagesCrossProviderRoute } from "./messages-cross-route.js";
import { mountModelsRoute } from "./models-server.js";
import { installProcessGuards } from "./process-guards.js";
import { createJsonErrorMiddleware } from "./error-middleware.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import chalk from "chalk";
import { SessionRouter } from "./session-router.js";
import type { RoutedAccountLease } from "./session-router.js";
import { registerSessionResolveRoute } from "./session-resolve.js";
import { createAnthropicProxy } from "./anthropic-proxy.js";
import { AnthropicUsageRefresher } from "../providers/anthropic/usage-refresher.js";
import { OpenAIUsageRefresher } from "../providers/openai/usage-fetch.js";
import { attachAnthropicResponseCapture } from "./anthropic-response-capture.js";
import { canUseExtraUsage } from "../providers/anthropic/usage.js";
import {
  applyUpstreamFailureRoutingDetailed,
  reconcileAmbiguousRateLimitCooldown,
  routeFailureDetails,
  routeReasonDetails,
} from "./lease-lifecycle.js";
import { persistProviderEnabledState } from "./provider-routing.js";
import {
  accountDeletionStatusCode,
  deleteAnthropicAccountTransaction,
  deleteOpenAIAccountTransaction,
} from "./account-deletion.js";
import { addOpenAIAccountTransaction } from "./account-add.js";
import {
  accountReplacementStatusCode,
  replaceAnthropicAccountTransaction,
  replaceOpenAIAccountTransaction,
} from "./account-replace.js";
import {
  createAnthropicRefreshMiddleware,
  createAnthropicRoutingMiddleware,
} from "./anthropic-routing.js";
import { createAllowanceView } from "./allowance.js";
import { createRequestGuard, stripProxySecretHeaders } from "./request-guard.js";
import { AccountInfoCache } from "./account-info-cache.js";
import type { AccountInfoSource } from "../providers/account-info-fetch.js";
import { loadXaiAccounts, type AccountProvider } from "../config/manager.js";

/** Upper bound on how long a shutdown waits for token refreshes in flight. */
const REFRESH_SHUTDOWN_DEADLINE_MS = 15_000;
/** Upper bound on how long a shutdown may wait for telemetry to drain. */
const TELEMETRY_SHUTDOWN_DEADLINE_MS = 1_000;

/** How often a busy secondary loopback bind ([::1]:<port>) is retried. */
const SECONDARY_BIND_RETRY_MS = 2_000;

// Augment Request to carry the selected account and pending log entry
declare module "express-serve-static-core" {
  interface Request {
    _ccAccount?: Account;
    _ccRoute?: RoutedAccountLease;
    _ccReleaseLease?: () => void;
    _startTime?: number;
    _pendingLog?: Partial<LogEntry>;
  }
}

export interface ServerOptions {
  port?: number;
  /** Forward to LiteLLM. If not set, goes directly to Anthropic. */
  litellmUrl?: string;
  accountsPath?: string;
}

export interface HealthAccountView {
  id: string;
  provider: "anthropic_subscription" | "openai_subscription" | "xai_subscription";
  enabled: boolean;
  healthy: boolean;
  busy: boolean;
  inFlightRequests: number;
  activeSessions: number;
  requestCount: number;
  errorCount: number;
  expiresInMs: number;
  lastUsedMs: number;
  lastRefreshMs: number;
  rateLimits?: PublicAccountRateLimits;
  sessionLimitPercent?: number;
  weeklyLimitPercent?: number;
  cooldownUntilMs?: number;
  globalCooldownUntilMs?: number;
  modelCooldowns?: PublicModelCooldown[];
  codexRateLimits?: PublicCodexRateLimits;
  /** True while an OpenAI account's rotated credentials are live in memory but
   *  not yet on disk, because a save failed and is still being retried. The
   *  account keeps serving traffic — the token works — but a restart before
   *  the write lands would fall back to the old refresh token, which the
   *  provider already invalidated, and require re-authentication. */
  credentialsPendingWrite?: boolean;
  /** True when this account's refresh token was terminally rejected by the
   *  provider (Anthropic `invalid_grant`). The account can never recover on
   *  its own — the refresh loop deliberately stops retrying it — so this is
   *  what separates "needs the operator to re-authenticate" from an ordinary
   *  expired access token that the next refresh tick will replace. */
  authExpired?: boolean;
  /** True for an Anthropic account whose credential has no refresh token (a
   *  `claude setup-token` credential). It can never be refreshed, so when it
   *  expires the only recovery is re-authentication. */
  tokenOnly?: true;
  /** Safe runtime-only OAuth routing state; no provider response details or
   * credentials are exposed through health. */
  authState?: "ok" | "quarantined";
  authFailure?: "permanent" | "transient";
  /** Spend-tier from the Grok CLI access-token claims. Dashboard-only. */
  xai?: { tier: number };
}

export interface PublicCodexWindow {
  utilization: number;   // clamped 0..1
  resetAt: number;       // Unix seconds, 0 unknown
  windowMinutes: number; // 0 unknown
}

export interface PublicCodexBucket {
  limitId: string;         // /^[a-z0-9_]{1,64}$/ else "unknown"
  label: string;           // sanitized limitName, fallback limitId
  primary?: PublicCodexWindow;
  secondary?: PublicCodexWindow;
  cooldownUntilMs: number; // 0 when not cooling
}

export interface PublicCodexRateLimits {
  status: "ok" | "rate_limited";
  plan: string; // sanitized, "" when unknown
  buckets: PublicCodexBucket[]; // default bucket first, max 8
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string };
  resetCredits?: { available: number };
  lastUpdated: number;
}

export interface PublicRateLimitWindow {
  utilization: number;
  resetAt: number;
}

export interface PublicModelRateLimit {
  modelFamily: string;
  displayName: string;
  utilization: number;
  resetAt: number;
  active: boolean;
  severity: "" | "warning" | "critical" | "unknown";
}

export interface PublicUsageSnapshot {
  fiveHour?: PublicRateLimitWindow;
  sevenDay?: PublicRateLimitWindow;
  modelLimits: PublicModelRateLimit[];
  extraUsage?: { enabled: boolean; spendLimitReached: boolean; usable: boolean };
  limitResets?: PublicLimitResets;
  fetchedAt: number;
  fetchStatus: "fresh" | "stale" | "unavailable";
}

export interface PublicAccountRateLimits {
  status: "allowed" | "rate_limited" | "unknown";
  fiveHourUtil: number;
  fiveHourReset: number;
  sevenDayUtil: number;
  sevenDayReset: number;
  claim: string;
  plan: string;
  requestsLimit: number;
  lastUpdated: number;
  usage?: PublicUsageSnapshot;
}

export interface PublicModelCooldown {
  modelFamily: string;
  untilMs: number;
}

export interface AccountRoutingMetrics {
  inFlightRequests: number;
  activeSessions: number;
  coolingDown: boolean;
  cooldownUntilMs?: number;
  globalCooldownUntilMs?: number;
  modelCooldowns?: PublicModelCooldown[];
}

type RoutingMetricsResolver = (accountId: string) => AccountRoutingMetrics;

const zeroRoutingMetrics: RoutingMetricsResolver = () => ({
  inFlightRequests: 0,
  activeSessions: 0,
  coolingDown: false,
  cooldownUntilMs: 0,
});

export interface OperationalStatus {
  mode: string;
  target: string;
  auth: { required: boolean };
  providers: {
    anthropic: ProviderOperationalStatus;
    openai: ProviderOperationalStatus;
    xai: ProviderOperationalStatus;
  };
  endpoints: {
    health: string;
    accounts: string;
    allowance: string;
    refresh: string;
    accountRefresh: string;
    messages: string;
    responses: string;
    models: string;
  };
  routing: {
    anthropicDefaultModel?: string;
    openAIDefaultModel?: string;
    anthropicAliases: string[];
    openAIAliases: string[];
  };
  capabilities: {
    anthropicMessages: boolean;
    openAIResponses: boolean;
    crossProviderMessages: boolean;
    dynamicModels: boolean;
    accountManagement: boolean;
  };
}

export interface ProviderOperationalStatus {
  configured: boolean;
  accounts: number;
  healthy: number;
  enabled: number;
}

export function createOperationalStatus(opts: {
  mode: string;
  target: string;
  authRequired: boolean;
  accounts: HealthAccountView[];
  modelRouting?: ModelRoutingConfig;
}): OperationalStatus {
  const anthropicAccounts = opts.accounts.filter(a => a.provider === "anthropic_subscription");
  const openAIAccounts = opts.accounts.filter(a => a.provider === "openai_subscription");
  const xaiAccounts = opts.accounts.filter(a => a.provider === "xai_subscription");
  const modelRouting = opts.modelRouting ?? {};

  return {
    mode: opts.mode,
    target: opts.target,
    auth: { required: opts.authRequired },
    providers: {
      anthropic: providerStatus(anthropicAccounts),
      openai: providerStatus(openAIAccounts),
      xai: providerStatus(xaiAccounts),
    },
    endpoints: {
      health: "/cc-router/health",
      accounts: "/cc-router/accounts",
      allowance: "/cc-router/allowance",
      refresh: "/cc-router/refresh",
      accountRefresh: "/cc-router/accounts/:id/refresh",
      messages: "/v1/messages",
      responses: "/v1/responses",
      models: "/v1/models",
    },
    routing: {
      anthropicDefaultModel: modelRouting.anthropicDefaultModel,
      openAIDefaultModel: modelRouting.openAIDefaultModel,
      anthropicAliases: Object.keys(modelRouting.anthropicAliases ?? {}).sort(),
      openAIAliases: Object.keys(modelRouting.openAIAliases ?? {}).sort(),
    },
    capabilities: {
      anthropicMessages: anthropicAccounts.length > 0,
      openAIResponses: openAIAccounts.length > 0,
      crossProviderMessages: openAIAccounts.length > 0,
      dynamicModels: true,
      accountManagement: true,
    },
  };
}

export function createHealthAccountViews(
  anthropicAccounts: Account[],
  openAIAccounts: OpenAIAccount[],
  resolveRoutingMetrics: RoutingMetricsResolver = zeroRoutingMetrics,
  resolveOpenAIRouting?: (accountId: string) => { metrics: AccountRoutingMetrics; cooldowns: OpenAICooldownView },
  xaiAccounts: GrokAccountSnapshot[] = [],
): HealthAccountView[] {
  return [
    ...anthropicAccounts.map(account => (
      publicAnthropicAccountView(account, resolveRoutingMetrics(account.id))
    )),
    ...openAIAccounts.map(account => publicOpenAIAccountView(
      account,
      resolveOpenAIRouting?.(account.id) ?? { metrics: zeroRoutingMetrics(account.id), cooldowns: { globalUntilMs: 0, bucketCooldowns: [] } },
    )),
    ...xaiAccounts.map(publicXaiAccountView),
  ];
}

function publicXaiAccountView(account: GrokAccountSnapshot): HealthAccountView {
  return {
    id: account.id,
    provider: "xai_subscription",
    enabled: true,
    healthy: account.healthy,
    busy: account.busy,
    inFlightRequests: 0,
    activeSessions: account.activeSessions,
    requestCount: account.requestCount,
    errorCount: 0,
    expiresInMs: account.expiresInMs,
    lastUsedMs: 0,
    lastRefreshMs: 0,
    ...(account.tier !== undefined ? { xai: { tier: account.tier } } : {}),
  };
}

function publicAnthropicAccountView(
  a: Account,
  metrics: AccountRoutingMetrics,
): HealthAccountView {
  return {
    id: a.id,
    provider: "anthropic_subscription",
    enabled: a.enabled,
    sessionLimitPercent: a.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent,
    // `authExpired` is checked here rather than relying on `healthy` alone:
    // a dead refresh token must never read as healthy regardless of which
    // code path last touched the flag. Mirrors the OpenAI view's treatment
    // of `authState === "quarantined"`.
    healthy: a.enabled !== false && a.healthy && a.authExpired !== true,
    ...(a.authExpired ? { authExpired: true as const } : {}),
    ...(a.tokens.refreshToken ? {} : { tokenOnly: true as const }),
    // Rotated credentials in use but not on disk yet: the dashboard shows
    // "unsaved", the same marker as for OpenAI accounts.
    ...(hasPendingAnthropicCredentialWrite(a) ? { credentialsPendingWrite: true as const } : {}),
    busy: a.busy || metrics.coolingDown,
    cooldownUntilMs: metrics.cooldownUntilMs ?? 0,
    globalCooldownUntilMs: metrics.globalCooldownUntilMs ?? 0,
    modelCooldowns: publicModelCooldowns(metrics.modelCooldowns),
    inFlightRequests: metrics.inFlightRequests,
    activeSessions: metrics.activeSessions,
    requestCount: a.requestCount,
    errorCount: a.errorCount,
    expiresInMs: a.tokens.expiresAt - Date.now(),
    lastUsedMs: a.lastUsed,
    lastRefreshMs: a.lastRefresh,
    rateLimits: publicRateLimits(a.rateLimits),
  };
}

function publicRateLimits(rateLimits: AccountRateLimits): PublicAccountRateLimits {
  return {
    status: rateLimits.status,
    fiveHourUtil: publicUtilization(rateLimits.fiveHourUtil),
    fiveHourReset: publicTimestamp(rateLimits.fiveHourReset),
    sevenDayUtil: publicUtilization(rateLimits.sevenDayUtil),
    sevenDayReset: publicTimestamp(rateLimits.sevenDayReset),
    claim: publicRepresentativeClaim(rateLimits.claim),
    plan: publicPlan(rateLimits.plan),
    requestsLimit: publicNonNegativeInteger(rateLimits.requestsLimit),
    lastUpdated: publicTimestamp(rateLimits.lastUpdated),
    ...(rateLimits.usage ? { usage: publicUsageSnapshot(rateLimits.usage) } : {}),
  };
}

function publicUsageSnapshot(usage: NonNullable<AccountRateLimits["usage"]>): PublicUsageSnapshot {
  return {
    ...(usage.fiveHour ? { fiveHour: publicWindow(usage.fiveHour) } : {}),
    ...(usage.sevenDay ? { sevenDay: publicWindow(usage.sevenDay) } : {}),
    modelLimits: usage.modelLimits.slice(0, 12).map(limit => ({
      modelFamily: publicModelFamily(limit.modelFamily),
      displayName: publicDisplayName(limit.displayName),
      utilization: publicUtilization(limit.utilization),
      resetAt: publicTimestamp(limit.resetAt),
      active: limit.active === true,
      severity: publicSeverity(limit.severity),
    })),
    ...(usage.extraUsage ? {
      extraUsage: {
        enabled: usage.extraUsage.enabled === true,
        spendLimitReached: usage.extraUsage.spendLimitReached === true,
        usable: usage.fetchStatus === "fresh" && canUseExtraUsage(usage.extraUsage),
      },
    } : {}),
    ...(usage.limitResets ? { limitResets: publicLimitResets(usage.limitResets) } : {}),
    fetchedAt: publicTimestamp(usage.fetchedAt),
    fetchStatus: usage.fetchStatus,
  };
}

// An unreported utilization surfaces as 0 here, which is what the dashboard
// has always shown for it; only release decisions need the distinction.
function publicWindow(window: { utilization?: number; resetAt: number }): PublicRateLimitWindow {
  return { utilization: publicUtilization(window.utilization), resetAt: publicTimestamp(window.resetAt) };
}

function publicModelCooldowns(cooldowns: PublicModelCooldown[] | undefined): PublicModelCooldown[] {
  return (cooldowns ?? []).slice(0, 12).map(cooldown => ({
    modelFamily: publicModelFamily(cooldown.modelFamily),
    untilMs: publicTimestamp(cooldown.untilMs),
  })).filter(cooldown => cooldown.untilMs > 0);
}

function publicUtilization(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function publicTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function publicNonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function publicModelFamily(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value) ? value : "unknown";
}

function publicDisplayName(value: unknown): string {
  if (typeof value !== "string") return "Unknown model";
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  return normalized || "Unknown model";
}

function publicSeverity(value: unknown): PublicModelRateLimit["severity"] {
  return value === "warning" || value === "critical" ? value : value ? "unknown" : "";
}

function publicPlan(value: unknown): string {
  return value === "Pro" || value === "Max 5x" || value === "Max 20x" ? value : "";
}

function publicRepresentativeClaim(claim: unknown): string {
  if (typeof claim !== "string") return "unknown";
  const normalized = claim.trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "five_hour" ||
    normalized === "seven_day" ||
    normalized === "seven_day_oauth_apps" ||
    normalized === "seven_day_overage_included") return normalized;
  if (normalized.startsWith("seven_day_") && normalized.length > "seven_day_".length) {
    return "seven_day_model";
  }
  return "unknown";
}

function publicOpenAIAccountView(
  a: OpenAIAccount,
  routing: { metrics: AccountRoutingMetrics; cooldowns: OpenAICooldownView },
): HealthAccountView {
  const expiresInMs = a.expiresAt - Date.now();
  return {
    id: a.id,
    provider: "openai_subscription",
    enabled: a.enabled !== false,
    sessionLimitPercent: a.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent,
    healthy: a.enabled !== false && a.healthy && a.authState !== "quarantined" && expiresInMs > 0,
    busy: routing.metrics.coolingDown,
    cooldownUntilMs: routing.metrics.cooldownUntilMs ?? 0,
    globalCooldownUntilMs: routing.cooldowns.globalUntilMs,
    inFlightRequests: routing.metrics.inFlightRequests,
    activeSessions: routing.metrics.activeSessions,
    requestCount: a.requestCount,
    errorCount: a.errorCount,
    expiresInMs,
    lastUsedMs: a.lastUsed,
    lastRefreshMs: a.lastRefresh,
    codexRateLimits: publicCodexRateLimits(a, routing.cooldowns),
    ...(hasPendingCredentialWrite(a) ? { credentialsPendingWrite: true } : {}),
    ...(a.authExpired ? { authExpired: true as const } : {}),
    ...(a.authState === "quarantined" ? { authState: "quarantined" as const } : {}),
    ...(a.authFailure ? { authFailure: a.authFailure } : {}),
  };
}

function publicCodexRateLimits(a: OpenAIAccount, cooldowns: OpenAICooldownView): PublicCodexRateLimits {
  const rl = a.rateLimits;
  // A bucket cooldown can exist without any snapshot for that bucket: a
  // header-only 429 (an `x-codex-active-limit` with no accompanying
  // rate-limit headers) sets a cooldown the pool enforces in `hardBlock`.
  // Synthesizing a window-less entry for those keeps the health view honest —
  // otherwise the account renders fully available while it is actually being
  // skipped for that model.
  const cooldownOnly: CodexLimitBucket[] = cooldowns.bucketCooldowns
    .filter(cooldown => !rl.buckets.has(cooldown.limitId))
    .map(cooldown => ({ limitId: cooldown.limitId }));
  const buckets = [...rl.buckets.values(), ...cooldownOnly]
    .sort((left, right) =>
      left.limitId === DEFAULT_CODEX_LIMIT_ID ? -1
        : right.limitId === DEFAULT_CODEX_LIMIT_ID ? 1
        : left.limitId.localeCompare(right.limitId))
    .slice(0, 8)
    .map(bucket => ({
      limitId: publicCodexLimitId(bucket.limitId),
      label: publicCodexLabel(bucket),
      ...(bucket.primary ? { primary: publicCodexWindow(bucket.primary) } : {}),
      ...(bucket.secondary ? { secondary: publicCodexWindow(bucket.secondary) } : {}),
      cooldownUntilMs: publicTimestamp(
        cooldowns.bucketCooldowns.find(c => c.limitId === bucket.limitId)?.untilMs ?? 0,
      ),
    }));
  const credits = rl.credits;
  const balance = typeof credits?.balance === "string"
    ? credits.balance.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 32)
    : "";
  const resetAvailable = rl.resetCredits?.available;
  return {
    status: rl.status === "rate_limited" ? "rate_limited" : "ok",
    plan: publicCodexPlan(rl.plan),
    buckets,
    ...(credits ? {
      credits: {
        hasCredits: credits.hasCredits === true,
        unlimited: credits.unlimited === true,
        ...(balance ? { balance } : {}),
      },
    } : {}),
    ...(typeof resetAvailable === "number" && Number.isFinite(resetAvailable) ? {
      resetCredits: { available: Math.max(0, Math.min(99, Math.floor(resetAvailable))) },
    } : {}),
    lastUpdated: publicTimestamp(rl.lastUpdated),
  };
}

function publicCodexWindow(window: CodexRateWindow): PublicCodexWindow {
  return {
    utilization: publicUtilization(window.utilization),
    resetAt: publicTimestamp(window.resetAt),
    windowMinutes: publicNonNegativeInteger(window.windowMinutes),
  };
}

function publicCodexLimitId(value: string): string {
  return /^[a-z0-9_]{1,64}$/.test(value) ? value : "unknown";
}

function publicCodexLabel(bucket: CodexLimitBucket): string {
  const name = bucket.limitName?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64);
  return name || publicCodexLimitId(bucket.limitId);
}

function publicCodexPlan(value: string | undefined): string {
  return typeof value === "string" && /^[a-z0-9_-]{1,32}$/.test(value) ? value : "";
}

function providerStatus(accounts: HealthAccountView[]): ProviderOperationalStatus {
  return {
    configured: accounts.length > 0,
    accounts: accounts.length,
    healthy: accounts.filter(a => a.healthy).length,
    enabled: accounts.filter(a => a.enabled !== false).length,
  };
}

// Re-exported so existing importers keep working; the implementation moved to
// providers/anthropic so both Anthropic transports share it.
export { applyRateLimitHeaders } from "../providers/anthropic/rate-limit-headers.js";

/**
 * Build the single function through which this server writes OpenAI accounts.
 *
 * Two things have to be true of every such write, so they live together here
 * rather than at each call site. It must land in the file the process was
 * started against — a custom `--accounts <path>` must never silently fall back
 * to the default accounts.json. And it must report its own durability: an add,
 * patch, or delete rewrites the same file from the same live array, so it puts
 * a rotation that failed to persist earlier on disk even though no refresh was
 * involved, and the pending-write bookkeeping has to clear with it.
 */
/**
 * Bind Anthropic persistence to the accounts file this server was started
 * with. Every Anthropic write has to go through it: a server running on
 * `--accounts <path>` that writes to the default file loses each rotated
 * refresh token on restart and clobbers a file describing a different pool.
 * The OpenAI side has always done this — see `createOpenAIPersister`.
 */
export function createAnthropicPersister(
  accountsPath: string | undefined,
): (accounts: Account[]) => void {
  return (accountsToSave: Account[]): void => {
    saveAccounts(accountsToSave, accountsPath ?? ACCOUNTS_PATH);
  };
}

export function createOpenAIPersister(
  accountsPath: string | undefined,
): (accounts: OpenAISubscriptionAccount[]) => void {
  return (accountsToSave: OpenAISubscriptionAccount[]): void => {
    saveOpenAIAccountsToPath(accountsToSave, accountsPath ?? ACCOUNTS_PATH);
    markOpenAICredentialsPersisted(accountsToSave);
  };
}

export async function startServer(opts: ServerOptions = {}): Promise<void> {
  installProcessGuards();
  // Best effort and non-throwing: a telemetry runtime that cannot start just
  // leaves every later facade call inert.
  startTelemetryRuntime({ tracing: true, runtimeMode: runtimeMode() });
  const port = opts.port ?? PROXY_PORT;

  // Direct-to-Anthropic (standalone) or via LiteLLM (full mode).
  // Priority: explicit option > LITELLM_URL env var > direct to Anthropic
  const litellmUrl = opts.litellmUrl ?? LITELLM_URL;
  const target = litellmUrl ?? "https://api.anthropic.com";
  const mode = litellmUrl ? "litellm" : "standalone";

  const accountsPath = opts.accountsPath;
  const accountsFile = accountsPath ?? ACCOUNTS_PATH;
  const persistOpenAIAccounts = createOpenAIPersister(accountsPath);
  // Every Anthropic write goes through this, never `saveAccounts` directly, so
  // a server started with `--accounts <path>` writes back to the file it read.
  const persistAnthropicAccounts = createAnthropicPersister(accountsPath);

  if (!accountsFileExists(accountsPath)) {
    console.error(chalk.red("\n✗ accounts.json not found."));
    console.error(chalk.yellow("  Run: cc-router setup\n"));
    process.exit(1);
  }

  // One proxy per accounts file: a second refresh loop would rotate the same
  // refresh tokens. Taken before anything below writes the accounts file.
  const instanceLockResult = await acquireInstanceLock(accountsFile, port);
  if (!instanceLockResult.acquired) {
    const [first, ...rest] = describeInstanceConflict(accountsFile, instanceLockResult.holder);
    console.error(chalk.red(`\n${first}`));
    for (const line of rest) console.error(chalk.yellow(line));
    process.exit(startupConflictExitCode());
  }
  const instanceLock = instanceLockResult.lock;
  process.once("exit", () => instanceLock.release());

  migrateLegacyAccountProviders(accountsPath);
  const accounts = accountsPath ? readAccountsFromPath(accountsPath) : loadAccounts();
  const openAIAccounts = loadOpenAIAccounts(accountsPath).map(createOpenAIAccount);
  if (accounts.length === 0 && openAIAccounts.length === 0) {
    console.error(chalk.red("\n✗ No accounts found in accounts.json."));
    console.error(chalk.yellow("  Run: cc-router setup\n"));
    process.exit(1);
  }

  // A function, not a list: when another writer still holds the usage store, the runtime retries
  // later and reads the accounts again, since they may have changed in the meantime.
  const usageRuntime = startUsageRuntime(usageDirectoryForAccounts(accountsFile), () => [
    ...(accountsPath ? readAccountsFromPath(accountsPath) : loadAccounts()).map(a => ({ id: a.id, provider: "anthropic_subscription" as const })),
    ...loadOpenAIAccounts(accountsPath),
    ...loadXaiAccounts(accountsPath),
  ], { unmeasuredProviders: litellmUrl ? ["anthropic_subscription"] : [] });

  const pool = new TokenPool(accounts);
  const sessionRouter = new SessionRouter(pool);
  const createRoutingMetricsResolver = (): RoutingMetricsResolver => {
    const activeSessionCounts = sessionRouter.getActiveSessionCountsSnapshot();
    return accountId => {
      const cooldowns = pool.getCooldownSummary(accountId);
      return {
        inFlightRequests: pool.getInFlight(accountId),
        activeSessions: activeSessionCounts.get(accountId) ?? 0,
        coolingDown: pool.isCoolingDown(accountId),
        cooldownUntilMs: pool.getEarliestCooldownUntil(accountId),
        globalCooldownUntilMs: cooldowns.globalUntilMs,
        modelCooldowns: cooldowns.modelCooldowns,
      };
    };
  };
  const openAIPool = new OpenAITokenPool(openAIAccounts);
  const openAIRouter = new SessionRouter<OpenAIAccount>(openAIPool);
  // Factory, mirroring `createRoutingMetricsResolver`: the active-session
  // snapshot is taken once per request rather than rebuilt (sweeping every
  // binding and copying the map) for each account, and the cooldown view is
  // computed once per account instead of three times.
  const createOpenAIRoutingResolver = () => {
    const activeSessionCounts = openAIRouter.getActiveSessionCountsSnapshot();
    return (accountId: string) => {
      const cooldowns = openAIPool.getCooldownView(accountId);
      return {
        metrics: {
          inFlightRequests: openAIPool.getInFlight(accountId),
          activeSessions: activeSessionCounts.get(accountId) ?? 0,
          coolingDown: cooldowns.globalUntilMs > 0,
          cooldownUntilMs: cooldowns.globalUntilMs,
        },
        cooldowns,
      };
    };
  };
  const resolveOpenAIRouting = (accountId: string) => createOpenAIRoutingResolver()(accountId);
  const initialConfig = readConfig();
  const modelRouting = initialConfig.modelRouting ?? {};

  // Log when the pool falls back to a capped account, so the cap bypass is
  // visible in the dashboard's "RECENT ACTIVITY" instead of being silent. The
  // pool reports each account once per stretch past its cap, not per request,
  // so a capped pool does not flush the activity log with these rows.
  pool.onCapBypass = (a) => {
    const msg = `all accounts capped — routing to ${a.id} (5h: ${Math.round(a.rateLimits.fiveHourUtil * 100)}%, 7d: ${Math.round(a.rateLimits.sevenDayUtil * 100)}%)`;
    logError(a.id, 0, msg);
    stats.addLog({ ts: Date.now(), accountId: a.id, model: "-", type: "error", details: msg });
  };

  // Surface rate-limit recovery in the dashboard so users see the account
  // rejoin the rotation instead of wondering why it stayed red.
  pool.onCooldownExpired = (a) => {
    const msg = `${a.id} cooldown expired — rate limit cleared`;
    stats.addLog({ ts: Date.now(), accountId: a.id, model: "-", type: "route", details: msg });
  };

  openAIPool.onCapBypass = (a) => {
    const msg = `all OpenAI accounts capped — routing to ${a.id}`;
    stats.addLog({ ts: Date.now(), accountId: a.id, model: "-", type: "error", details: msg });
  };
  openAIPool.onCooldownExpired = (a) => {
    stats.addLog({ ts: Date.now(), accountId: a.id, model: "-", type: "route", details: `${a.id} cooldown expired — rate limit cleared` });
  };

  // The loop rotates refresh tokens, so it is the write that matters most for
  // a custom accounts file: without the bound persister every rotation lands
  // in the default file and the selected one goes stale within hours.
  startRefreshLoop(accounts, { persist: persistAnthropicAccounts });
  startOpenAIRefreshLoop(openAIAccounts, persistOpenAIAccounts);
  const usageRefresher = new AnthropicUsageRefresher(pool);
  usageRefresher.start();
  // Codex usage otherwise arrives only on response headers, so a freshly
  // restarted daemon showed empty OpenAI bars until the first request
  // happened to route there. Poll the usage endpoint the Codex CLI itself
  // uses, so `cc-router status` is populated immediately — mirroring the
  // Anthropic refresher above.
  const openAIUsageRefresher = new OpenAIUsageRefresher(openAIPool, {
    prepare: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, persistOpenAIAccounts),
  });
  openAIUsageRefresher.start();

  const accountInfoSources = (): AccountInfoSource[] => [
    ...pool.getAll().map(account => ({
      id: account.id, provider: "anthropic_subscription" as const,
      accessToken: account.tokens.accessToken, expiresAt: account.tokens.expiresAt, enabled: account.enabled,
      scopes: account.tokens.scopes,
    })),
    ...openAIAccounts.map(account => ({
      id: account.id, provider: "openai_subscription" as const,
      accessToken: account.accessToken, expiresAt: account.expiresAt, enabled: account.enabled,
    })),
    ...loadXaiAccounts(accountsPath).map(account => ({
      id: account.id, provider: "xai_subscription" as const,
      accessToken: account.accessToken, expiresAt: account.expiresAt, enabled: account.enabled,
    })),
  ];
  const accountInfoCache = new AccountInfoCache(accountInfoSources);
  accountInfoCache.start();

  const app = express();
  const proxyRequestTimeoutMs = getProxyRequestTimeoutMs();
  // Router-side 429 failover / 5xx retry is on by default; `"autoFailover":
  // false` in config.json opts out for anyone who cannot work with the
  // trade-off (a committed retry abandons the original failure response).
  // A single-attempt budget IS the off switch: both transports then relay
  // every upstream failure unchanged, exactly as before the feature existed.
  const autoFailover = getAutoFailoverEnabled();
  const upstreamAttempts = autoFailover ? {} : { maxAttempts: 1 };

  // ─── Proxy auth middleware ─────────────────────────────────────────────────
  // If a proxySecret is configured, all requests must present it as EITHER
  //   "Authorization: Bearer <secret>" (Claude Code CLI, HTTP clients)
  //   OR "x-api-key: <secret>" (Claude Desktop via mitmproxy, Anthropic SDK)
  // The /cc-router/health endpoint is always exempt so monitoring and PM2
  // healthchecks keep working.
  const { proxySecret } = initialConfig;
  const secretBuf = proxySecret ? Buffer.from(proxySecret, "utf-8") : null;

  // Pull the presented secret from either accepted header.
  const presentedSecret = (req: Request): string => {
    const auth = (req.headers["authorization"] as string | undefined) ?? "";
    const bearerToken = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const apiKey = (req.headers["x-api-key"] as string | undefined) ?? "";
    return bearerToken || apiKey;
  };
  // Constant-time comparison with the configured secret (length pre-check is
  // required — timingSafeEqual throws on length mismatch).
  const secretMatches = (presented: string): boolean => {
    if (!secretBuf) return false;
    const presentedBuf = Buffer.from(presented, "utf-8");
    return presentedBuf.length === secretBuf.length && timingSafeEqual(presentedBuf, secretBuf);
  };

  // DNS-rebinding and cross-site request guard; runs before everything else.
  // Without a secret only loopback Host names are served; /cc-router/* never
  // serves cross-site browser requests. See ./request-guard.ts.
  app.use(createRequestGuard({ secretConfigured: Boolean(secretBuf), allowedHosts: initialConfig.allowedHosts }));

  if (secretBuf) {
    app.use((req, res, next) => {
      if (req.path === "/cc-router/health") return next();
      // `stop` after a password change only knows the new secret; this run's
      // token (kept in the owner-only lock) opens the shutdown route alone,
      // which still requires a loopback caller.
      if (req.method === "POST" && req.path === SHUTDOWN_PATH
        && presentsShutdownToken(req, instanceLock.shutdownToken)) return next();
      if (!secretMatches(presentedSecret(req))) {
        res.status(401).json({
          type: "error",
          error: { type: "authentication_error", message: "Invalid or missing proxy authentication token" },
        });
        return;
      }
      next();
    });
  }

  app.use("/cc-router/usage", createUsageRouter(usageRuntime));

  // ─── Health endpoint (cc-router internal, NOT proxied) ────────────────────
  // Always reachable without auth so PM2/monitoring liveness checks keep
  // working — but the DETAILED payload (account IDs, plan tier, usage, recent
  // request paths) is disclosure-sensitive. Return it only to an authenticated
  // caller. When no secret is configured the server is loopback-only (enforced
  // before app.listen), so returning full detail to localhost is acceptable.
  app.get("/cc-router/health", (req, res) => {
    // Sweep expired cooldowns on each poll so the dashboard reflects recovery
    // even during idle periods when no /v1 request would trigger getNext().
    pool.sweepExpiredCooldowns();
    openAIPool.sweepExpiredCooldowns();
    const resolveRoutingMetrics = createRoutingMetricsResolver();
    const accountViews = createHealthAccountViews(
      pool.getAll(),
      openAIAccounts,
      resolveRoutingMetrics,
      createOpenAIRoutingResolver(),
      loadGrokHealthSnapshots(),
    );
    const status = accountViews.some(a => a.healthy) ? "ok" : "degraded";

    if (secretBuf && !secretMatches(presentedSecret(req))) {
      res.json({ status });
      return;
    }

    res.json({
      status,
      // The version of the code this daemon actually runs — not what is
      // installed on disk. A service manager can keep an old build alive
      // long after an upgrade (launchd pins the versioned pnpm store path
      // in its plist), and without this field no client can tell.
      version: getCurrentVersion(),
      mode,
      target,
      operational: createOperationalStatus({
        mode,
        target,
        authRequired: Boolean(proxySecret),
        accounts: accountViews,
        modelRouting,
      }),
      uptime: stats.getUptimeSeconds(),
      totalRequests: stats.totalRequests,
      totalErrors: stats.totalErrors,
      totalRefreshes: stats.totalRefreshes,
      totalCacheReadTokens: stats.totalCacheReadTokens,
      totalCacheCreationTokens: stats.totalCacheCreationTokens,
      totalInputTokens: stats.totalInputTokens,
      totalOutputTokens: stats.totalOutputTokens,
      accounts: accountViews,
      recentLogs: stats.getRecentLogs(50),
    });
  });

  // ─── Allowance endpoint (cc-router internal, NOT proxied) ─────────────────
  // Operational-status sibling of /cc-router/health, not an account
  // operation — hence a top-level route rather than living under
  // accountsRouter. Read-only allowance signal (anthropic + openai only) —
  // createAllowanceView is a PURE function over the already-in-memory account
  // views, so polling it can never itself rate-limit an account. See
  // ./allowance.ts for the 7d-primary logic. Behind the same secret gate as
  // every other path except /cc-router/health (see ~line 757).
  app.get("/cc-router/allowance", (_req, res) => {
    // Sweep expired cooldowns on each poll, mirroring the health route, so an
    // account that cooled down during idle time reads as available rather
    // than stale.
    pool.sweepExpiredCooldowns();
    openAIPool.sweepExpiredCooldowns();
    const resolveRoutingMetrics = createRoutingMetricsResolver();
    const views = createHealthAccountViews(
      pool.getAll(),
      openAIAccounts,
      resolveRoutingMetrics,
      createOpenAIRoutingResolver(),
      loadGrokHealthSnapshots(),
    );
    res.json(createAllowanceView(views, Date.now()));
  });

  // ─── Manual reload (authenticated) ────────────────────────────────────────
  // The dashboard's "reload everything" key. Gives the operator what a
  // restart would — swept cooldowns, due/quarantined tokens re-tried, every
  // account's usage re-fetched — without dropping in-flight requests or
  // sticky sessions. Each provider contributes its own hooks; the route
  // itself knows nothing about OAuth or usage formats.
  const runRefreshAll = createRefreshAllRunner(async () => {
    const onError = (provider: string, error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      logError(provider, 0, `manual refresh: ${message}`);
    };
    const summary = await refreshAllAccounts([
      {
        provider: "anthropic",
        getAll: () => pool.getAll(),
        // The operator asked for this pass, so accounts pausing after a
        // transient refresh failure are retried as well. The count covers
        // failed refreshes, not only thrown errors.
        refreshTokens: () => refreshAccountsOnce(pool.getAll(), {
          persist: persistAnthropicAccounts,
          ignoreBackoff: true,
          onError: error => onError("anthropic", error),
        }),
        refreshUsage: account => usageRefresher.refreshNow(account as Account),
      },
      {
        provider: "openai",
        getAll: () => openAIAccounts,
        refreshTokens: () => refreshOpenAIAccountsOnce(openAIAccounts, persistOpenAIAccounts, {
          onError: error => onError("openai", error),
        }),
        refreshUsage: account => openAIUsageRefresher.refreshNow(account as OpenAIAccount),
      },
    ], {
      sweepCooldowns: () => {
        pool.sweepExpiredCooldowns();
        openAIPool.sweepExpiredCooldowns();
      },
      onError,
    });
    const metadataStartedAt = Date.now();
    await accountInfoCache.refresh(true);
    summary.durationMs += Math.max(0, Date.now() - metadataStartedAt);
    return summary;
  });
  app.post("/cc-router/refresh", async (_req, res) => {
    let summary;
    try {
      summary = await runRefreshAll();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logError("refresh", 0, `manual refresh failed: ${message}`);
      res.status(500).json({ error: `Refresh failed: ${message}` });
      return;
    }
    const details = `manual refresh — ${describeRefreshAll(summary)}`;
    stats.addLog({ ts: Date.now(), accountId: "proxy", model: "-", type: "refresh", details });
    res.json({ refresh: summary });
  });

  registerSessionResolveRoute(app, {
    anthropicRouter: sessionRouter,
    openAIRouter,
  });

  // ─── Account management endpoints (authenticated) ─────────────────────────
  // These are mounted BEFORE the /v1/* proxy middleware so they don't get
  // forwarded to Anthropic. express.json() is scoped to this sub-router so
  // the SSE streaming on /v1/* is never touched (see comment at /v1 handler).
  const accountsRouter = express.Router();
  accountsRouter.use(express.json({ limit: "32kb" }));
  const openAIReset = createUsageResetHandler<OpenAIAccount, CodexResetResult>({
    provider: "openai",
    findAccount: id => openAIAccounts.find(account => account.id === id),
    prepare: account => prepareOpenAIAccountForRequest(account, openAIAccounts, persistOpenAIAccounts),
    consume: consumeCodexResetCredit,
    captureReset: account => openAIPool.captureUsageReset(account),
    refresh: account => openAIUsageRefresher.refreshAfterCurrent(account),
  });
  // Org and account UUIDs are identity metadata the profile fetch already
  // caches (keyed to the current token, so a re-auth reads the new holder).
  const claudeIdentity = async (account: Account): Promise<{ org: string; principal: string } | undefined> => {
    const read = () => {
      const source = accountInfoSources().find(row => row.provider === "anthropic_subscription" && row.id === account.id);
      const info = source ? accountInfoCache.get(source) : undefined;
      return info?.workspaceId && info.accountId ? { org: info.workspaceId, principal: info.accountId } : undefined;
    };
    const cached = read();
    if (cached) return cached;
    // Nothing is submitted yet: a failed profile fetch must read as "not
    // submitted" (the consumer's 503), never as an unknown outcome.
    try { await accountInfoCache.refreshOne({ id: account.id, provider: "anthropic_subscription" }); } catch { /* re-read below */ }
    return read();
  };
  const claudeResetConsumer = createClaudeResetConsumer({ identity: claudeIdentity });
  const claudeReset = createUsageResetHandler({
    provider: "anthropic",
    findAccount: id => pool.findById(id) ?? undefined,
    prepare: async account => {
      if (account.authExpired) return false;
      if (needsRefresh(account)) {
        // A throw here would surface as "outcome unknown"; nothing was sent.
        try { await refreshAccountIfCurrent(account, pool, { persist: persistAnthropicAccounts }); } catch { return false; }
      }
      return !account.authExpired && account.tokens.expiresAt > Date.now();
    },
    consume: claudeResetConsumer,
    // The grant pin, not the per-object snapshot, knows a replay across re-auth.
    isReplay: claudeResetConsumer.isReplay,
    refresh: account => usageRefresher.refreshAfterCurrent(account),
  });
  accountsRouter.post("/:id/reset-usage", (req, res, next) => {
    const id = req.params.id;
    // Anthropic first, matching the /:id/refresh runner.
    if (pool.findById(id)) return claudeReset(req, res, next);
    if (openAIAccounts.some(account => account.id === id)) return openAIReset(req, res, next);
    res.status(404).json({ error: "Account not found", notSubmitted: true });
  });

  // ─── Per-account refresh (authenticated) ──────────────────────────────────
  // The whole-pool reload above, narrowed to one row: the operator who just
  // re-authenticated a single account should not have to pay for every other
  // account's upstream calls to see the result.
  const runAccountRefresh = createAccountRefreshRunner({
    findAnthropic: id => pool.findById(id),
    findOpenAI: id => openAIAccounts.find(account => account.id === id),
    // A long-lived `claude setup-token` credential has nothing to POST, so
    // `needsRefresh` excludes it. Past its expiry it still needs the flip to
    // `authExpired`, which is what the refresh step below does for it — and
    // it stays "due" afterwards so every press reports the same unrefreshable
    // token rather than a first `false` and a silent `null` after that.
    // An unhealthy account counts as due, and a press is not held back by the
    // pause that follows a transient refresh failure.
    anthropicTokenDue: account => needsRefresh(account, { ignoreBackoff: true })
      || (isTokenOnly(account.tokens) && account.tokens.expiresAt <= Date.now()),
    refreshAnthropicToken: async account => {
      if (isTokenOnly(account.tokens)) {
        // Nothing to refresh — mark it re-auth required once and persist, so
        // the dashboard sees the same terminal state a restart would derive.
        if (expireTokenOnlyAccount(account)) persistAnthropicAccounts(pool.getAll());
        return false;
      }
      return refreshAccountIfCurrent(account, pool, { persist: persistAnthropicAccounts });
    },
    refreshAnthropicUsage: account => usageRefresher.refreshNow(account),
    openAITokenDue: account => needsOpenAIRefresh(account),
    refreshOpenAIToken: account => refreshAndPersistOpenAIAccount(account, openAIAccounts, persistOpenAIAccounts),
    refreshOpenAIUsage: account => openAIUsageRefresher.refreshNow(account),
    refreshIdentity: target => accountInfoCache.refreshOne(target),
    // Logged from here, not from the route: concurrent requests for one id
    // share a single pass, and a per-request write would record it twice.
    onComplete: result => stats.addLog({
      ts: Date.now(), accountId: result.id, model: "-", type: "refresh",
      details: `manual refresh ${result.id} — ${result.usageRefreshed ? "usage fresh" : "usage fetch failed"}${result.tokenRefreshed === false ? ", token refresh failed" : ""}`,
    }),
  });
  accountsRouter.post("/:id/refresh", async (req, res) => {
    const id = req.params.id;
    let result: AccountRefreshResult | null;
    try {
      result = await runAccountRefresh(id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logError("refresh", 0, `manual refresh of ${id} failed: ${message}`);
      res.status(500).json({ error: `Refresh failed: ${message}` });
      return;
    }
    if (!result) { res.status(404).json({ error: `Account "${id}" not found` }); return; }
    res.json({ refresh: result });
  });

  // Shape returned to clients — NEVER includes access/refresh tokens.
  accountsRouter.get("/", (_req, res) => {
    const resolveRoutingMetrics = createRoutingMetricsResolver();
    // Never wait on an upstream metadata request while listing accounts.
    void accountInfoCache.refresh();
    const sources = accountInfoSources();
    res.setHeader("Cache-Control", "no-store");
    res.json({
      accounts: createHealthAccountViews(
        pool.getAll(),
        openAIAccounts,
        resolveRoutingMetrics,
        createOpenAIRoutingResolver(),
        loadGrokHealthSnapshots(),
      ).map(view => {
        const source = sources.find(account => account.id === view.id && account.provider === view.provider);
        return { ...view, ...(source ? { accountInfo: accountInfoCache.get(source) } : {}) };
      }),
    });
  });

  accountsRouter.patch("/providers/:provider", (req, res) => {
    const providerParam = req.params.provider;
    if (
      providerParam !== "anthropic_subscription"
      && providerParam !== "openai_subscription"
      && providerParam !== "xai_subscription"
    ) {
      res.status(400).json({ error: "provider must be anthropic_subscription, openai_subscription, or xai_subscription" });
      return;
    }

    if (providerParam === "xai_subscription") {
      const body = (req.body ?? {}) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") {
        res.status(400).json({ error: "enabled must be boolean" });
        return;
      }
      try {
        const changed = setProviderAccountsEnabled("xai_subscription", body.enabled, accountsPath);
        res.json({ provider: providerParam, enabled: body.enabled, changed });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
      }
      return;
    }

    const body = (req.body ?? {}) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be boolean" });
      return;
    }
    const enabled = body.enabled;

    const provider = providerParam;
    const snapshots = {
      anthropic: pool.getAll().map(a => ({ id: a.id, enabled: a.enabled })),
      openai: openAIAccounts.map(a => ({ id: a.id, enabled: a.enabled })),
    };

    const applyRuntime = (enabled: boolean) => {
      if (provider === "anthropic_subscription") {
        for (const account of pool.getAll()) {
          pool.updateAccount(account.id, { enabled });
        }
      } else {
        for (const account of openAIAccounts) {
          account.enabled = enabled;
        }
      }
    };

    const rollback = () => {
      for (const snapshot of snapshots.anthropic) {
        pool.updateAccount(snapshot.id, { enabled: snapshot.enabled });
      }
      for (const snapshot of snapshots.openai) {
        const account = openAIAccounts.find(a => a.id === snapshot.id);
        if (account) account.enabled = snapshot.enabled;
      }
    };

    applyRuntime(enabled);
    try {
      const isAnthropic = provider === "anthropic_subscription";
      const changed = persistProviderEnabledState({
        provider,
        enabled,
        accountIds: isAnthropic
          ? pool.getAll().map(account => account.id)
          : openAIAccounts.map(account => account.id),
        // OpenAI accounts are written from the live pool rather than by
        // rewriting whatever is on disk. A refresh may have rotated
        // credentials that never reached a file, and re-serializing that
        // stale record would report this PATCH a success while the only
        // valid refresh token stayed in memory — one crash from forcing a
        // re-login. Going through the live persister saves it and clears the
        // pending marker. Anthropic has no such in-memory rotation to lose.
        persist: () => {
          if (isAnthropic) return setProviderAccountsEnabled(provider, enabled, accountsPath);
          persistOpenAIAccounts(openAIAccounts);
          // Same count `setProviderAccountsEnabled` reports, so the response
          // keeps its shape for both providers: every account of this provider
          // the write covered, not only those whose flag flipped.
          return openAIAccounts.length;
        },
        invalidateAccount: accountId => (isAnthropic ? sessionRouter : openAIRouter)
          .invalidateAccount(accountId),
      });
      res.json({ provider, enabled, changed });
    } catch (err) {
      rollback();
      const message = err instanceof Error ? err.message : String(err);
      logError("accounts", 0, `Failed to persist provider state: ${message}`);
      res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
    }
  });

  /**
   * Persist the pool to disk, returning a structured result instead of
   * throwing. Callers hold a rollback closure for in-memory state in case
   * the disk write fails — so a ENOSPC / EACCES doesn't leave the server
   * silently out of sync with accounts.json.
   */
  const tryPersist = (rollback: () => void): { ok: true } | { ok: false; message: string } => {
    try {
      persistAnthropicAccounts(pool.getAll());
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try { rollback(); } catch { /* best effort */ }
      logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
      return { ok: false, message };
    }
  };

  accountsRouter.patch("/:id", (req, res) => {
    const { id } = req.params;
    const body = (req.body ?? {}) as {
      enabled?: unknown;
      sessionLimitPercent?: unknown;
      weeklyLimitPercent?: unknown;
    };

    const validation = validateAccountPatchBody(body);
    if (!validation.ok) {
      res.status(400).json({ error: validation.error });
      return;
    }
    const patch = validation.patch;

    // A rename is a transaction over pool + session router + disk, not a
    // field write (see account-rename.ts) — validation already guarantees it
    // arrives alone. The two pools share one id namespace, so uniqueness is
    // checked across both regardless of which provider owns the account.
    if (patch.id !== undefined) {
      const newId = patch.id;
      const takenIds = new Set([
        ...pool.getAll().map(a => a.id),
        ...openAIAccounts.map(a => a.id),
      ]);
      const inAnthropic = pool.findById(id) !== null;
      if (!inAnthropic && !openAIAccounts.some(a => a.id === id)) {
        res.status(404).json({ error: `Account "${id}" not found` });
        return;
      }
      try {
        renameAccountTransaction(id, newId, takenIds, inAnthropic
          ? {
              rename: (oldId, nextId) => pool.renameAccount(oldId, nextId) !== null,
              // Reset pins follow the id too (and back again on rollback), so an
              // unknown-outcome redemption stays retryable under the new name.
              renameSessions: (oldId, nextId) => {
                sessionRouter.renameAccount(oldId, nextId);
                claudeResetConsumer.renameAccount(oldId, nextId);
              },
              persist: () => withUsageRename(accountsFile, id, newId, () => persistAnthropicAccounts(pool.getAll())),
            }
          : {
              rename: (oldId, nextId) => openAIPool.renameAccount(oldId, nextId) !== null,
              renameSessions: (oldId, nextId) => { openAIRouter.renameAccount(oldId, nextId); },
              persist: () => withUsageRename(accountsFile, id, newId, () => persistOpenAIAccounts(openAIAccounts)),
            });
      } catch (err) {
        if (err instanceof AccountRenameConflictError) {
          res.status(409).json({ error: err.message });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
        res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
        return;
      }
      if (inAnthropic) {
        const account = pool.findById(newId)!;
        res.json({ account: publicAnthropicAccountView(account, createRoutingMetricsResolver()(account.id)) });
      } else {
        const account = openAIAccounts.find(a => a.id === newId)!;
        res.json({ account: publicOpenAIAccountView(account, resolveOpenAIRouting(account.id)) });
      }
      return;
    }

    // Snapshot the previous values so we can roll back on persistence failure
    const existing = pool.findById(id);
    if (existing) {
      const prev = {
        enabled: existing.enabled,
        sessionLimitPercent: existing.sessionLimitPercent,
        weeklyLimitPercent: existing.weeklyLimitPercent,
      };

      const updated = pool.updateAccount(id, patch);
      if (!updated) {
        res.status(404).json({ error: `Account "${id}" not found` });
        return;
      }

      const result = tryPersist(() => {
        pool.updateAccount(id, prev);
      });
      if (!result.ok) {
        res.status(500).json({ error: `Failed to persist accounts.json: ${result.message}` });
        return;
      }
      if (patch.enabled === false) sessionRouter.invalidateAccount(id);
      res.json({
        account: publicAnthropicAccountView(updated, createRoutingMetricsResolver()(updated.id)),
      });
      return;
    }

    // Not a Claude account — try the OpenAI pool. `OpenAITokenPool` has no
    // `updateAccount` of its own, so the runtime `OpenAIAccount` is patched
    // and persisted directly via the same transaction contract used to add
    // and delete OpenAI accounts.
    let updatedOpenAI: OpenAIAccount | undefined;
    try {
      updatedOpenAI = applyOpenAIAccountPatch({
        id,
        patch,
        accounts: openAIAccounts,
        persist: persistOpenAIAccounts,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
      res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
      return;
    }
    if (!updatedOpenAI) {
      res.status(404).json({ error: `Account "${id}" not found` });
      return;
    }
    // Same contract as the Anthropic branch above: disabling an account drops
    // its sticky bindings immediately instead of leaving them (and their
    // active-session counts) attributed to it until the binding TTL expires.
    if (patch.enabled === false) openAIRouter.invalidateAccount(id);
    res.json({
      account: publicOpenAIAccountView(updatedOpenAI, resolveOpenAIRouting(updatedOpenAI.id)),
    });
  });

  accountsRouter.post("/", async (req, res) => {
    // Opt-in upsert. Re-authenticating an existing id is the only recovery for
    // a terminally rejected refresh token, and refusing it here discarded the
    // OAuth login the operator had just completed. It stays opt-in so an
    // accidental id collision from any other API client still gets its 409.
    const validated = validateAccountPostBody(req.body);
    if (!validated.ok) { res.status(validated.status).json({ error: validated.error }); return; }
    const { replace: wantsReplace, ...body } = validated.body;
    // Same cap validation the PATCH endpoint applies, so the two writers of
    // these fields agree instead of POST silently clamping a bad value to 100.
    const capValidation = validateAccountPatchBody({
      sessionLimitPercent: body.sessionLimitPercent,
      weeklyLimitPercent: body.weeklyLimitPercent,
    });
    if (!capValidation.ok) {
      res.status(400).json({ error: capValidation.error });
      return;
    }
    // IDs are unique across providers, so a new account may not collide with an
    // existing account in either the Claude pool or the OpenAI pool.
    const existingAnthropic = pool.findById(body.id);
    const existingOpenAI = openAIAccounts.find(a => a.id === body.id);
    if (existingAnthropic || existingOpenAI) {
      // Replacement is within a provider only: swapping a Claude account for
      // an OpenAI one under the same id is an id collision, not a re-auth.
      const sameProvider = body.provider === "openai_subscription"
        ? existingOpenAI !== undefined
        : body.provider !== "xai_subscription" && existingAnthropic !== null;
      if (!wantsReplace || !sameProvider) {
        res.status(409).json({ error: `Account "${body.id}" already exists` });
        return;
      }

      try {
        if (existingOpenAI) {
          const replaced = replaceOpenAIAccountTransaction({
            record: {
              id: body.id,
              accessToken: body.accessToken,
              refreshToken: body.refreshToken!,
              expiresAt: body.expiresAt,
              enabled: body.enabled,
              sessionLimitPercent: body.sessionLimitPercent,
              weeklyLimitPercent: body.weeklyLimitPercent,
            },
            accounts: openAIAccounts,
            persist: persistOpenAIAccounts,
            forgetAccount: account => openAIPool.forgetAccount(account),
            invalidateAccount: accountId => { openAIRouter.invalidateAccount(accountId); },
          });
          res.json({ account: publicOpenAIAccountView(replaced, resolveOpenAIRouting(replaced.id)) });
          return;
        }

        const replaced = await replaceAnthropicAccountTransaction({
          record: {
            id: body.id,
            provider: "anthropic_subscription",
            accessToken: body.accessToken,
            refreshToken: body.refreshToken,
            expiresAt: body.expiresAt,
            scopes: Array.isArray(body.scopes) ? body.scopes : ["user:inference", "user:profile"],
            enabled: body.enabled,
            sessionLimitPercent: body.sessionLimitPercent,
            weeklyLimitPercent: body.weeklyLimitPercent,
          },
          pool,
          sessionRouter,
          persist: persistAnthropicAccounts,
        });
        res.json({ account: publicAnthropicAccountView(replaced, createRoutingMetricsResolver()(replaced.id)) });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = accountReplacementStatusCode(err);
        if (status === 409) {
          res.status(409).json({ error: message });
          return;
        }
        logError("accounts", 0, `Failed to replace account: ${message}`);
        res.status(500).json({ error: `Failed to replace account: ${message}` });
        return;
      }
    }

    // IDs are unique across every provider, xAI too: its accounts live only in
    // the accounts file. Adding a Claude or OpenAI account under an xAI id
    // made `accounts remove` unable to tell the two apart. Re-importing a
    // Grok account under its own id still replaces it below.
    if (body.provider !== "xai_subscription" && loadXaiAccounts(accountsFile).some(a => a.id === body.id)) {
      res.status(409).json({ error: `Account "${body.id}" already exists` });
      return;
    }

    if (body.provider === "xai_subscription") {
      try {
        upsertAccountRecord({
          id: body.id,
          provider: "xai_subscription",
          accessToken: body.accessToken,
          refreshToken: body.refreshToken,
          expiresAt: body.expiresAt,
          scopes: Array.isArray(body.scopes) ? body.scopes : [],
          enabled: body.enabled !== false,
        }, accountsFile);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
        return;
      }
      const now = Date.now();
      res.status(201).json({
        account: publicXaiAccountView({
          id: body.id,
          provider: "xai_subscription",
          enabled: true,
          healthy: body.expiresAt > now,
          busy: false,
          inFlightRequests: 0,
          activeSessions: 0,
          requestCount: 0,
          errorCount: 0,
          expiresInMs: body.expiresAt - now,
          lastUsedMs: 0,
          lastRefreshMs: 0,
        }),
      });
      return;
    }

    if (body.provider === "openai_subscription") {
      let addedOpenAI;
      try {
        addedOpenAI = addOpenAIAccountTransaction({
          record: {
            id: body.id,
            accessToken: body.accessToken,
            refreshToken: body.refreshToken!,
            expiresAt: body.expiresAt,
            enabled: body.enabled,
            sessionLimitPercent: body.sessionLimitPercent,
            weeklyLimitPercent: body.weeklyLimitPercent,
          },
          accounts: openAIAccounts,
          persist: persistOpenAIAccounts,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
        res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
        return;
      }
      res.status(201).json({ account: publicOpenAIAccountView(addedOpenAI, resolveOpenAIRouting(addedOpenAI.id)) });
      return;
    }

    const record: AccountRecord = {
      id: body.id,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      expiresAt: body.expiresAt,
      scopes: Array.isArray(body.scopes) ? body.scopes : ["user:inference", "user:profile"],
      enabled: body.enabled,
      sessionLimitPercent: body.sessionLimitPercent,
      weeklyLimitPercent: body.weeklyLimitPercent,
    };

    let added;
    try {
      added = pool.addAccount(record);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    const result = tryPersist(() => {
      pool.removeAccount(record.id);
    });
    if (!result.ok) {
      res.status(500).json({ error: `Failed to persist accounts.json: ${result.message}` });
      return;
    }
    res.status(201).json({
      account: publicAnthropicAccountView(added, createRoutingMetricsResolver()(added.id)),
    });
  });

  accountsRouter.delete("/:id", async (req, res) => {
    const { id } = req.params;
    // `?provider=` limits the delete to that provider's account. The CLI sends
    // it, because an id can exist under more than one provider.
    const provider = req.query["provider"];
    const providers: readonly unknown[] = ["anthropic_subscription", "openai_subscription", "xai_subscription"];
    if (provider !== undefined && !providers.includes(provider)) {
      res.status(400).json({ error: "provider must be anthropic_subscription, openai_subscription or xai_subscription" });
      return;
    }
    const includes = (candidate: AccountProvider) => provider === undefined || provider === candidate;
    const existing = includes("anthropic_subscription") ? pool.findById(id) : null;
    const openAIExisting = includes("openai_subscription") ? openAIAccounts.find(account => account.id === id) : undefined;
    if (!existing && !openAIExisting) {
      if (!includes("xai_subscription")) {
        res.status(404).json({ error: `Account "${id}" not found` });
        return;
      }
      // xAI accounts are not held in memory, so they are removed from the file
      // this server was started with. Only an xAI record: any other record
      // with this id there is not an account this server runs.
      let removedXai: AccountRecord | null;
      try {
        removedXai = removeAccountRecordById(id, accountsFile, "xai_subscription");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
        res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
        return;
      }
      if (removedXai) {
        res.json({ deleted: id, remaining: pool.getAll().length + openAIAccounts.length });
        return;
      }
      res.status(404).json({ error: `Account "${id}" not found` });
      return;
    }

    if (openAIExisting && !existing) {
      try {
        deleteOpenAIAccountTransaction<OpenAIAccount>({
          id,
          accounts: openAIAccounts,
          otherAccountCount: pool.getAll().length,
          persist: persistOpenAIAccounts,
          forgetAccount: account => openAIPool.forgetAccount(account),
          invalidateAccount: accountId => { openAIRouter.invalidateAccount(accountId); },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = accountDeletionStatusCode(err);
        if (status === 409) {
          res.status(409).json({ error: message });
          return;
        }
        logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
        res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
        return;
      }
      res.json({ ok: true, id });
      return;
    }

    // Preserve the existing Anthropic invariant: a running Anthropic pool
    // always retains at least one account.
    if (pool.getAll().length <= 1) {
      res.status(409).json({ error: "Cannot remove the last account — at least one must remain" });
      return;
    }
    try {
      await deleteAnthropicAccountTransaction({
        id,
        pool,
        sessionRouter,
        persist: persistAnthropicAccounts,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = accountDeletionStatusCode(err);
      if (status === 409) {
        res.status(409).json({ error: message });
        return;
      }
      logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
      res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
      return;
    }
    res.json({ ok: true, id });
  });

  app.use("/cc-router/accounts", accountsRouter);

  mountModelsRoute(app, {
    getAnthropicAccounts: () => pool.getAll(),
    getOpenAIAccounts: () => openAIAccounts,
    getModelRouting: () => modelRouting,
    setModelRouting: async (next) => {
      // Save first: if the write throws, the live routing must stay what is
      // on disk, so the caller's 500 does not hide a half-applied change.
      writeConfig({ ...readConfig(), modelRouting: next });
      Object.keys(modelRouting).forEach(key => {
        delete modelRouting[key as keyof typeof modelRouting];
      });
      Object.assign(modelRouting, next);
    },
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, persistOpenAIAccounts),
  });

  // A relayed upstream 401 means the subscription token is stale — kick off a
  // refresh in the background so the *next* request succeeds without making
  // this client wait on it. Best-effort: failures are swallowed here since
  // the ingress lifecycle has already recorded the 401 for this request.
  const onOpenAIUpstreamAuthFailure = (account: OpenAIAccount): void => {
    refreshAndPersistOpenAIAccount(account, openAIAccounts, persistOpenAIAccounts).catch(() => {});
  };

  // Wraps only /v1/messages and /v1/responses in a server span; every other
  // route passes straight through.
  app.use(telemetryRequestMiddleware());

  mountResponsesRoutes(app, {
    openAIRouter,
    openAIPool,
    usageRuntime,
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, persistOpenAIAccounts),
    modelRouting,
    onUpstreamAuthFailure: onOpenAIUpstreamAuthFailure,
    timeoutMs: proxyRequestTimeoutMs,
    ...upstreamAttempts,
  });

  mountMessagesCrossProviderRoute(app, {
    openAIRouter,
    openAIPool,
    usageRuntime,
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, persistOpenAIAccounts),
    modelRouting,
    onUpstreamAuthFailure: onOpenAIUpstreamAuthFailure,
    timeoutMs: proxyRequestTimeoutMs,
    ...upstreamAttempts,
  });

  // Shared between the retrying /v1/messages route and the generic /v1 chain
  // so a locally rejected request is reported identically on both.
  const onAnthropicEmptyPool = (err: EmptyPoolError, _req: Request, res: Response) => {
    stats.totalErrors++;
    logError("proxy", 503, err.message);
    res.status(503).json({
      type: "error",
      error: { type: "no_accounts", message: err.message },
    });
  };
  const onAnthropicNoEligibleAccount = (err: NoEligibleAccountError, req: Request) => {
    stats.totalErrors++;
    const entry = createLocalRoutingErrorLog(err.reason, req._ccRouteContext?.modelFamily);
    stats.addLog(entry);
    logError(entry.accountId, entry.statusCode ?? 0, entry.details ?? "no-eligible");
  };
  const onAnthropicRefreshFailure = (account: Account) => {
    stats.totalErrors++;
    logError(account.id, 401, "Token refresh failed");
  };

  // Claude-bound POST /v1/messages goes through its own transport with
  // router-side 429 failover and 5xx retry; every other /v1 endpoint stays on
  // the generic byte-transparent proxy below.
  mountAnthropicMessagesRoute(app, {
    target,
    timeoutMs: proxyRequestTimeoutMs,
    pool,
    sessionRouter,
    usageRuntime,
    ...upstreamAttempts,
    needsRefresh,
    refresh: account => refreshAccountIfCurrent(account, pool, { persist: persistAnthropicAccounts }),
    onRefreshFailure: onAnthropicRefreshFailure,
    onEmptyPool: onAnthropicEmptyPool,
    onNoEligibleAccount: onAnthropicNoEligibleAccount,
    // A relayed 401 means the token is stale: refresh in the background so
    // the next request succeeds without making this client wait on it. A 401
    // right after a refresh does not rotate again (no refresh storm).
    onUpstream401: account => {
      void refreshAfterUpstream401(account, pool, { persist: persistAnthropicAccounts }).catch(console.error);
    },
    // Refresh in the background to narrow only ambiguity-owned global state
    // when fresh usage proves a requested-model exhaustion.
    onRateLimited: (route, ambiguousCooldownToken) => {
      queueMicrotask(() => {
        void usageRefresher.refreshAfterCurrent(route.account).then(result => {
          if (result.ok) {
            reconcileAmbiguousRateLimitCooldown(route, pool, ambiguousCooldownToken);
          }
        });
      });
    },
  });

  // ─── Proxy middleware ──────────────────────────────────────────────────────
  // IMPORTANT: selfHandleResponse must be false (default) for SSE streaming to
  // work transparently. Setting it to true breaks streaming.
  const proxy = createAnthropicProxy({
    target,
    timeoutMs: proxyRequestTimeoutMs,
    on: {
      proxyReq: (proxyReq, req) => {
        const account = (req as Request)._ccAccount;
        if (!account) return;

        // Replace the placeholder/proxy auth token with the real OAuth token.
        // Claude Code sends ANTHROPIC_AUTH_TOKEN as "Authorization: Bearer proxy-managed".
        // We replace it with the real OAuth token for this account.
        proxyReq.setHeader("authorization", `Bearer ${account.tokens.accessToken}`);

        // Remove x-api-key if present — OAuth authentication uses Authorization Bearer,
        // not x-api-key. Having both set can cause conflicts at Anthropic's side.
        proxyReq.removeHeader("x-api-key");

        // CRITICAL: api.anthropic.com requires the "oauth-2025-04-20" beta flag to
        // accept OAuth tokens (sk-ant-oat01-*). Without it the request is rejected
        // with "OAuth authentication is currently not supported."
        // APPEND — do NOT replace — so existing betas (tools, computer-use, etc.)
        // are preserved. Shared with the retrying /v1/messages transport.
        proxyReq.setHeader("anthropic-beta", withOAuthBeta(proxyReq.getHeader("anthropic-beta")));

        // All other headers are forwarded automatically by http-proxy-middleware:
        //   anthropic-version         — required by Anthropic API
        //   X-Claude-Code-Session-Id  — session aggregation header sent by Claude Code
        //   content-type              — always application/json
        if ((req as Request)._ccRawBody) {
          proxyReq.setHeader("content-length", Buffer.byteLength((req as Request)._ccRawBody!));
          proxyReq.write((req as Request)._ccRawBody);
        }
      },

      proxyRes: (proxyRes, req, response) => {
        const account = (req as Request)._ccAccount;
        const route = (req as Request)._ccRoute;
        if (!account) return;

        const status = proxyRes.statusCode ?? 0;
        const durationMs = (req as Request)._startTime
          ? Date.now() - (req as Request)._startTime!
          : undefined;
        annotateActiveSpan("proxy.request", {
          httpStatusCode: status,
          outcome: httpOutcome(status),
          ...(durationMs !== undefined ? { operationDurationMs: durationMs } : {}),
        });

        // Complete the pending log entry with response info
        const pendingLog = (req as Request)._pendingLog ?? {
          ts: Date.now(),
          accountId: account.id,
          model: "-",
          type: "route" as const,
        };
        pendingLog.statusCode = status;
        if (durationMs !== undefined) pendingLog.durationMs = durationMs;

        const failureRouting = route
          ? applyUpstreamFailureRoutingDetailed(
              status,
              proxyRes.headers,
              route,
              sessionRouter,
              pool,
            )
          : undefined;
        const cooldownSeconds = failureRouting?.cooldownSeconds;

        if (status === 401) {
          // Token invalid or expired mid-request.
          // Forward the 401 to the client (Claude Code will retry on 401).
          // Schedule a background refresh so the next request succeeds.
          stats.totalErrors++;
          account.errorCount++;
          pendingLog.type = "error";
          pendingLog.details = route
            ? routeFailureDetails(route, "token-invalid")
            : "token-invalid";
          logError(account.id, 401, "Token invalid — scheduling background refresh");

          // Skipped within a minute of the last successful refresh.
          void refreshAfterUpstream401(account, pool, { persist: persistAnthropicAccounts }).catch(console.error);
        } else if (status === 429) {
          // Rate limited — put account on cooldown for Retry-After seconds.
          stats.totalErrors++;
          account.errorCount++;
          const retryAfter = cooldownSeconds ?? 60;
          pendingLog.type = "error";
          pendingLog.details = route
            ? routeFailureDetails(route, "rate-limited", failureRouting?.limitingScope)
            : "rate-limited";
          logError(account.id, 429, `Rate limited — cooldown ${retryAfter}s`);
          // Refresh in the background to narrow only ambiguity-owned global
          // state when fresh usage proves a requested-model exhaustion. The
          // current upstream response remains on the native proxy stream.
          queueMicrotask(() => {
            void usageRefresher.refreshAfterCurrent(account).then(result => {
              if (result.ok && route) {
                reconcileAmbiguousRateLimitCooldown(
                  route,
                  pool,
                  failureRouting?.ambiguousCooldownToken,
                );
              }
            });
          });
        } else if (status === 529) {
          // Anthropic service overloaded — short cooldown on this account.
          stats.totalErrors++;
          account.errorCount++;
          pendingLog.type = "error";
          pendingLog.details = route
            ? routeFailureDetails(route, "service-overloaded")
            : "service-overloaded";
          logError(account.id, 529, "Service overloaded — cooldown 30s");
        } else if (status >= 500) {
          // Any other upstream 5xx passes through byte-transparent — but it
          // must not pass through the DIAGNOSTICS silently: an overnight
          // Anthropic 500 stopped an unattended Claude session while this
          // log showed nothing and the stats reported a clean night. The
          // question "did the proxy or the upstream fail?" was only
          // answerable by cross-referencing the client's own transcript.
          // Unlike 429/529 this takes no cooldown: a plain 5xx says nothing
          // about the account's capacity and can even be request-specific,
          // so cooling the account down would punish it for upstream's (or
          // the request's) problem.
          stats.totalErrors++;
          account.errorCount++;
          pendingLog.type = "error";
          pendingLog.details = route
            ? routeFailureDetails(route, "upstream-error")
            : "upstream-error";
          logError(account.id, status, "Upstream server error (passed through)");
        }

        // ── Capture rate limit utilization from response headers ────────────
        applyRateLimitHeaders(account, proxyRes.headers as Record<string, string | string[] | undefined>);

        const entry = pendingLog as LogEntry;
        stats.addLog(entry);

        // ── Capture token usage from Anthropic response body ─────────────────
        // Passive stream-lifecycle + token-usage taps, shared with the
        // retrying /v1/messages transport (see anthropic-response-capture.ts).
        attachAnthropicResponseCapture(
          proxyRes,
          response,
          entry,
          (req as Request)._startTime ?? Date.now(),
        );
      },

      error: (err: Error, _req: IncomingMessage, res: ServerResponse | Socket) => {
        const request = _req as Request;
        if (request._ccUsageEntry) finishUsageAttempt(request._ccUsageEntry, false);
        request._ccReleaseLease?.();
        stats.totalErrors++;
        logError("proxy", 0, err.message);

        // Complete the pending log entry for connection-level errors
        const pendingLog = request._pendingLog;
        if (pendingLog) {
          pendingLog.type = "error";
          pendingLog.statusCode = 0;
          pendingLog.details = request._ccRoute
            ? routeFailureDetails(request._ccRoute, "proxy-error")
            : "proxy-error";
          if (request._startTime) {
            pendingLog.durationMs = Date.now() - request._startTime;
          }
          stats.addLog(pendingLog as LogEntry);
        }

        // res may be a Socket (WebSocket upgrade) — only respond on HTTP ServerResponse
        if (res instanceof ServerResponse && !res.headersSent) {
          // Match Anthropic's error response format so Claude Code handles it gracefully
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            type: "error",
            error: { type: "proxy_error", message: err.message },
          }));
        }
      },
    },
  });

  // ─── /v1/* — select account, refresh if needed, then proxy ───────────────
  // CRITICAL: Do NOT use express.json() here — it consumes the body stream
  // and breaks SSE streaming passthrough.
  app.use("/v1", createAnthropicRoutingMiddleware({
    usageRuntime,
    sessionRouter,
    onEmptyPool: onAnthropicEmptyPool,
    onNoEligibleAccount: onAnthropicNoEligibleAccount,
  }), createAnthropicRefreshMiddleware({
    needsRefresh,
    refresh: account => refreshAccountIfCurrent(account, pool, { persist: persistAnthropicAccounts }),
    onRefreshFailure: onAnthropicRefreshFailure,
  }), (req, _res, next) => {
    const route = req._ccRoute!;
    const account = route.account;
    req._startTime = Date.now();
    const source = route.sessionId !== undefined
      ? "cli" as const
      : req.headers["x-api-key"]
      ? "desktop" as const
      : "api" as const;

    annotateActiveSpan("proxy.request", {
      provider: "anthropic",
      route: "messages",
      modelFamily: modelFamilyOf(req._ccRouteContext?.requestedModel ?? "-"),
      requestSource: source,
      accountPoolSize: pool.getAll().length,
      concurrency: pool.getInFlight(account.id),
    });

    req._pendingLog = {
      ts: Date.now(),
      accountId: account.id,
      model: "-",
      type: "route",
      method: req.method,
      path: req.path,
      source,
      details: routeReasonDetails(route),
    };
    stats.totalRequests++;

    logRoute(
      account.id,
      account.requestCount,
      Math.round((account.tokens.expiresAt - Date.now()) / 60_000),
    );

    next();
  }, proxy);

  // ─── Local shutdown for `cc-router stop` (loopback only, behind the secret) ─
  registerShutdownRoute(app, () => { void shutdown(); });

  // /cc-router/* is cc-router's own namespace: a path no route above handled
  // is a 404 here, never a request for the upstream.
  app.all(/^\/cc-router(\/|$)/i, (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // ─── Catch-all: forward everything else (LiteLLM UI, /v1/models, etc.) ──
  // The proxy secret authenticates the client to cc-router only; it must never
  // reach api.anthropic.com or LiteLLM with a request forwarded unchanged.
  app.use("/", createProxyMiddleware<Request, ServerResponse>({
    target,
    changeOrigin: true,
    on: { proxyReq: proxyReq => stripProxySecretHeaders(proxyReq, secretMatches) },
  }));
  // Last: body-parser and handler errors answer JSON, never the HTML stack page.
  app.use(createJsonErrorMiddleware());

  // ─── Graceful shutdown ────────────────────────────────────────────────────
  /** Run one final step. A failure is logged, and the steps after it still run. */
  const finalStep = (what: string, run: () => void): boolean => {
    try {
      run();
      return true;
    } catch (error) {
      console.error(chalk.red(`  ✗ Could not ${what}: ${error instanceof Error ? error.message : String(error)}`));
      return false;
    }
  };
  /**
   * Save every token held in memory before the process goes away (shutdown,
   * or the restart after an auto-update). True when every step succeeded.
   */
  const saveForExit = async (): Promise<boolean> => {
    const stopped = finalStep("stop the background refreshers", () => {
      usageRefresher.stop();
      openAIUsageRefresher.stop();
      accountInfoCache.stop();
    });
    // A refresh in flight rotates its refresh token: saving before its answer
    // lands would write the old one, which the server has already retired.
    const refreshes = Promise.all([waitForAllAccountRefreshes(), waitForOpenAIRefreshes()]);
    if (!await settleWithin(refreshes, REFRESH_SHUTDOWN_DEADLINE_MS)) {
      console.error(chalk.yellow(
        `  Token refreshes still running after ${REFRESH_SHUTDOWN_DEADLINE_MS / 1000} s, saving what is in memory.`,
      ));
    }
    const results = [
      stopped,
      finalStep("save the Claude accounts", () => persistAnthropicAccounts(pool.getAll())),
      finalStep("save the OpenAI accounts", () => persistOpenAIAccounts(openAIAccounts)),
      finalStep("close the usage store", () => usageRuntime.close()),
    ];
    return results.every(Boolean);
  };

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    // A second signal while the bounded waits below run must not repeat the
    // persistence work.
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(chalk.yellow("\nShutting down, saving tokens..."));
    // Whatever fails, the PID file and the lock go and the process exits:
    // a proxy left half shut down would hold both without serving anything.
    let saved = false;
    try {
      saved = await saveForExit();
    } finally {
      const pidRemoved = finalStep("remove the PID file", () => { if (managesPidFile()) removePid(); });
      const released = finalStep("release the accounts lock", () => instanceLock.release());
      try { await shutdownTelemetryWithin(TELEMETRY_SHUTDOWN_DEADLINE_MS); } catch { /* best effort */ }
      // Code 1 tells a service manager that something was not saved.
      process.exit(saved && pidRemoved && released ? 0 : 1);
    }
  };
  // ─── Update handling ──────────────────────────────────────────────────────
  // Auto-update is OFF by default: installing code unattended from the npm
  // registry (no signature/provenance check) turns any publish-channel
  // compromise into RCE across every running proxy. Default behaviour is
  // notify-only, like pip/npm. Opt in explicitly with `autoUpdate: true` in
  // config or CC_ROUTER_AUTO_UPDATE=1.
  const cfg = readConfig();
  const autoUpdate =
    (cfg.autoUpdate === true || process.env["CC_ROUTER_AUTO_UPDATE"] === "1") &&
    process.env["CC_ROUTER_NO_AUTO_UPDATE"] !== "1";
  if (autoUpdate) {
    const AUTO_UPDATE_INTERVAL = 6 * 60 * 60 * 1000; // 6 hours
    const runAutoUpdate = async () => {
      try {
        const check = await checkForUpdate();
        if (!check.updateAvailable || check.diff === "major") return;
        console.log(chalk.cyan(`[auto-update] v${check.current} → v${check.latest} (${check.diff})`));
        const ok = await performUpdate(check.latest);
        if (ok) {
          console.log(chalk.green("[auto-update] Restarting with new version..."));
          await saveForExit();
          restartSelf();
        }
      } catch (err) {
        console.error(chalk.gray(`[auto-update] Check failed: ${(err as Error).message}`));
      }
    };
    // First check 60s after startup, then every 6h
    setTimeout(runAutoUpdate, 60_000).unref();
    setInterval(runAutoUpdate, AUTO_UPDATE_INTERVAL).unref();
  } else {
    // Notify-only: a single background check shortly after startup. Never
    // installs — just prints the banner telling the user how to update.
    setTimeout(() => {
      void checkForUpdate()
        .then(printUpdateBanner)
        .catch(() => { /* network check is non-critical */ });
    }, 60_000).unref();
  }

  // ─── Start ────────────────────────────────────────────────────────────────
  // HOST env var lets teams bind to 0.0.0.0 for LAN/VPS shared access.
  // Defaults to 127.0.0.1 (localhost-only) for single-user safety.
  const host = process.env["HOST"] ?? "127.0.0.1";

  // Hard safety net: never expose the proxy on a non-loopback interface without
  // a secret. Every start path funnels through app.listen(host), so this guards
  // the daemon / service / HOST=0.0.0.0 cases the interactive wizard can't.
  const isLoopbackHost = (h: string): boolean =>
    h === "127.0.0.1" || h === "::1" || h === "localhost" || h === "::ffff:127.0.0.1";
  if (!isLoopbackHost(host) && !proxySecret) {
    console.error(chalk.red(
      `\n✗ Refusing to bind ${host}:${port} without a proxy secret.\n` +
      `  Exposing the proxy to the network without authentication would let\n` +
      `  anyone who can reach it use your Claude/OpenAI accounts.\n` +
      `  Fix: run 'cc-router start' and set a password when asked, or add a\n` +
      `  "proxySecret" to ~/.cc-router/config.json. To bind localhost only,\n` +
      `  unset HOST.\n`,
    ));
    process.exit(1);
  }

  // Default loopback must answer on BOTH IPv4 and IPv6 loopback. On Windows
  // (and anywhere getaddrinfo lists ::1 before 127.0.0.1) a client resolving
  // "localhost" reaches ::1 first; if we listen only on 127.0.0.1 that
  // connection is never accepted and the client hangs until it times out —
  // which is exactly why every Claude request "times out" once the proxy is
  // running. Binding both loopback addresses keeps us localhost-only (unlike
  // :: / 0.0.0.0) while accepting whichever family the client picks. An
  // explicit HOST, including HOST=127.0.0.1, is honoured verbatim.
  const bindAddresses = process.env["HOST"] === undefined ? ["127.0.0.1", "::1"] : [host];

  const listenOn = (addr: string, p: number): Promise<ReturnType<typeof app.listen>> =>
    new Promise((resolve, reject) => {
      const s = app.listen(p, addr);
      const onError = (error: Error) => { s.off("listening", onListening); reject(error); };
      const onListening = () => { s.off("error", onError); resolve(s); };
      s.once("error", onError);
      s.once("listening", onListening);
    });

  // The primary bind (IPv4 loopback, or the explicit HOST) must succeed.
  let server: ReturnType<typeof app.listen>;
  try {
    server = await listenOn(bindAddresses[0]!, port);
  } catch (error) {
    usageRefresher.stop();
    openAIUsageRefresher.stop();
    accountInfoCache.stop();
    usageRuntime.close();
    // A busy port is an operator problem, not a crash: one clear message
    // instead of an unhandled-rejection stack, and an exit code a service
    // manager does not answer with endless restarts.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      const [first, ...rest] = describePortInUse(port, await portHoldersWithin(listListeningPids(port)));
      console.error(chalk.red(`\n${first}`));
      for (const line of rest) console.error(chalk.yellow(line));
      process.exit(startupConflictExitCode());
    }
    // Every other code ends here too. Rethrown, it became an unhandled
    // rejection, and the refresh loop kept a process alive that held the lock
    // and the PID file without serving anything. Exit 1 lets launchd/systemd
    // retry, which cures a HOST that was not up yet at boot.
    const [first, ...rest] = describeListenError(bindAddresses[0]!, port, error);
    console.error(chalk.red(`\n${first}`));
    for (const line of rest) console.error(chalk.yellow(line));
    process.exit(1);
  }

  // Secondary loopback binds must not block startup. A host without IPv6
  // (EAFNOSUPPORT / EADDRNOTAVAIL) skips them for good. Anything else, usually
  // EADDRINUSE from a stale process still holding [::1]:<port>, is retried in
  // the background: giving up would leave `localhost` clients on Windows
  // hanging for the whole life of this process. Reuse the port the primary
  // actually bound so `port: 0` still pairs both families.
  const boundPort = (server.address() as { port: number } | null)?.port ?? port;
  const extraServers: Array<ReturnType<typeof app.listen>> = [];
  const retryTimers = new Set<NodeJS.Timeout>();
  let primaryClosed = false;
  const bindSecondary = async (addr: string, attempt: number): Promise<void> => {
    if (primaryClosed) return;
    try {
      const s = await listenOn(addr, boundPort);
      if (primaryClosed) { s.close(); return; }
      extraServers.push(s);
      if (attempt > 0) console.log(chalk.gray(`  (loopback ${addr}:${boundPort} is bound now)`));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL") {
        console.log(chalk.gray(`  (note: loopback ${addr} is not available on this host, skipped)`));
        return;
      }
      if (attempt === 0) {
        console.log(chalk.yellow(`  ⚠ loopback ${addr}:${boundPort} is busy (${code ?? (error as Error).message}), retrying every ${SECONDARY_BIND_RETRY_MS / 1000}s`));
      }
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        void bindSecondary(addr, attempt + 1);
      }, SECONDARY_BIND_RETRY_MS);
      timer.unref();
      retryTimers.add(timer);
    }
  };
  for (const addr of bindAddresses.slice(1)) await bindSecondary(addr, 0);
  server.once("close", () => {
    primaryClosed = true;
    for (const timer of retryTimers) clearTimeout(timer);
    for (const s of extraServers) s.close();
  });

  for (const signal of shutdownSignals()) process.on(signal, () => { void shutdown(); });

  {
    // Write PID and port for daemon/service process management
    if (managesPidFile()) {
      writePid(process.pid, boundPort);
    }
    instanceLock.setPort(boundPort);

    const totalAccountCount = accounts.length + openAIAccounts.length;
    logStartup(port, host, mode, target, {
      anthropic: accounts.length,
      openai: openAIAccounts.length,
    });
    console.log(autoUpdate
      ? chalk.gray("  Auto-update: enabled (patch/minor)")
      : chalk.gray("  Auto-update: off (notify-only) — run 'cc-router update' to install"));
    console.log(autoFailover
      ? chalk.gray("  Auto-failover: on — 429/5xx retried across accounts before the first relayed byte")
      : chalk.gray("  Auto-failover: off — upstream failures pass through; clients own retries"));

    recordProxyStarted(totalAccountCount);
    startProxyHeartbeat(() => pool.getAll().length + openAIPool.getAll().length);
  }
  server.once("close", () => usageRuntime.close());
}
