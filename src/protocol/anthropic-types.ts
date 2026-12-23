export type AnthropicRole = "user" | "assistant";

export interface AnthropicTextBlock {
  type: "text";
  text: string;
}

export interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface AnthropicImageBlock {
  type: "image";
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "url"; url: string }
    | { type: "file"; file_id: string };
}

export interface AnthropicDocumentBlock {
  type: "document";
  source:
    | { type: "text"; media_type?: string; data: string }
    | { type: "base64"; media_type: string; data: string }
    | { type: "url"; url: string }
    | { type: "content"; content: string | Array<AnthropicTextBlock | AnthropicImageBlock> }
    | { type: "file"; file_id: string };
  title?: string;
}

export interface AnthropicThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface AnthropicRedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  /** Optional: a tool that produced no output may omit it. */
  content?: string | Array<AnthropicTextBlock | AnthropicImageBlock | AnthropicDocumentBlock>;
  is_error?: boolean;
}

export type AnthropicContent =
  | string
  | Array<
    | AnthropicTextBlock
    | AnthropicToolUseBlock
    | AnthropicToolResultBlock
    | AnthropicImageBlock
    | AnthropicDocumentBlock
    | AnthropicThinkingBlock
    | AnthropicRedactedThinkingBlock
  >;

export interface AnthropicMessage {
  role: AnthropicRole;
  content: AnthropicContent;
}

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export interface AnthropicMessagesRequest {
  model?: string;
  max_tokens?: number;
  system?: string | AnthropicTextBlock[];
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  stream?: boolean;
}
