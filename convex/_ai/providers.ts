import {
  CLAUDE_API_ENDS_AT,
  GENERATION_MODELS,
  cacheAdjustedInputTokens,
} from "./config";
import { createAnthropicFederationAuthorizer } from "./federation";
import type {
  AiProvider,
  ChatMessage,
  ChatCompletionOptions,
  ChatCompletionResult,
  TextContent,
  ToolUseContent,
  ThinkingContent,
  FallbackContent,
  OpenAIReasoningContent,
} from "./model";
import { ChatProviderRequestError, type ProviderUsage } from "./providerErrors";

const REQUEST_TIMEOUT_MS = 120_000;
const MIN_REQUEST_TIME_MS = 30_000;
type RecordValue = Record<string, unknown>;
type HistoryContent =
  TextContent | ToolUseContent | ThinkingContent | FallbackContent;

function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokens(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function unavailable(message: string): ChatProviderRequestError {
  return new ChatProviderRequestError(message, "not_billed", {
    unavailable: true,
  });
}

function parts(message: ChatMessage) {
  return typeof message.content === "string"
    ? [{ type: "text" as const, text: message.content }]
    : message.content;
}

function systemPrompt(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === "system")
    .flatMap((m) =>
      parts(m).flatMap((p) => (p.type === "text" ? [p.text] : [])),
    )
    .join("\n\n");
}

async function request(
  url: string,
  headers: Record<string, string>,
  body: RecordValue,
  deadline?: number,
  options?: { timeoutMs?: number; endBy?: number; minTimeMs?: number },
): Promise<{ data: RecordValue; requestId?: string }> {
  let started = false;
  let requestId: string | undefined;
  try {
    const serialized = JSON.stringify(body);
    if (deadline !== undefined && Date.now() >= deadline)
      throw unavailable("Claude API access has ended");
    const limit = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const timeoutMs =
      options?.endBy === undefined
        ? limit
        : Math.min(limit, options.endBy - Date.now());
    // A request that would likely be cut off mid-flight, with its usage
    // unknown, is not sent at all.
    if (timeoutMs < Math.min(limit, options?.minTimeMs ?? MIN_REQUEST_TIME_MS))
      throw new ChatProviderRequestError(
        "Too little time is left for the request",
        "not_billed",
      );
    started = true;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: serialized,
      signal: AbortSignal.timeout(timeoutMs),
    });
    requestId =
      response.headers.get("request-id") ??
      response.headers.get("x-request-id") ??
      undefined;
    if (!response.ok) {
      // Read only bounded error metadata; never surface provider bodies or keys.
      const reader = response.body?.getReader();
      let text = "";
      if (reader) {
        while (text.length < 16_384) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder().decode(
            chunk.value.subarray(0, 16_384 - text.length),
          );
        }
        await reader.cancel().catch(() => undefined);
      }
      let error: RecordValue | undefined;
      try {
        const value: unknown = JSON.parse(text);
        if (record(value) && record(value.error)) error = value.error;
      } catch {
        /* Non-JSON rejection. */
      }
      const code =
        error?.code ??
        (record(error?.details) ? error.details.error_code : undefined);
      const creditExhausted =
        (response.status === 429 &&
          (code === "insufficient_quota" ||
            code === "credit_balance_exhausted" ||
            code === "enforced_spend_limit_reached")) ||
        (response.status === 402 && error?.type === "billing_error") ||
        ((response.status === 400 || response.status === 429) &&
          (error?.type === "invalid_request_error" ||
            error?.type === "rate_limit_error") &&
          typeof error.message === "string" &&
          /credit balance is too low|you have reached your specified (?:workspace )?API usage limits|(?:monthly|organization|workspace|account).*spend(?:ing)? (?:limit|cap)|spend limit.*(?:organization|workspace)/i.test(
            error.message,
          ));
      const notBilled = [400, 401, 402, 403, 404, 409, 413, 422, 429].includes(
        response.status,
      );
      throw new ChatProviderRequestError(
        `AI provider rejected the request with HTTP ${response.status}`,
        notBilled ? "not_billed" : "ambiguous",
        {
          httpStatus: response.status,
          providerRequestId: requestId,
          creditExhausted,
        },
      );
    }
    const data: unknown = await response.json();
    if (!record(data)) throw new Error("Invalid provider response");
    return { data, requestId };
  } catch (error) {
    if (error instanceof ChatProviderRequestError) throw error;
    throw new ChatProviderRequestError(
      "AI provider usage could not be verified",
      started ? "ambiguous" : "not_billed",
      { providerRequestId: requestId },
    );
  }
}

