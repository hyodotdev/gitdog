import { v } from "convex/values";
import { internalAction } from "../../convex/_generated/server";
import { createAnthropicFederationAuthorizer } from "../../convex/_ai/federation";
import type {
  AiProvider,
  ChatCompletionOptions,
  ChatMessage,
} from "../../convex/_ai/model";
import { ChatProviderRequestError } from "../../convex/_ai/providerErrors";
import { ClaudeProvider, OpenAIProvider } from "../../convex/_ai/providers";
import { codebaseTools } from "../../convex/_ai/tools/definitions";
import { REVIEW_RESPONSE_FORMAT } from "../../convex/pullRequests/review";

type Step = {
  step: string;
  ok: boolean;
  finishReason?: string;
  servedModel?: string;
  httpStatus?: number;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
};

/**
 * Sends one model the request shapes Gitdog relies on, with fixed prompts and
 * no user data: a tool call, the answer after it with its reasoning sent back
 * and tool calls no longer allowed, and a schema-constrained review.
 */
export const checkModel = internalAction({
  args: {
    provider: v.union(v.literal("anthropic"), v.literal("openai")),
    modelId: v.string(),
    name: v.string(),
    effort: v.string(),
  },
  handler: async (_ctx, { provider: providerId, ...model }) => {
    if (
      process.env.CONVEX_SITE_URL !==
      "https://fortunate-chihuahua-679.convex.site"
    )
      throw new Error("Development model check only");
    const federated = process.env.ANTHROPIC_AUTH_MODE === "federation";
    const provider: AiProvider =
      providerId === "anthropic"
        ? new ClaudeProvider(
            federated ? "" : (process.env.ANTHROPIC_API_KEY ?? ""),
            federated ? createAnthropicFederationAuthorizer() : undefined,
            { model },
          )
        : new OpenAIProvider(process.env.OPENAI_API_KEY ?? "", model);
    const steps: Step[] = [];
    const run = async (
      step: string,
      messages: ChatMessage[],
      options: ChatCompletionOptions,
      accept: (
        result: Awaited<ReturnType<AiProvider["chat"]>>,
      ) => boolean | undefined,
    ) => {
      try {
        const result = await provider.chat(messages, options);
        steps.push({
          step,
          ok: accept(result) === true,
          finishReason: result.finishReason,
          servedModel: result.servedModelId,
          inputTokens: result.usage?.promptTokens,
          outputTokens: result.usage?.completionTokens,
        });
        return result;
      } catch (error) {
        const request =
          error instanceof ChatProviderRequestError ? error : undefined;
        steps.push({
          step,
          ok: false,
          httpStatus: request?.options.httpStatus,
          error: request?.message ?? "Unexpected failure",
        });
        return undefined;
      }
    };

    const conversation: ChatMessage[] = [
      {
        role: "system",
        content: "You answer questions about a repository from its files.",
      },
      {
        role: "user",
        content:
          "Read src/limits.ts with the read_file tool, then say what MAX_FILES is.",
      },
    ];
    const called = await run(
      "tool call",
      conversation,
      { tools: codebaseTools, maxTokens: 4096 },
      (r) => r.finishReason === "tool_use" && Boolean(r.toolUse?.length),
    );
    if (called?.toolUse?.length)
      await run(
        "answer without more tool calls",
        [
          ...conversation,
          { role: "assistant", content: called.historyContent ?? [] },
          {
            role: "user",
            content: called.toolUse.map((tool) => ({
              type: "tool_result" as const,
              tool_use_id: tool.id,
              content:
                "File: src/limits.ts\nLines: 1-1\nexport const MAX_FILES = 37;",
            })),
          },
          { role: "user", content: "Answer now in one short sentence." },
        ],
        { tools: codebaseTools, toolChoice: "none", maxTokens: 4096 },
        (r) => r.finishReason === "stop" && r.content.includes("37"),
      );
    await run(
      "schema-constrained review",
      [
        {
          role: "system",
          content:
            "You review a pull request and return findings in the given format.",
        },
        {
          role: "user",
          content:
            "The change only fixes a typo in README.md: 'teh' became 'the'. There is nothing to report.",
        },
      ],
      { responseFormat: REVIEW_RESPONSE_FORMAT, maxTokens: 4096 },
      (r) =>
        r.finishReason === "stop" &&
        Array.isArray(
          (JSON.parse(r.content) as { findings?: unknown }).findings,
        ),
    );
    return steps;
  },
});
