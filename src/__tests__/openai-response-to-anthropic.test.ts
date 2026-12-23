import { describe, expect, it } from "vitest";
import { anthropicUsageForResponse, openAIResponseToAnthropicMessage } from "../protocol/openai-response-to-anthropic.js";
import { createOpenAIStreamToAnthropicNormalizer } from "../protocol/openai-stream-to-anthropic.js";

describe("openAIResponseToAnthropicMessage", () => {
  it("maps a completed OpenAI Responses JSON body to an Anthropic message JSON body", () => {
    expect(openAIResponseToAnthropicMessage({
      id: "resp_1",
      model: "gpt-5.5",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "Done." },
          ],
        },
      ],
      usage: {
        input_tokens: 12,
        output_tokens: 3,
      },
    })).toEqual({
      id: "resp_1",
      type: "message",
      role: "assistant",
      model: "gpt-5.5",
      content: [
        { type: "text", text: "Done." },
      ],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: 12,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 3,
      },
    });
  });

  it("splits OpenAI's input_tokens into Anthropic's three input fields without changing their sum", () => {
    expect(anthropicUsageForResponse({
      input_tokens: 12_000,
      input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000 },
      output_tokens: 9,
    })).toEqual({
      input_tokens: 1_000,
      cache_creation_input_tokens: 7_000,
      cache_read_input_tokens: 4_000,
      output_tokens: 9,
    });
    // Details that contradict the total must not push the sum past it.
    expect(anthropicUsageForResponse({
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 80, cache_write_tokens: 50 },
      output_tokens: 1,
    })).toEqual({
      input_tokens: 0,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 80,
      output_tokens: 1,
    });
    // Responses types usage as nullable; clients of this route need numbers.
    expect(anthropicUsageForResponse(null)).toEqual({
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    });
  });

  it("maps function calls to ordered Anthropic tool blocks", () => {
    const result = openAIResponseToAnthropicMessage({
      id: "resp_2",
      model: "gpt-5.5",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking." }] },
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: "{\"city\":\"Seoul\"}" },
      ],
      usage: { input_tokens: 12, output_tokens: 3 },
    });

    expect(result.content).toEqual([
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Seoul" } },
    ]);
    expect(result.stop_reason).toBe("tool_use");
  });

  it("ignores reasoning output items instead of turning them into tool calls", () => {
    const result = openAIResponseToAnthropicMessage({
      id: "resp_reasoning",
      model: "gpt-5.5",
      output: [
        { type: "reasoning", id: "rs_1", summary: [] } as never,
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
      ],
    });

    expect(result.content).toEqual([{ type: "text", text: "Done." }]);
    expect(result.stop_reason).toBe("end_turn");
  });

  it("preserves refusal content and its stop reason", () => {
    const result = openAIResponseToAnthropicMessage({
      id: "resp_refusal",
      model: "gpt-5.5",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "refusal", refusal: "I cannot help with that." }],
      }],
    });

    expect(result.content).toEqual([{ type: "text", text: "I cannot help with that." }]);
    expect(result.stop_reason).toBe("refusal");
  });

  it("ignores unsupported message content instead of treating it as a refusal", () => {
    const result = openAIResponseToAnthropicMessage({
      id: "resp_unknown_content",
      output: [{
        type: "message",
        role: "assistant",
        content: [
          { type: "audio", id: "audio_1" } as never,
          { type: "output_text", text: "Done." },
        ],
      }],
    });

    expect(result.content).toEqual([{ type: "text", text: "Done." }]);
    expect(result.stop_reason).toBe("end_turn");
  });

  it.each([
    ["malformed JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["a scalar", "1"],
  ])("rejects function arguments containing %s", (_case, argumentsJson) => {
    expect(() => openAIResponseToAnthropicMessage({
      id: "resp_invalid_tool",
      output: [{
        type: "function_call",
        call_id: "call_1",
        name: "dangerous_default_tool",
        arguments: argumentsJson,
      }],
    })).toThrow("Invalid OpenAI function call arguments");
  });

  it.each([
    ["call_id", { call_id: "", name: "read_file" }],
    ["name", { call_id: "call_1", name: "" }],
  ])("rejects function calls without a valid %s", (_field, metadata) => {
    expect(() => openAIResponseToAnthropicMessage({
      id: "resp_invalid_tool",
      output: [{
        type: "function_call",
        ...metadata,
        arguments: "{}",
      }],
    })).toThrow("Invalid OpenAI function call metadata");
  });

  it("reports max_tokens for a response that stopped at the output-token ceiling", () => {
    const message = openAIResponseToAnthropicMessage({
      id: "resp_1",
      model: "gpt-5.6-luna",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Par" }],
      }],
      usage: { input_tokens: 4, output_tokens: 7 },
    });

    expect(message.stop_reason).toBe("max_tokens");
    expect(message.content).toEqual([{ type: "text", text: "Par" }]);
  });

  it("keeps end_turn for an incomplete response stopped for another reason", () => {
    expect(openAIResponseToAnthropicMessage({
      id: "resp_1",
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
    }).stop_reason).toBe("end_turn");
  });

  it("agrees with the streaming normalizer on the stop reason for the same turn", () => {
    // The two translation paths must not disagree about how a turn ended just
    // because the client asked for a stream.
    const response = {
      id: "resp_1",
      model: "gpt-5.6-luna",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 4, output_tokens: 7 },
    };

    const collected = openAIResponseToAnthropicMessage(response);

    const normalizer = createOpenAIStreamToAnthropicNormalizer();
    normalizer.convert({ type: "response.created", response: { id: response.id } });
    const streamed = normalizer.convert({ type: "response.incomplete", response });
    const delta = streamed.find(e => e.type === "message_delta") as
      { delta?: { stop_reason?: string } } | undefined;

    expect(delta?.delta?.stop_reason).toBe(collected.stop_reason);
    expect(collected.stop_reason).toBe("max_tokens");
  });
});
