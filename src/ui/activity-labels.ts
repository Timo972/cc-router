import type { LogEntry } from "../proxy/stats.js";

type ActivityLog = Pick<LogEntry, "accountId" | "statusCode" | "details">;

/**
 * Plain-language reading of a 429 activity entry, shown instead of the raw
 * routing code (`sticky:rate-limited:global:will-retry`), so the dashboard
 * says that this account hit its limit rather than only printing the status.
 * Returns undefined for every other entry, which keeps its details unchanged.
 */
export function describeRateLimitActivity(log: ActivityLog): string | undefined {
  if (log.statusCode !== 429) return undefined;

  // Details are a colon-separated routing code, optionally followed by
  // space-separated flags such as `client-cancelled`.
  const [code = "", ...flags] = (log.details ?? "").split(" ");
  const segments = code.split(":");
  // A local rejection covers every cooldown, a 529 overload included.
  if (segments[0] === "no-eligible") return "every available account is paused (limit or overload)";

  const limited = segments.indexOf("rate-limited");
  const tail = limited === -1 ? [] : segments.slice(limited + 1);
  const scopeAt = tail.findIndex(segment => segment === "model" || segment === "bucket");
  const scope = scopeAt === -1 ? undefined : tail[scopeAt + 1];

  const parts = [scope ? `limit reached for ${scope}` : "limit reached"];
  if (tail.includes("will-retry")) parts.push("retrying on another account");
  if (flags.includes("client-cancelled")) parts.push("client cancelled");
  return parts.join(" · ");
}
