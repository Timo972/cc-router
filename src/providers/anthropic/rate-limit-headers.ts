import type { Account, AccountRateLimits } from "../../proxy/types.js";
import { nextEventSequence } from "../../proxy/event-sequence.js";

/**
 * Rate-limit extraction from Anthropic's unified response headers. Lives
 * apart from the server so both Anthropic transports (the generic /v1 proxy
 * and the retrying /v1/messages route) capture the same snapshot.
 */

function inferPlan(requestsLimit: number): string {
  if (requestsLimit <= 0) return "";
  if (requestsLimit <= 100) return "Pro";
  if (requestsLimit <= 500) return "Max 5x";
  return "Max 20x";
}

/**
 * Anthropic reports `allowed`, `allowed_warning` or `rejected`. `rejected` is
 * the limited state; `rate_limited` is kept for older responses and fixtures.
 * Reading `rejected` as allowed kept a spent account in rotation.
 */
function isLimitedStatus(status: string): boolean {
  return status === "rejected" || status === "rate_limited";
}

/**
 * An account on paid extra usage is answered `rejected` together with an
 * overage status of `allowed` or `allowed_warning` (Claude Code reads that
 * pair as "using overage"). Its subscription window is spent, but the request
 * was served, so the account is not limited. Reading the pair as limited
 * benched an account the pool had routed to on purpose for extra usage.
 */
function isUsingOverage(overageStatus: string): boolean {
  return overageStatus === "allowed" || overageStatus === "allowed_warning";
}

function extractRateLimits(headers: Record<string, string | string[] | undefined>): AccountRateLimits | null {
  const h = (name: string) => String(headers[name] ?? "");
  const status = h("anthropic-ratelimit-unified-status");
  if (!status) return null; // No unified headers in this response

  const requestsLimit = parseInt(h("anthropic-ratelimit-requests-limit"), 10) || 0;
  const limited = isLimitedStatus(status.trim().toLowerCase()) &&
    !isUsingOverage(h("anthropic-ratelimit-unified-overage-status").trim().toLowerCase());

  return {
    status: limited ? "rate_limited" : "allowed",
    fiveHourUtil: parseFloat(h("anthropic-ratelimit-unified-5h-utilization")) || 0,
    fiveHourReset: parseInt(h("anthropic-ratelimit-unified-5h-reset"), 10) || 0,
    sevenDayUtil: parseFloat(h("anthropic-ratelimit-unified-7d-utilization")) || 0,
    sevenDayReset: parseInt(h("anthropic-ratelimit-unified-7d-reset"), 10) || 0,
    claim: h("anthropic-ratelimit-unified-representative-claim"),
    plan: inferPlan(requestsLimit),
    requestsLimit,
    lastUpdated: Date.now(),
    // Wall-clock ms ties with the usage refresh the router starts from this
    // same response, so the ordering token is what makes them comparable.
    lastUpdatedSeq: nextEventSequence(),
  };
}

/** Apply upstream rate-limit headers without discarding the usage snapshot. */
export function applyRateLimitHeaders(
  account: Account,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const rateLimits = extractRateLimits(headers);
  if (!rateLimits) return false;
  account.rateLimits = { ...account.rateLimits, ...rateLimits };
  return true;
}
