export interface ParsedSse {
  events: unknown[];
  remainder: string;
}

export interface ParseSseOptions {
  /**
   * Skip individual `data:` lines that are not valid JSON instead of throwing.
   *
   * Parsing is per line, so one malformed frame never discards the valid
   * events that arrived in the same chunk. Use this wherever parsing is
   * advisory — passive usage observation, or a relay that must keep streaming
   * whatever else it can. Leave it off where a malformed stream must surface
   * as an upstream error (e.g. `collectCodexResponseStream`).
   */
  tolerant?: boolean;
}

export function parseSseLines(input: string, options: ParseSseOptions = {}): ParsedSse {
  const lines = input.split("\n");
  const remainder = lines.pop() ?? "";
  const events: unknown[] = [];

  for (const line of lines) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === "[DONE]") continue;
    if (options.tolerant) {
      try {
        events.push(JSON.parse(payload));
      } catch {
        // Advisory parse — drop just this frame, keep the rest of the chunk.
      }
      continue;
    }
    events.push(JSON.parse(payload));
  }

  return { events, remainder };
}

/**
 * Encode one event for an Anthropic Messages stream. The event is named after
 * its `type`: the Anthropic SDK skips every SSE message without an `event:`
 * line, so a bare `data:` frame never reaches Claude Code at all. Only used
 * for translated streams; the /v1/responses relay forwards upstream bytes.
 */
export function encodeSseEvent(event: unknown): string {
  const type = typeof event === "object" && event !== null ? (event as { type?: unknown }).type : undefined;
  const name = typeof type === "string" && type !== "" && !/[\r\n]/.test(type) ? `event: ${type}\n` : "";
  return `${name}data: ${JSON.stringify(event)}\n\n`;
}
