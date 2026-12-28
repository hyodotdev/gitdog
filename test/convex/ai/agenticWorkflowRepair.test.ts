import { describe, expect, it } from "vitest";
import type { ActionCtx } from "../../../convex/_generated/server";
import type {
  AiProvider,
  ChatCompletionOptions,
  ChatCompletionResult,
  ChatMessage,
} from "../../../convex/_ai/model";
import {
  analyzeIssueWithTools,
  cleanValidationTopicFocus,
  getSuccessfulReadPath,
  validateIssueAnalysisResultShape,
} from "../../../convex/_ai/issueAnalysis/agenticWorkflow";

function createReadyContext(): ActionCtx {
  return {
    runQuery: async (_query, args: Record<string, unknown>) =>
      "expectedIndexVersion" in args
        ? { indexVersion: args.expectedIndexVersion ?? 1 }
        : [],
  } as unknown as ActionCtx;
}

const discussionReply = (suggestedResponse: string) =>
  JSON.stringify({
    isActionable: false,
    issueType: "discussion",
    reasoning: "Repository policy question",
    suggestedResponse,
    confidence: 0.6,
  });

const withoutCacheMarks = (messages: ChatMessage[]): ChatMessage[] =>
  JSON.parse(
    JSON.stringify(messages, (key, value: unknown) =>
      key === "cache" ? undefined : value,
    ),
  ) as ChatMessage[];

// The positions of the messages that hold a cache breakpoint.
const cachedMessages = (messages: ChatMessage[]): number[] =>
  messages.flatMap(({ content }, index) =>
    typeof content !== "string" &&
    content.some((part) => "cache" in part && part.cache)
      ? [index]
      : [],
  );

// Runs one analysis against scripted answers and records what was sent.
async function analyze(responses: ChatCompletionResult[]) {
  const calls: ChatMessage[][] = [];
  const result = await analyzeIssueWithTools(
    createReadyContext(),
    "repository-id" as never,
    { title: "Roadmap question", body: "Is this planned?" },
    {
      name: "Claude",
      modelId: "claude-opus-5-6",
      providerId: "anthropic",
      chat: async (messages) => {
        calls.push(structuredClone(messages));
        return responses[calls.length - 1];
      },
    },
  );
  return { result, calls };
}

