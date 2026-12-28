import { describe, expect, it } from "vitest";
import { encodeSseEvent, parseSseLines } from "../protocol/sse.js";

describe("SSE helpers", () => {
  it("parses complete data events and keeps partial line remainder", () => {
    const parsed = parseSseLines("data: {\"type\":\"one\"}\n\ndata: {\"type\"");

    expect(parsed.events).toEqual([{ type: "one" }]);
    expect(parsed.remainder).toBe("data: {\"type\"");
  });

  it("names each encoded event after its type, as Anthropic SDK clients require", () => {
    expect(encodeSseEvent({ type: "message_start", message: { id: "msg_1" } })).toBe(
      "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\"}}\n\n",
    );
  });

  it("encodes an event without a usable type as a bare data message", () => {
    expect(encodeSseEvent({ value: 1 })).toBe("data: {\"value\":1}\n\n");
    expect(encodeSseEvent({ type: "bad\nevent: injected" })).toBe(
      "data: {\"type\":\"bad\\nevent: injected\"}\n\n",
    );
  });
});
