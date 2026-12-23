import { getCreditFallbackProvider } from "./providers";

export const DEFAULT_OUTPUT_TOKEN_LIMIT = 4_096;

export function getGenerationOutputReservationLimit(
  outputTokenLimit: number = DEFAULT_OUTPUT_TOKEN_LIMIT,
): number {
  if (!Number.isSafeInteger(outputTokenLimit) || outputTokenLimit < 1) {
    throw new Error("Output token limit is invalid");
  }
  return outputTokenLimit;
}

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content:
    | string
    | Array<
        | TextContent
        | ToolUseContent
        | ToolResultContent
        | ThinkingContent
        | FallbackContent
        | OpenAIReasoningContent
      >;
};

export type TextContent = {
  type: "text";
  text: string;
  // Ends a prompt prefix that later requests resend unchanged.
  cache?: boolean;
  openAIPhase?: "commentary" | "final_answer";
  thought?: boolean;
  thoughtSignature?: string;
};

export type ThinkingContent =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

// Where a turn passed from a Claude model that declined to the one that
// answered. Claude checks the thinking blocks around it by its position, so it
// goes back in place.
export type FallbackContent = {
  type: "fallback";
  from: { model: string };
  to: { model: string };
};

export type OpenAIReasoningContent = {
  type: "openai_reasoning";
  id: string;
  encryptedContent: string;
  summary: Array<{ type: "summary_text"; text: string }>;
};

export type ToolUseContent = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  thought?: boolean;
  thoughtSignature?: string;
};

export type ToolResultContent = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
};

export type ToolDefinition = {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
  };
};

export type ChatCompletionOptions = {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  tools?: ToolDefinition[];
  // "none" asks for an answer without tool calls. Pass it with the same tools
  // instead of leaving them out: Claude rejects earlier thinking blocks once
  // the tools they were produced with change.
  toolChoice?: "none";
  billingLabel?: string;
  // How long the provider may take; the provider's default when unset.
  timeoutMs?: number;
  // When the request must have ended (epoch ms), however long it waited to
  // start; a request with less than minTimeMs left (30 seconds unless set)
  // is not sent.
  endBy?: number;
  minTimeMs?: number;
  responseFormat?: {
    name: string;
    schema: Record<string, unknown>;
  };
};

export type ChatCompletionResult = {
  content: string;
  finishReason:
    | "stop"
    | "length"
    | "content_filter"
    | "tool_use"
    | "invalid_tool_call"
    // The answer never matched the requested schema. It is billed and its
    // content dropped; the same request sent again can succeed.
    | "schema_failed"
    | "provider_error";
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  provider?: string;
  modelId?: string;
  // The model that actually served the request when a refusal fallback
  // replaced modelId. Billing stays bound to modelId; cost uses this one.
  servedModelId?: string;
  providerId?: string;
  providerRequestId?: string;
  /** Provider-native parts needed to replay stateless tool conversations. */
  historyContent?: Array<
    | TextContent
    | ToolUseContent
    | ThinkingContent
    | FallbackContent
    | OpenAIReasoningContent
  >;
  toolUse?: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
  }>;
};

export interface AiProvider {
  chat(
    messages: Array<ChatMessage>,
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionResult>;
  name: string;
  modelId: string;
  providerId: string;
  /** "user" when the call runs on the repository owner's own provider key. */
  keySource?: "user";
}

export function getDefaultAiModel(): AiProvider {
  if (
    process.env.AI_GENERATION_ROUTE &&
    process.env.AI_GENERATION_ROUTE !== "claude-openai"
  ) {
    throw new Error("Unsupported AI_GENERATION_ROUTE");
  }
  return getCreditFallbackProvider();
}