function usage(
  input: unknown,
  output: unknown,
  requestId?: string,
): ProviderUsage {
  if (
    !tokens(input) ||
    !tokens(output) ||
    !Number.isSafeInteger(input + output)
  ) {
    throw new ChatProviderRequestError(
      "AI provider returned invalid usage metadata",
      "ambiguous",
      { providerRequestId: requestId },
    );
  }
  return {
    promptTokens: input,
    completionTokens: output,
    totalTokens: input + output,
  };
}

export const CLAUDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

// A safety decline before any output is billed only in these categories.
const BILLED_REFUSAL_CATEGORIES = new Set([
  "bio",
  "frontier_llm",
  "reasoning_extraction",
]);

function isFallback(value: unknown): boolean {
  return record(value) && value.type === "fallback";
}

function parseTool(value: RecordValue, input: unknown): ToolUseContent {
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.name !== "string" ||
    value.name.length === 0 ||
    !record(input)
  ) {
    throw new Error("Invalid function call");
  }
  return { type: "tool_use", id: value.id, name: value.name, input };
}

/** The model and effort a provider runs with; Gitdog's own by default. */
export type ProviderModel = { modelId: string; name: string; effort: string };

export class ClaudeProvider implements AiProvider {
  readonly name: string;
  readonly modelId: string;
  readonly providerId = "anthropic";
  private readonly effort: string;
  constructor(
    private readonly apiKey: string,
    private readonly authorize?: () => Promise<Record<string, string>>,
    // Gitdog's own Claude access ends at CLAUDE_API_ENDS_AT; a user's own
    // key is not affected by that deadline, and may choose its model.
    private readonly routing: {
      enforceAccessDeadline?: boolean;
      model?: ProviderModel;
    } = {},
  ) {
    const model = routing.model ?? GENERATION_MODELS.anthropic;
    this.name = model.name;
    this.modelId = model.modelId;
    this.effort = model.effort;
  }

  private get enforceDeadline() {
    return this.routing.enforceAccessDeadline !== false;
  }

