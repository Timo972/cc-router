import { describe, expect, it } from "vitest";
import { createOpenAIStreamToAnthropicNormalizer, openAIStreamEventToAnthropicEvents } from "../protocol/openai-stream-to-anthropic.js";

describe("openAIStreamEventToAnthropicEvents", () => {
  it("converts common Responses stream events to Anthropic message stream events", () => {
    const events = [
      ...openAIStreamEventToAnthropicEvents({
        type: "response.created",
        response: { id: "resp_1", model: "gpt-5.5" },
      }),
      ...openAIStreamEventToAnthropicEvents({
        type: "response.output_text.delta",
        delta: "Hel",
      }),
      ...openAIStreamEventToAnthropicEvents({
        type: "response.output_text.delta",
        delta: "lo",
      }),
      ...openAIStreamEventToAnthropicEvents({
        type: "response.completed",
        response: {
          id: "resp_1",
          model: "gpt-5.5",
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      }),
    ];

    expect(events).toEqual([
      {
        type: "message_start",
        message: {
          id: "resp_1",
          type: "message",
          role: "assistant",
          model: "gpt-5.5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hel" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "lo" },
      },
      {
        type: "content_block_stop",
        index: 0,
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 },
      },
      {
        type: "message_stop",
      },
    ]);
  });

  it("closes the message on response.incomplete, mapping the token ceiling to max_tokens", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_1", model: "gpt-5.6-luna" } });
    normalizer.convert({ type: "response.output_text.delta", delta: "Par" });

    // Without terminating the message the client is left waiting on a stream
    // that has already ended.
    expect(normalizer.convert({
      type: "response.incomplete",
      response: {
        id: "resp_1",
        incomplete_details: { reason: "max_output_tokens" },
        usage: { output_tokens: 7 },
      },
    })).toEqual([
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "max_tokens", stop_sequence: null },
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 },
      },
      { type: "message_stop" },
    ]);
  });

  it("emits nothing for a terminal event carrying no response object", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_1" } });
    normalizer.convert({ type: "response.output_text.delta", delta: "Par" });

    // The collector and the usage observer both read this frame as a failed
    // stream. Closing the message here would emit end_turn — telling the
    // client a truncated turn finished normally. Ending without message_stop
    // is what a truncated stream looks like, and what clients surface as the
    // error it is.
    for (const response of [null, [], "nope", 42]) {
      expect(normalizer.convert(
        { type: "response.incomplete", response } as Parameters<typeof normalizer.convert>[0],
      )).toEqual([]);
    }
  });

  it("falls back to end_turn for an incomplete response with another reason", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_1" } });

    expect(normalizer.convert({
      type: "response.incomplete",
      response: { id: "resp_1", incomplete_details: { reason: "content_filter" }, usage: {} },
    })).toEqual([
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
      { type: "message_stop" },
    ]);
  });

  it("keeps text block state isolated per normalizer instance", () => {
    const first = createOpenAIStreamToAnthropicNormalizer();
    const second = createOpenAIStreamToAnthropicNormalizer();

    first.convert({ type: "response.created", response: { id: "first" } });
    second.convert({ type: "response.created", response: { id: "second" } });
    first.convert({ type: "response.output_text.delta", delta: "a" });

    expect(second.convert({ type: "response.output_text.delta", delta: "b" })).toEqual([
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "b" },
      },
    ]);
  });

  it("streams function calls as Anthropic tool_use blocks", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    const events = [
      ...normalizer.convert({ type: "response.created", response: { id: "resp_2", model: "gpt-5.5" } }),
      ...normalizer.convert({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", call_id: "call_1", name: "get_weather" },
      }),
      ...normalizer.convert({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: "{\"city\":\"Seoul\"}",
      }),
      ...normalizer.convert({ type: "response.output_item.done", output_index: 0 }),
      ...normalizer.convert({
        type: "response.completed",
        response: { id: "resp_2", usage: { input_tokens: 10, output_tokens: 4 } },
      }),
    ];

    expect(events).toEqual([
      {
        type: "message_start",
        message: {
          id: "resp_2",
          type: "message",
          role: "assistant",
          model: "gpt-5.5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "call_1", name: "get_weather", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: "{\"city\":\"Seoul\"}" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4 },
      },
      { type: "message_stop" },
    ]);
  });

  it("keeps text and tool block indexes separate", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_3" } });

    expect(normalizer.convert({ type: "response.output_text.delta", output_index: 0, delta: "Checking." })[0])
      .toEqual({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    normalizer.convert({ type: "response.output_item.done", output_index: 0 });

    expect(normalizer.convert({
      type: "response.output_item.added",
      output_index: 2,
      item: { type: "function_call", call_id: "call_2", name: "read_file" },
    })[0]).toEqual({
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "call_2", name: "read_file", input: {} },
    });
  });

  it("uses arguments from output_item.done when no argument events were sent", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_4" } });
    normalizer.convert({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "call_3", name: "read_file" },
    });

    expect(normalizer.convert({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", arguments: "{\"path\":\"README.md\"}" },
    })).toEqual([
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: "{\"path\":\"README.md\"}" },
      },
      { type: "content_block_stop", index: 0 },
    ]);
  });

  it("streams refusal text and preserves the refusal stop reason", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    const events = [
      ...normalizer.convert({ type: "response.created", response: { id: "resp_refusal", model: "gpt-5.5" } }),
      ...normalizer.convert({ type: "response.refusal.delta", output_index: 0, delta: "I cannot help with that." }),
      ...normalizer.convert({ type: "response.output_item.done", output_index: 0 }),
      ...normalizer.convert({
        type: "response.completed",
        response: { id: "resp_refusal", usage: { input_tokens: 5, output_tokens: 6 } },
      }),
    ];

    expect(events).toEqual([
      {
        type: "message_start",
        message: {
          id: "resp_refusal",
          type: "message",
          role: "assistant",
          model: "gpt-5.5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "I cannot help with that." },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "refusal", stop_sequence: null },
        usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 6 },
      },
      { type: "message_stop" },
    ]);
  });

  it.each([
    [
      "a response.failed for an overloaded backend",
      { type: "response.failed", response: { id: "resp_1", error: { code: "server_is_overloaded", message: "Our servers are busy" } } },
      { type: "overloaded_error", message: "Our servers are busy" },
    ],
    [
      "a response.failed for a rate limit",
      { type: "response.failed", response: { id: "resp_1", error: { code: "rate_limit_exceeded", message: "Slow down" } } },
      { type: "rate_limit_error", message: "Slow down" },
    ],
    [
      "a response.failed without details",
      { type: "response.failed", response: { id: "resp_1" } },
      { type: "api_error", message: "Response failed" },
    ],
    [
      "a top-level error event",
      { type: "error", code: "server_error", message: "Something broke" },
      { type: "api_error", message: "Something broke" },
    ],
    [
      "an error event with a nested error object",
      { type: "error", error: { type: "usage_limit_reached", message: "Usage limit reached" } },
      { type: "rate_limit_error", message: "Usage limit reached" },
    ],
  ])("turns %s into an Anthropic error event", (_name, event, error) => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_1", model: "gpt-5" } });
    normalizer.convert({ type: "response.output_text.delta", delta: "Par" });

    expect(normalizer.convert(event as never)).toEqual([{ type: "error", error }]);
  });

  it("writes one error and nothing after it when `error` is followed by `response.failed`", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_1", model: "gpt-5" } });
    normalizer.convert({ type: "response.output_text.delta", delta: "Par" });

    expect(normalizer.convert({ type: "error", code: "server_error", message: "Something broke" })).toEqual([
      { type: "error", error: { type: "api_error", message: "Something broke" } },
    ]);
    // Codex sends `response.failed` after its `error` event. An Anthropic
    // stream ends at its error: no second error, no late deltas or stop.
    const later = [
      { type: "response.failed", response: { id: "resp_1", error: { code: "server_error", message: "Something broke" } } },
      { type: "error", message: "again" },
      { type: "response.output_text.delta", delta: "tial" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message" } },
      { type: "response.completed", response: { id: "resp_1", usage: { output_tokens: 1 } } },
      { type: "response.created", response: { id: "resp_2", model: "gpt-5" } },
    ];
    expect(later.flatMap(event => normalizer.convert(event as never))).toEqual([]);
  });

  it("translates a new stream again after reset() following an error", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.failed", response: { id: "resp_1" } });
    normalizer.reset();

    expect(normalizer.convert({ type: "response.created", response: { id: "resp_2", model: "gpt-5" } }))
      .toEqual([expect.objectContaining({ type: "message_start" })]);
  });

  it("rejects streamed function calls without a call_id", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_invalid" } });

    expect(() => normalizer.convert({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", name: "read_file" },
    })).toThrow("Invalid OpenAI function call metadata");
  });

  it("rejects a streamed function call whose final arguments are invalid JSON", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_invalid" } });
    normalizer.convert({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "call_1", name: "read_file" },
    });
    normalizer.convert({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      delta: "{",
    });

    expect(() => normalizer.convert({
      type: "response.output_item.done",
      output_index: 0,
    })).toThrow("Invalid OpenAI function call arguments");
  });

  it("rejects response.completed while a streamed function call is still open", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: "resp_incomplete" } });
    normalizer.convert({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "call_1", name: "read_file" },
    });
    normalizer.convert({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      delta: "{}",
    });

    expect(() => normalizer.convert({
      type: "response.completed",
      response: { id: "resp_incomplete" },
    })).toThrow("OpenAI function call ended before completion");
  });

});
