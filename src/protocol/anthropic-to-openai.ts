import type {
  AnthropicContent,
  AnthropicDocumentBlock,
  AnthropicImageBlock,
  AnthropicMessagesRequest,
  AnthropicToolResultBlock,
} from "./anthropic-types.js";
import type {
  OpenAIInputContent,
  OpenAIInputImage,
  OpenAIInputItem,
  OpenAIInputRole,
  OpenAIResponsesRequest,
} from "./openai-responses-types.js";
import { parseModelRef } from "./model-ref.js";
import type { ModelRoutingConfig } from "./model-ref.js";

/** A request the OpenAI route cannot translate; the route answers it with a 400. */
export class AnthropicConversionError extends Error {
  override name = "AnthropicConversionError";
}

const IMAGE_PLACEHOLDER = "[image]";
// The Codex backend has no verified way to take a PDF, so the model is told a
// document was there instead of silently losing it.
const DOCUMENT_PLACEHOLDER = "[document omitted: not supported on the OpenAI route]";

function stringifySystem(system: AnthropicMessagesRequest["system"]): string | undefined {
  if (system === undefined) return undefined;
  if (typeof system === "string") return system;
  return system.map(block => block.text).join("\n");
}

/** A `data:` URL for an inline image, the URL itself for a linked one. */
function imageUrl(block: AnthropicImageBlock): string | undefined {
  const source = block.source;
  if (source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string") {
    return `data:${source.media_type};base64,${source.data}`;
  }
  if (source?.type === "url" && typeof source.url === "string") return source.url;
  return undefined;
}

/**
 * Content where the Responses API takes only a string: text parts are kept in
 * order, an image leaves a placeholder in place and is collected into `images`
 * so it can still reach the model next to the text.
 */
function textParts(content: unknown, images: OpenAIInputImage[]): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const item of content as Array<{ type?: unknown; text?: unknown }>) {
    if (typeof item !== "object" || item === null) continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "image") {
      const url = imageUrl(item as AnthropicImageBlock);
      if (url) images.push({ type: "input_image", image_url: url });
      parts.push(IMAGE_PLACEHOLDER);
    } else if (item.type === "document") {
      parts.push(documentText(item as AnthropicDocumentBlock, images));
    }
  }
  return parts;
}

/** Text and content-block documents carry their text; anything else (PDF, file id) cannot be forwarded. */
function documentText(block: AnthropicDocumentBlock, images: OpenAIInputImage[]): string {
  const source = block.source;
  if (source?.type === "text" && typeof source.data === "string") return source.data;
  if (source?.type === "content") {
    const parts = textParts(source.content, images);
    if (parts.length > 0) return parts.join("\n");
  }
  return DOCUMENT_PLACEHOLDER;
}

/** The Responses `function_call_output` takes a string; `images` follow in a user message. */
function toolResultOutput(block: AnthropicToolResultBlock, images: OpenAIInputImage[]): string {
  const output = textParts(block.content, images).join("\n");
  // Responses has no error flag on a function output, so the text carries it.
  if (block.is_error === true) return output ? `Error: ${output}` : "Error";
  return output;
}

function messageToOpenAIItems(role: OpenAIInputRole, content: AnthropicContent): OpenAIInputItem[] {
  const textType = role === "assistant" ? "output_text" as const : "input_text" as const;
  if (typeof content === "string") {
    return [{ role, content: [{ type: textType, text: content }] }];
  }
  if (!Array.isArray(content)) {
    throw new AnthropicConversionError("Each message content must be a string or an array of content blocks");
  }

  const items: OpenAIInputItem[] = [];
  let pendingContent: OpenAIInputContent[] = [];
  const toolResultImages: OpenAIInputImage[] = [];
  const flushText = () => {
    if (pendingContent.length === 0) return;
    items.push({ role, content: pendingContent });
    pendingContent = [];
  };

  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    if (block.type === "text") {
      pendingContent.push({ type: textType, text: block.text });
      continue;
    }

    // Only a user turn can carry images and documents; Claude never sends
    // them on an assistant turn, so there is nothing to keep there.
    if (block.type === "image") {
      if (role !== "user") continue;
      const url = imageUrl(block);
      pendingContent.push(url
        ? { type: "input_image", image_url: url }
        : { type: "input_text", text: IMAGE_PLACEHOLDER });
      continue;
    }

    if (block.type === "document") {
      if (role !== "user") continue;
      const images: OpenAIInputImage[] = [];
      pendingContent.push({ type: "input_text", text: documentText(block, images) }, ...images);
      continue;
    }

    if (block.type === "tool_use") {
      flushText();
      items.push({
        type: "function_call",
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      });
      continue;
    }

    if (block.type === "tool_result") {
      flushText();
      items.push({
        type: "function_call_output",
        call_id: block.tool_use_id,
        output: toolResultOutput(block, toolResultImages),
      });
      continue;
    }

    // thinking / redacted_thinking carry Claude-only signatures, and server
    // tool blocks have no Responses counterpart: neither can be replayed to
    // OpenAI, so they are left out of the translated history.
  }

  if (role === "user") pendingContent.push(...toolResultImages);
  flushText();
  return items;
}

export function anthropicToOpenAIResponses(
  req: AnthropicMessagesRequest,
  modelRouting: ModelRoutingConfig = {},
): OpenAIResponsesRequest {
  const parsed = parseModelRef(req.model, modelRouting);
  return {
    model: parsed.upstreamModel,
    instructions: stringifySystem(req.system),
    input: req.messages.flatMap(message => messageToOpenAIItems(message.role, message.content)),
    tools: req.tools?.map(tool => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    })),
    max_output_tokens: req.max_tokens,
    stream: req.stream,
  };
}