  async chat(
    messages: ChatMessage[],
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionResult> {
    if (this.enforceDeadline && Date.now() >= CLAUDE_API_ENDS_AT)
      throw unavailable("Claude API access has ended");
    if (!this.authorize && !this.apiKey.trim())
      throw unavailable("Anthropic API key is not configured");
    const system = systemPrompt(messages);
    const { data, requestId } = await request(
      "https://api.anthropic.com/v1/messages",
      {
        ...(this.authorize
          ? await this.authorize()
          : { "x-api-key": this.apiKey }),
        "anthropic-version": "2023-06-01",
        // A request declined by a safety classifier is re-run server-side on
        // the model Anthropic recommends for that refusal category.
        "anthropic-beta": CLAUDE_FALLBACK_BETA,
      },
      {
        model: this.modelId,
        fallbacks: "default",
        // The system prompt and tools are shared by every turn of a
        // conversation, and the caller marks longer prefixes it resends.
        ...(system
          ? {
              system: [
                {
                  type: "text",
                  text: system,
                  cache_control: { type: "ephemeral" },
                },
              ],
            }
          : {}),
        messages: messages
          .filter((m) => m.role !== "system")
          .map((m) => ({
            role: m.role,
            content: parts(m).flatMap((p) => {
              switch (p.type) {
                case "text":
                  return {
                    type: "text",
                    text: p.text,
                    ...(p.cache
                      ? { cache_control: { type: "ephemeral" } }
                      : {}),
                  };
                case "tool_use":
                  return {
                    type: p.type,
                    id: p.id,
                    name: p.name,
                    input: p.input,
                  };
                case "tool_result":
                case "thinking":
                case "redacted_thinking":
                case "fallback":
                  return p;
                case "openai_reasoning":
                  return [];
              }
            }),
          }))
          .filter((m) => m.content.length > 0),
        max_tokens: options?.maxTokens ?? 4096,
        thinking: { type: "adaptive" },
        output_config: {
          effort: this.effort,
          ...(options?.responseFormat
            ? {
                format: {
                  type: "json_schema",
                  schema: options.responseFormat.schema,
                },
              }
            : {}),
        },
        ...(options?.tools?.length
          ? {
              tools: options.tools,
              ...(options.toolChoice
                ? { tool_choice: { type: options.toolChoice } }
                : {}),
            }
          : {}),
      },
      this.enforceDeadline ? CLAUDE_API_ENDS_AT : undefined,
      options,
    );
    const counts = record(data.usage) ? data.usage : {};
    // With fallbacks, top-level usage covers the attempt that produced the
    // message. A declined attempt before it is not charged to the account:
    // most declines are free, and counting it could exceed the reservation.
    // Cached prompt tokens count as the input they cost on the model that
    // answered.
    const cacheWrite = counts.cache_creation_input_tokens ?? 0;
    const cacheRead = counts.cache_read_input_tokens ?? 0;
    if (
      !tokens(counts.input_tokens) ||
      !tokens(cacheWrite) ||
      !tokens(cacheRead)
    )
      throw new ChatProviderRequestError(
        "AI provider returned invalid usage metadata",
        "ambiguous",
        { providerRequestId: requestId },
      );
    const billed = usage(
      cacheAdjustedInputTokens(
        typeof data.model === "string" ? data.model : this.modelId,
        counts.input_tokens,
        cacheWrite,
        cacheRead,
      ),
      counts.output_tokens,
      requestId,
    );
    try {
      if (data.stop_reason === "refusal") {
        const details = record(data.stop_details) ? data.stop_details : {};
        // Only a short identifier is kept: it is stored and shown on PRs.
        const category =
          typeof details.category === "string" &&
          /^[a-z0-9_-]{1,40}$/.test(details.category)
            ? details.category
            : "unknown";
        // Output already produced is billed; a decline before any output is
        // billed only in some categories.
        const charged =
          billed.completionTokens > 0 ||
          BILLED_REFUSAL_CATEGORIES.has(category);
        throw new ChatProviderRequestError(
          "Claude declined the request",
          charged ? "billed" : "not_billed",
          {
            ...(charged ? { usage: billed } : {}),
            providerRequestId: requestId,
            refusal: category,
          },
        );
      }
      // After a fallback, later turns of the conversation are served by the
      // fallback model directly, with no fallback block, so read the model
      // that answered rather than only the block.
      const servedModelId =
        typeof data.model === "string" &&
        data.model &&
        data.model !== this.modelId &&
        data.model.length <= 128
          ? data.model
          : undefined;
      const answered = {
        usage: billed,
        provider: this.name,
        modelId: this.modelId,
        ...(servedModelId ? { servedModelId } : {}),
        providerId: this.providerId,
        providerRequestId: requestId,
      };
      if (data.stop_reason === "schema_enforcement_failed")
        return { content: "", finishReason: "schema_failed", ...answered };
      if (!Array.isArray(data.content)) throw new Error("Missing content");
      // A fallback block marks where a declined model handed over; anything
      // else before the last one belongs to a declined attempt and is dropped.
      const content: unknown[] = data.content;
      const lastFallback = content.map(isFallback).lastIndexOf(true);
      const kept = content.filter(
        (p, index) => index > lastFallback || isFallback(p),
      );
      if (kept.every(isFallback)) throw new Error("Missing content");
      const history: HistoryContent[] = kept.map((p) => {
        if (!record(p)) throw new Error("Invalid content block");
        if (p.type === "text" && typeof p.text === "string")
          return { type: "text", text: p.text };
        if (p.type === "tool_use") return parseTool(p, p.input);
        if (
          p.type === "thinking" &&
          typeof p.thinking === "string" &&
          typeof p.signature === "string"
        ) {
          return {
            type: "thinking",
            thinking: p.thinking,
            signature: p.signature,
          };
        }
        if (p.type === "redacted_thinking" && typeof p.data === "string")
          return { type: "redacted_thinking", data: p.data };
        if (
          p.type === "fallback" &&
          record(p.from) &&
          typeof p.from.model === "string" &&
          record(p.to) &&
          typeof p.to.model === "string"
        ) {
          return {
            type: "fallback",
            from: { model: p.from.model },
            to: { model: p.to.model },
          };
        }
        throw new Error("Unsupported content block");
      });
      const toolUse = history.filter(
        (p): p is ToolUseContent => p.type === "tool_use",
      );
      const finishReason =
        data.stop_reason === "tool_use"
          ? "tool_use"
          : data.stop_reason === "max_tokens"
            ? "length"
            : ["end_turn", "stop_sequence"].includes(String(data.stop_reason))
              ? "stop"
              : "provider_error";
      if (finishReason === "tool_use" && toolUse.length === 0)
        throw new Error("Missing tool call");
      return {
        content: history
          .flatMap((p) => (p.type === "text" ? [p.text] : []))
          .join("\n"),
        finishReason,
        toolUse: toolUse.length ? toolUse : undefined,
        historyContent: history,
        ...answered,
      };
    } catch (error) {
      if (error instanceof ChatProviderRequestError) throw error;
      throw new ChatProviderRequestError(
        "Claude response could not be processed",
        "billed",
        { usage: billed, providerRequestId: requestId },
      );
    }
  }
}

export class OpenAIProvider implements AiProvider {
  readonly name: string;
  readonly modelId: string;
  readonly providerId = "openai";
  private readonly effort: string;
  constructor(
    private readonly apiKey: string,
    model: ProviderModel = GENERATION_MODELS.openai,
  ) {
    this.name = model.name;
    this.modelId = model.modelId;
    this.effort = model.effort;
  }

