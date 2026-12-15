/**
 * Validate an OAuth access token against the Anthropic API.
 *
 * Uses GET /v1/models — lightweight call that doesn't create any resources.
 * Required header: anthropic-version (per API spec).
 * Auth: Authorization: Bearer <token> (OAuth tokens use Bearer, not x-api-key).
 */
import {
  classifyHttpSetupFailure,
  classifyNetworkSetupFailure,
  type SetupDiagnosticError,
} from "../telemetry/setup-diagnostics.js";

export type ValidationResult =
  | { valid: true }
  /** Human-readable reason if invalid, plus its closed telemetry classification */
  | { valid: false; reason: string; diagnostic: SetupDiagnosticError };

/** A stalled connection must not leave setup stuck at "Validating tokens". */
const VALIDATION_TIMEOUT_MS = 15_000;

export async function validateToken(accessToken: string): Promise<ValidationResult> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/models", {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "anthropic-version": "2023-06-01",
        // Required for api.anthropic.com to accept OAuth tokens (sk-ant-oat01-*)
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
    });

    if (res.ok) return { valid: true };

    const reason = res.status === 401
      ? "Token invalid or expired (401)"
      : res.status === 403
        ? "Token lacks required scopes (403) — needs user:inference"
        // Any other non-ok status is unexpected but the token may still work
        : `Unexpected HTTP ${res.status}`;
    return {
      valid: false,
      reason,
      diagnostic: classifyHttpSetupFailure("token_validation", res.status, reason),
    };
  } catch (err) {
    // Network error or timeout: can't validate, let user decide
    const reason = (err as Error | undefined)?.name === "TimeoutError"
      ? `Timed out after ${VALIDATION_TIMEOUT_MS / 1000}s waiting for api.anthropic.com`
      : `Network error: ${(err as Error).message}`;
    return {
      valid: false,
      reason,
      diagnostic: classifyNetworkSetupFailure("token_validation", err, reason),
    };
  }
}
