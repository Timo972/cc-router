export type OpenAIInputRole = "system" | "user" | "assistant" | "tool";

export interface OpenAIInputText {
  type: "input_text";
  text: string;
}

export interface OpenAIOutputText {
  type: "output_text";
  text: string;
}

export interface OpenAIRefusal {
  type: "refusal";
  refusal: string;
}

export interface OpenAIFunctionCall {
  type: "function_call";
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
}

export interface OpenAIFunctionCallOutput {
  type: "function_call_output";
  call_id: string;
  output: string;
}

/** An image in a user message: a URL or a `data:<media type>;base64,...` URL. */
export interface OpenAIInputImage {
  type: "input_image";
  image_url: string;
}

export type OpenAIInputContent = OpenAIInputText | OpenAIOutputText | OpenAIInputImage;

export interface OpenAIInputMessage {
  role: OpenAIInputRole;
  content: OpenAIInputContent[];
}

// Responses function calls and their outputs are top-level input items.
export type OpenAIInputItem = OpenAIInputMessage | OpenAIFunctionCall | OpenAIFunctionCallOutput;

export interface OpenAITool {
  type: "function";
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface OpenAIResponsesRequest {
  model: string;
  instructions?: string;
  input: OpenAIInputItem[];
  tools?: OpenAITool[];
  max_output_tokens?: number;
  stream?: boolean;
  store?: boolean;
  /** Codex thread id — stable per conversation; used for sticky routing and upstream cache routing. */
  prompt_cache_key?: string;
}

export interface OpenAIResponseOutputMessage {
  type: "message";
  role?: "assistant";
  content: Array<OpenAIOutputText | OpenAIRefusal>;
}

export type OpenAIResponseOutputItem = OpenAIResponseOutputMessage | OpenAIFunctionCall;

export interface OpenAIResponseUsage {
  /** Every input token of the request, including the cached and cache-written ones below. */
  input_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens?: number;
}

export interface OpenAIResponseCompleted {
  id: string;
  model?: string;
  output?: OpenAIResponseOutputItem[];
  /** `"completed"` | `"incomplete"` | `"failed"` | `"in_progress"`. */
  status?: string;
  /** Present when `status` is `"incomplete"` — e.g. `"max_output_tokens"`. */
  incomplete_details?: { reason?: string };
  usage?: OpenAIResponseUsage;
}