describe("agentic response repair", () => {
  it.each([
    ["the final answer", ["stop"]],
    ["the answer after a cut-off turn", ["length", "stop"]],
  ] as const)(
    "fails the analysis when %s is prose instead of JSON",
    async (_name, finishReasons) => {
      const { result, calls } = await analyze(
        finishReasons.map((finishReason) => ({
          content: "I could not find anything about this.",
          finishReason,
        })),
      );
      expect(calls).toHaveLength(finishReasons.length);
      expect(result).toMatchObject({
        success: false,
        errors: ["Failed to parse final analysis response"],
      });
    },
  );

  it("fails the analysis when its one repair is prose instead of JSON", async () => {
    const { result, calls } = await analyze([
      { content: '{"isActionable": "yes"}', finishReason: "stop" },
      { content: "I cannot repair this.", finishReason: "stop" },
    ]);
    expect(calls).toHaveLength(2);
    expect(result.success).toBe(false);
  });

  it.each([
    "The repository does not decide this yet. Maintainers can run:\n\n```sh\nbun run plan\n```",
    "The repository does not decide this yet. Maintainers still need to pick:\n\n- the release\n- the owner",
    "Not supported on web.",
  ])("keeps a finished reply as written: %j", async (reply) => {
    const { result, calls } = await analyze([
      { content: discussionReply(reply), finishReason: "stop" },
    ]);
    expect(calls).toHaveLength(1);
    expect(result.output?.suggestedResponse).toBe(reply);
  });

  it("asks for the whole analysis again when its JSON was cut off", async () => {
    const reply =
      "The repository does not establish this policy; maintainers need to decide it.";
    const { result, calls } = await analyze([
      {
        content: discussionReply(reply).slice(0, -40),
        finishReason: "length",
      },
      { content: discussionReply(reply), finishReason: "stop" },
    ]);
    expect(calls).toHaveLength(2);
    expect(result.output?.suggestedResponse).toBe(reply);
  });

  it("answers the tool calls of a cut-off turn before asking again", async () => {
    // Claude refuses a conversation whose tool call has no result.
    const { result, calls } = await analyze([
      {
        content: "",
        finishReason: "length",
        historyContent: [
          { type: "thinking", thinking: "", signature: "signed" },
          { type: "tool_use", id: "t1", name: "read_file", input: {} },
        ],
      },
      {
        content: discussionReply(
          "The repository does not establish this policy; maintainers need to decide it.",
        ),
        finishReason: "stop",
      },
    ]);
    expect(result.success).toBe(true);
    expect(calls[1].at(-1)?.content).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "t1" }),
      expect.objectContaining({ type: "text" }),
    ]);
  });

  it.each([true, false])(
    "preserves native truncated reasoning without adding empty assistant text (history=%s)",
    async (nativeHistory) => {
      const history = [
        {
          type: "openai_reasoning" as const,
          id: "rs_test",
          encryptedContent: "encrypted-state",
          summary: [],
        },
      ];
      const calls: ChatMessage[][] = [];
      const provider: AiProvider = {
        name: "Sol",
        modelId: "gpt-6.1-sol",
        providerId: "openai",
        chat: async (messages) => {
          calls.push(structuredClone(messages));
          return calls.length === 1
            ? {
                content: "",
                finishReason: "length",
                historyContent: nativeHistory ? history : undefined,
              }
            : {
                content: JSON.stringify({
                  isActionable: false,
                  issueType: "discussion",
                  reasoning: "Repository policy question",
                  suggestedResponse:
                    "The repository does not establish this policy; maintainers need to decide it.",
                  confidence: 0.6,
                }),
                finishReason: "stop",
              };
        },
      };
      const result = await analyzeIssueWithTools(
        createReadyContext(),
        "repository-id" as never,
        { title: "Roadmap question", body: "Is this planned?" },
        provider,
      );
      expect(result.success).toBe(true);
      expect(calls).toHaveLength(2);
      const assistant = calls[1].filter(
        (message) => message.role === "assistant",
      );
      expect(assistant).toEqual(
        nativeHistory ? [{ role: "assistant", content: history }] : [],
      );
    },
  );

  it("ends the tool loop without changing what earlier turns were given", async () => {
    // Claude rejects earlier thinking blocks once the tools or the messages
    // before them change.
    const calls: ChatCompletionOptions[] = [];
    const sent: ChatMessage[][] = [];
    const provider: AiProvider = {
      name: "Claude",
      modelId: "claude-opus-5-6",
      providerId: "anthropic",
      chat: async (messages, options) => {
        calls.push(options!);
        sent.push([...messages]);
        if (options?.toolChoice !== "none") {
          const tool = {
            id: `call-${calls.length}`,
            name: "read_file",
            input: { path: "missing.ts" },
          };
          return {
            content: "",
            finishReason: "tool_use",
            toolUse: [tool],
            historyContent: [
              { type: "thinking", thinking: "", signature: "signed" },
              { type: "tool_use", ...tool },
            ],
          };
        }
        return calls.length === 10
          ? {
              content: "",
              finishReason: "length",
              historyContent: [
                { type: "thinking", thinking: "", signature: "signed" },
              ],
            }
          : {
              content: JSON.stringify({
                isActionable: false,
                issueType: "discussion",
                reasoning: "Repository policy question",
                suggestedResponse:
                  "The repository does not establish this policy; maintainers need to decide it.",
                confidence: 0.6,
              }),
              finishReason: "stop",
            };
      },
    };
    const result = await analyzeIssueWithTools(
      createReadyContext(),
      "repository-id" as never,
      { title: "Roadmap question", body: "Is this planned?" },
      provider,
    );
    expect(result.success).toBe(true);
    // Ten turns, and one more after the last was cut off.
    expect(calls).toHaveLength(11);
    expect(calls[0].tools?.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.tools).toEqual(calls[0].tools);
    // Cache breakpoints move from turn to turn but are not content.
    const content = sent.map(withoutCacheMarks);
    for (const [i, messages] of content.slice(0, -1).entries())
      expect(content[i + 1].slice(0, messages.length)).toEqual(messages);
    // Each turn reads the prefix the turn before it wrote.
    expect(cachedMessages(sent[0])).toEqual([]);
    expect(cachedMessages(sent[1])).toEqual([3]);
    expect(cachedMessages(sent[2])).toEqual([3, 5]);
    expect(cachedMessages(sent[3])).toEqual([5, 7]);
    // A request that forces the answer cannot read or reuse a cached prefix.
    expect(cachedMessages(sent[9])).toEqual([]);
    expect(cachedMessages(sent[10])).toEqual([]);
    expect(calls.map((call) => call.toolChoice)).toEqual([
      ...Array<undefined>(9).fill(undefined),
      "none",
      "none",
    ]);
  });

  it("removes GitHub author metadata and leading mentions from topic focus", () => {
    expect(
      cleanValidationTopicFocus(
        "[camelCaseUser [Maintainer]]: @gitdogbot Can you verify BillingClient.showInAppMessages()?",
      ),
    ).toBe("Can you verify BillingClient.showInAppMessages()?");
    expect(
      cleanValidationTopicFocus(
        "[camelCaseUser]: @scope/package fails during initialization",
      ),
    ).toBe("@scope/package fails during initialization");
    expect(
      cleanValidationTopicFocus(
        "[camelCaseUser]: [SomeAPI]: preserve this bracketed topic",
      ),
    ).toBe("[SomeAPI]: preserve this bracketed topic");
  });

  it("rejects invalid runtime result fields and confidence ranges", () => {
    expect(
      validateIssueAnalysisResultShape({
        isActionable: "yes",
        issueType: "bug",
        reasoning: "",
        confidence: 4,
      }),
    ).toEqual(
      expect.arrayContaining([
        "isActionable must be a boolean",
        "issueType is invalid",
        "reasoning must be a non-empty bounded string",
        "confidence must be a number between 0 and 1",
      ]),
    );
  });

  it("records only paths from successful read_file results", () => {
    expect(
      getSuccessfulReadPath(
        "read_file",
        { path: "src/index.ts" },
        "File: src/index.ts\nLines: 1-5",
      ),
    ).toBe("src/index.ts");
    expect(
      getSuccessfulReadPath(
        "read_file",
        { path: "missing.ts" },
        "File not found: missing.ts",
      ),
    ).toBeUndefined();
    expect(
      getSuccessfulReadPath(
        "search_code",
        { path: "src/index.ts" },
        "File: src/index.ts:1-5",
      ),
    ).toBeUndefined();
  });

  it("repairs a deterministic validation failure once and marks it for review", async () => {
    const responses: ChatCompletionResult[] = [
      {
        content: JSON.stringify({
          isActionable: true,
          issueType: "actionable",
          reasoning: "Missing support",
          suggestedResponse:
            "This API is not implemented. File a GitHub issue for this feature request, then wait for maintainer review before proceeding.",
          confidence: 0.9,
        }),
        finishReason: "stop",
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      },
      {
        content: JSON.stringify({
          isActionable: true,
          issueType: "actionable",
          reasoning: "Missing support",
          suggestedResponse:
            "This is already the feature request. The next step is maintainer review of the public API contract; no additional issue is needed.",
          confidence: 0.7,
        }),
        finishReason: "stop",
        usage: { promptTokens: 40, completionTokens: 15, totalTokens: 55 },
      },
    ];
    let callCount = 0;
    const provider: AiProvider = {
      name: "Test provider",
      modelId: "test-model",
      providerId: "test-provider",
      chat: async () => responses[callCount++],
    };
    const ctx = createReadyContext();

    const result = await analyzeIssueWithTools(
      ctx,
      "repository-id" as never,
      {
        title: "[Feature] Add SomeAPI support",
        body: "Please expose SomeAPI through the wrapper.",
      },
      provider,
    );

    expect(callCount).toBe(2);
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      wasRepaired: true,
      toolsUsed: 0,
      filesRead: 0,
      filesReadPaths: [],
      toolErrors: 0,
      validationPassed: true,
    });
    expect(result.output?.suggestedResponse).toContain(
      "no additional issue is needed",
    );
    expect(result.tokenUsage).toMatchObject({
      inputTokens: 140,
      outputTokens: 35,
      model: "test-model",
      provider: "test-provider",
    });
  });

  it("retains original feature-request context while focusing a follow-up API", async () => {
    const responses: ChatCompletionResult[] = [
      {
        content: JSON.stringify({
          isActionable: true,
          issueType: "actionable",
          reasoning: "Missing support",
          suggestedResponse:
            "BillingClient.showInAppMessages() is missing. File a GitHub issue for this feature request.",
          confidence: 0.9,
        }),
        finishReason: "stop",
      },
      {
        content: JSON.stringify({
          isActionable: true,
          issueType: "actionable",
          reasoning: "Missing support",
          suggestedResponse:
            "BillingClient.showInAppMessages() is already being tracked by this feature request; maintainer review is the next step.",
          confidence: 0.7,
        }),
        finishReason: "stop",
      },
    ];
    let callCount = 0;
    const provider: AiProvider = {
      name: "Test provider",
      modelId: "test-model",
      providerId: "test-provider",
      chat: async () => responses[callCount++],
    };
    const ctx = createReadyContext();

    const result = await analyzeIssueWithTools(
      ctx,
      "repository-id" as never,
      {
        title: "[Feature] Add BillingClient.showInAppMessages() support",
        body: "Expose the native API through the wrapper.",
      },
      provider,
      {
        validationFocus:
          "[camelCaseUser [Maintainer]]: @gitdogbot Can you verify BillingClient.showInAppMessages()?",
      },
    );

    expect(callCount).toBe(2);
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      wasRepaired: true,
      validationPassed: true,
    });
    expect(result.output?.suggestedResponse).not.toContain(
      "File a GitHub issue",
    );
  });

  it("repairs an out-of-range confidence before accepting the result", async () => {
    const responses: ChatCompletionResult[] = [
      {
        content: JSON.stringify({
          isActionable: false,
          issueType: "discussion",
          reasoning: "Repository policy question",
          suggestedResponse:
            "The repository does not establish this policy; maintainers need to decide it.",
          confidence: 9,
        }),
        finishReason: "stop",
      },
      {
        content: JSON.stringify({
          isActionable: false,
          issueType: "discussion",
          reasoning: "Repository policy question",
          suggestedResponse:
            "The repository does not establish this policy; maintainers need to decide it.",
          confidence: 0.6,
        }),
        finishReason: "stop",
      },
    ];
    let callCount = 0;
    const provider: AiProvider = {
      name: "Test provider",
      modelId: "test-model",
      providerId: "test-provider",
      chat: async () => responses[callCount++],
    };
    const ctx = createReadyContext();

    const result = await analyzeIssueWithTools(
      ctx,
      "repository-id" as never,
      { title: "Roadmap question", body: "Is this planned?" },
      provider,
    );

    expect(callCount).toBe(2);
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      confidence: 0.6,
      wasRepaired: true,
      validationPassed: true,
    });
    // The only earlier message is Gitdog's own instructions.
    expect(result.chatHistory).toEqual([]);
  });
});