  async chat(
    messages: ChatMessage[],
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionResult> {
    if (!this.apiKey.trim())
      throw unavailable("OpenAI API key is not configured");
    const input: RecordValue[] = [];
    for (const message of messages) {
      if (message.role === "system") continue;
      for (const p of parts(message)) {
        switch (p.type) {
          case "text":
            input.push({
              role: message.role,
              content: p.text,
              ...(message.role === "assistant" && p.openAIPhase
                ? { phase: p.openAIPhase }
                : {}),
            });
            break;
          case "tool_use":
            input.push({
              type: "function_call",
              call_id: p.id,
              name: p.name,
              arguments: JSON.stringify(p.input),
            });
            break;
          case "tool_result":
            input.push({
              type: "function_call_output",
              call_id: p.tool_use_id,
              output: p.content,
            });
            break;
          // Claude's signed thinking and fallback markers are meaningful only
          // to Anthropic.
          case "thinking":
          case "redacted_thinking":
          case "fallback":
            break;
          case "openai_reasoning":
            input.push({
              type: "reasoning",
              id: p.id,
              encrypted_content: p.encryptedContent,
              summary: p.summary,
            });
            break;
        }
      }
    }
    const { data, requestId } = await request(
      "https://api.openai.com/v1/responses",
      {
        Authorization: `Bearer ${this.apiKey}`,
      },
      {
        model: this.modelId,
        instructions: systemPrompt(messages),
        input,
        store: false,
        reasoning: { effort: this.effort },
        include: ["reasoning.encrypted_content"],
        max_output_tokens: options?.maxTokens ?? 4096,
        ...(options?.responseFormat
          ? {
              text: {
                format: {
                  type: "json_schema",
                  name: options.responseFormat.name,
                  strict: true,
                  schema: options.responseFormat.schema,
                },
              },
            }
          : {}),
        // Explicit mode with no breakpoint disables cache reads and writes.
        prompt_cache_options: { mode: "explicit", ttl: "30m" },
        ...(options?.tools?.length
          ? {
              tools: options.tools.map((t) => ({
                type: "function",
                name: t.name,
                description: t.description,
                parameters: t.input_schema,
                strict: false,
              })),
              ...(options.toolChoice
                ? { tool_choice: options.toolChoice }
                : {}),
            }
          : {}),
      },
      undefined,
      options,
    );
    const counts = record(data.usage) ? data.usage : {};
    const details = record(counts.input_tokens_details)
      ? counts.input_tokens_details
      : {};
    // Should OpenAI still report cache usage, its writes and reads are part
    // of input_tokens and count as the input they cost on this model.
    const cacheWrite = details.cache_write_tokens ?? 0;
    const cacheRead = details.cached_tokens ?? 0;
    if (
      !tokens(counts.input_tokens) ||
      !tokens(counts.output_tokens) ||
      !tokens(cacheWrite) ||
      !tokens(cacheRead) ||
      cacheWrite + cacheRead > counts.input_tokens ||
      counts.total_tokens !== counts.input_tokens + counts.output_tokens
    )
      throw new ChatProviderRequestError(
        "OpenAI returned inconsistent usage metadata",
        "ambiguous",
        { providerRequestId: requestId },
      );
    const billed = usage(
      cacheAdjustedInputTokens(
        this.modelId,
        counts.input_tokens - cacheWrite - cacheRead,
        cacheWrite,
        cacheRead,
      ),
      counts.output_tokens,
      requestId,
    );
    try {
      if (!Array.isArray(data.output)) throw new Error("Invalid output");
      const history: Array<
        TextContent | ToolUseContent | OpenAIReasoningContent
      > = [];
      let refused = false;
      for (const item of data.output as unknown[]) {
        if (!record(item)) throw new Error("Invalid output item");
        if (item.type === "reasoning") {
          if (
            typeof item.id !== "string" ||
            !item.id ||
            typeof item.encrypted_content !== "string" ||
            !item.encrypted_content ||
            !Array.isArray(item.summary)
          )
            throw new Error("Invalid encrypted reasoning item");
          const summary = item.summary.map((part: unknown) => {
            if (
              !record(part) ||
              part.type !== "summary_text" ||
              typeof part.text !== "string"
            )
              throw new Error("Invalid reasoning summary");
            return { type: "summary_text" as const, text: part.text };
          });
          history.push({
            type: "openai_reasoning",
            id: item.id,
            encryptedContent: item.encrypted_content,
            summary,
          });
        } else if (item.type === "function_call") {
          if (typeof item.arguments !== "string")
            throw new Error("Invalid tool arguments");
          history.push(
            parseTool(
              { ...item, id: item.call_id },
              JSON.parse(item.arguments),
            ),
          );
        } else if (item.type === "message" && Array.isArray(item.content)) {
          if (
            item.phase !== undefined &&
            item.phase !== "commentary" &&
            item.phase !== "final_answer"
          ) {
            throw new Error("Invalid assistant message phase");
          }
          for (const p of item.content as unknown[]) {
            if (!record(p)) throw new Error("Invalid content block");
            if (p.type === "output_text" && typeof p.text === "string")
              history.push({
                type: "text",
                text: p.text,
                ...(item.phase ? { openAIPhase: item.phase } : {}),
              });
            else if (p.type === "refusal") refused = true;
            else throw new Error("Unsupported content block");
          }
        } else throw new Error("Unsupported output item");
      }
      const toolUse = history.filter(
        (p): p is ToolUseContent => p.type === "tool_use",
      );
      const finishReason = refused
        ? "content_filter"
        : data.status === "incomplete"
          ? "length"
          : data.status !== "completed"
            ? "provider_error"
            : toolUse.length
              ? "tool_use"
              : "stop";
      return {
        content: history
          .flatMap((p) => (p.type === "text" ? [p.text] : []))
          .join("\n"),
        finishReason,
        historyContent: history,
        toolUse: toolUse.length ? toolUse : undefined,
        usage: billed,
        provider: this.name,
        modelId: this.modelId,
        providerId: this.providerId,
        providerRequestId: requestId,
      };
    } catch {
      throw new ChatProviderRequestError(
        "OpenAI response could not be processed",
        "billed",
        { usage: billed, providerRequestId: requestId },
      );
    }
  }
}

export class CreditFallbackProvider implements AiProvider {
  private active: AiProvider;
  private callIndex = 0;
  // Out of credit stays out of credit for the rest of a run, so later calls
  // skip the primary instead of asking it again.
  private primaryExhausted = false;
  constructor(
    readonly primary: AiProvider,
    readonly fallback: AiProvider,
    readonly options: { enforceClaudeDeadline?: boolean } = {},
  ) {
    this.active = this.primaryEnabled() ? primary : fallback;
  }
  private primaryEnabled() {
    return (
      this.options.enforceClaudeDeadline === false ||
      Date.now() < CLAUDE_API_ENDS_AT
    );
  }
  get keySource() {
    return this.primary.keySource === "user" &&
      this.fallback.keySource === "user"
      ? ("user" as const)
      : undefined;
  }
  get name() {
    return this.active.name;
  }
  get modelId() {
    return this.active.modelId;
  }
  get providerId() {
    return this.active.providerId;
  }

