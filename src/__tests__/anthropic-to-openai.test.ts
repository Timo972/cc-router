import { describe, expect, it } from "vitest";
import { AnthropicConversionError, anthropicToOpenAIResponses } from "../protocol/anthropic-to-openai.js";

describe("anthropicToOpenAIResponses", () => {
  it("maps a simple Anthropic message request to an OpenAI Responses request", () => {
    const result = anthropicToOpenAIResponses({
      model: "openai/gpt-5.5",
      max_tokens: 256,
      system: "You are concise.",
      messages: [
        { role: "user", content: "Write a test." },
      ],
      stream: true,
    });

    expect(result).toEqual({
      model: "gpt-5.5",
      instructions: "You are concise.",
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "Write a test." }],
        },
      ],
      max_output_tokens: 256,
      stream: true,
    });
  });

  it("keeps assistant text and tool calls in valid Responses input items", () => {
    const result = anthropicToOpenAIResponses({
      model: "openai/gpt-5.5",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "I will inspect it." },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "README.md" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "CC-Router" }],
        },
      ],
      tools: [{
        name: "read_file",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      }],
    });

    expect(result.input).toEqual([
      { role: "assistant", content: [{ type: "output_text", text: "I will inspect it." }] },
      { type: "function_call", call_id: "toolu_1", name: "read_file", arguments: "{\"path\":\"README.md\"}" },
      { type: "function_call_output", call_id: "toolu_1", output: "CC-Router" },
    ]);
    expect(result.tools?.[0]).toEqual({
      type: "function",
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    });
  });

  it("forwards pasted images as Responses input_image items", () => {
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What is on this screenshot?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
          { type: "image", source: { type: "url", url: "https://example.com/cat.jpg" } },
        ],
      }],
    });

    expect(result.input).toEqual([{
      role: "user",
      content: [
        { type: "input_text", text: "What is on this screenshot?" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
        { type: "input_image", image_url: "https://example.com/cat.jpg" },
      ],
    }]);
  });

  it("drops thinking blocks from Claude history instead of treating them as tool results", () => {
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Let me think.", signature: "sig" },
            { type: "redacted_thinking", data: "opaque" },
            { type: "text", text: "Hello." },
          ],
        },
      ],
    });

    expect(result.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "hi" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Hello." }] },
    ]);
  });

  it("keeps plain-text documents and replaces other documents with a placeholder", () => {
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{
        role: "user",
        content: [
          { type: "document", source: { type: "text", media_type: "text/plain", data: "notes.txt contents" } },
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } },
          { type: "text", text: "Summarize both." },
        ],
      }],
    });

    expect(result.input).toEqual([{
      role: "user",
      content: [
        { type: "input_text", text: "notes.txt contents" },
        { type: "input_text", text: "[document omitted: not supported on the OpenAI route]" },
        { type: "input_text", text: "Summarize both." },
      ],
    }]);
  });

  it("keeps the text and images of a document made of content blocks", () => {
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: "iVBORw0KGgo=" } };
    const report = {
      type: "document" as const,
      source: { type: "content" as const, content: [{ type: "text" as const, text: "Page one." }, image, { type: "text" as const, text: "Page two." }] },
    };
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{
        role: "user",
        content: [
          { type: "document", source: { type: "content", content: "A single string." } },
          report,
          { type: "document", source: { type: "content", content: [] } },
          { type: "text", text: "Summarize." },
        ],
      }, {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "Found it:" }, report] }],
      }],
    });

    const inputImage = { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" };
    expect(result.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "A single string." },
          { type: "input_text", text: "Page one.\n[image]\nPage two." },
          inputImage,
          { type: "input_text", text: "[document omitted: not supported on the OpenAI route]" },
          { type: "input_text", text: "Summarize." },
        ],
      },
      { type: "function_call_output", call_id: "toolu_1", output: "Found it:\nPage one.\n[image]\nPage two." },
      { role: "user", content: [inputImage] },
    ]);
  });

  it("tolerates tool results without content and keeps their error flag", () => {
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1" },
          { type: "tool_result", tool_use_id: "toolu_2", content: "File not found", is_error: true },
          { type: "tool_result", tool_use_id: "toolu_3", is_error: true },
        ],
      }],
    });

    expect(result.input).toEqual([
      { type: "function_call_output", call_id: "toolu_1", output: "" },
      { type: "function_call_output", call_id: "toolu_2", output: "Error: File not found" },
      { type: "function_call_output", call_id: "toolu_3", output: "Error" },
    ]);
  });

  it("joins tool result text parts and forwards tool result images after the outputs", () => {
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [
              { type: "text", text: "Screenshot taken." },
              { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
              { type: "text", text: "Done." },
            ],
          },
          { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "ok" }] },
          { type: "text", text: "Continue." },
        ],
      }],
    });

    expect(result.input).toEqual([
      { type: "function_call_output", call_id: "toolu_1", output: "Screenshot taken.\n[image]\nDone." },
      { type: "function_call_output", call_id: "toolu_2", output: "ok" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Continue." },
          { type: "input_image", image_url: "data:image/jpeg;base64,/9j/4AAQ" },
        ],
      },
    ]);
  });

  it("skips content block types it cannot translate instead of crashing", () => {
    const result = anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "file", file_id: "file_1" } },
          { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} },
          { type: "text", text: "hi" },
        ],
      }],
    } as never);

    expect(result.input).toEqual([{
      role: "user",
      content: [
        { type: "input_text", text: "[image]" },
        { type: "input_text", text: "hi" },
      ],
    }]);
  });

  it("rejects a message whose content is neither a string nor a block array", () => {
    expect(() => anthropicToOpenAIResponses({
      model: "gpt-5",
      messages: [{ role: "user" }],
    } as never)).toThrow(AnthropicConversionError);
  });
});