  async chat(
    messages: ChatMessage[],
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionResult> {
    const callOptions = {
      ...options,
      billingLabel: options?.billingLabel ?? `route/${this.callIndex++}`,
    };
    if (this.primaryEnabled() && !this.primaryExhausted) {
      try {
        this.active = this.primary;
        const result = await this.primary.chat(messages, callOptions);
        if (result.providerId === this.fallback.providerId)
          this.active = this.fallback;
        return result;
      } catch (error) {
        if (!(error instanceof ChatProviderRequestError) || !error.canFallback)
          throw error;
        this.primaryExhausted = error.options.creditExhausted === true;
      }
    }
    this.active = this.fallback;
    const result = await this.fallback.chat(messages, callOptions);
    if (result.providerId === this.primary.providerId)
      this.active = this.primary;
    return result;
  }
}

export function getCreditFallbackProvider(): AiProvider {
  const mode = process.env.ANTHROPIC_AUTH_MODE ?? "api-key";
  if (mode !== "api-key" && mode !== "federation")
    throw new Error("Unsupported ANTHROPIC_AUTH_MODE");
  return new CreditFallbackProvider(
    new ClaudeProvider(
      mode === "api-key" ? (process.env.ANTHROPIC_API_KEY ?? "") : "",
      mode === "federation" ? createAnthropicFederationAuthorizer() : undefined,
    ),
    new OpenAIProvider(process.env.OPENAI_API_KEY ?? ""),
  );
}
