import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import {
  isPermanentGenerationFailure,
  REPLAY_MISMATCH_MESSAGE,
} from "../../../convex/_ai/chatRecovery";
import * as agenticWorkflow from "../../../convex/_ai/issueAnalysis/agenticWorkflow";
import { ChatProviderRequestError } from "../../../convex/_ai/providerErrors";
import {
  CURRENT_PRIVACY_POLICY_VERSION,
  CURRENT_TERMS_VERSION,
} from "../../../convex/users/legal";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = import.meta.glob("../../../convex/**/*.ts");

type Kind = "follow_up" | "answer";

async function setup(kind: Kind) {
  const t = convexTest(schema, modules);
  const actionId = await t.run(async (ctx) => {
    const now = Date.now();
    const userId = await ctx.db.insert("users", {});
    await ctx.db.insert("userProfiles", {
      userId,
      githubUsername: "owner",
      minimumAgeAttestedAt: now,
      professionalUseAttestedAt: now,
      termsAcceptedVersion: CURRENT_TERMS_VERSION,
      privacyPolicyAcceptedVersion: CURRENT_PRIVACY_POLICY_VERSION,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("githubInstallations", {
      userId,
      installationId: 101,
      ownerGithubAccountId: "1",
      ownershipVerifiedAt: now,
      accountLogin: "owner",
      accountType: "User",
      targetType: "User",
      createdAt: now,
      updatedAt: now,
    });
    const repositoryId = await ctx.db.insert("repositories", {
      indexSyncPending: false,
      indexVersion: 1,
      indexStatus: "completed",
      indexProgressAt: now,
      ragStatus: "completed",
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      userId,
      installationId: 101,
      githubRepositoryId: 101,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      isActive: true,
      settings: {
        issueAssistantEnabled: true,
        autoFormatIssue: true,
        autoAnswerQuestions: true,
        tagMaintainersForCodeChanges: true,
        discussionAssistantEnabled: true,
        autoFormatDiscussion: true,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApproval: false,
        requireApprovalForDiscussions: false,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const ticketId = await ctx.db.insert("tickets", {
      aiInputVersion: 1,
      repositoryId,
      userId,
      githubRepo: "owner/repo",
      ticketType: "issue",
      githubNumber: 42,
      githubTitle: "Question",
      status: "open",
      createdAt: now,
    });
    return await ctx.db.insert("ticketActions", {
      ticketId,
      requestedByUserId: userId,
      actionType: kind,
      chatHistory: [{ role: "user", content: "Why?", timestamp: now }],
      userFeedback: kind === "answer" ? "Why?" : undefined,
      proposalVersion: 0,
      status: "pending",
      createdAt: now,
    });
  });
  const run = (
    replay: {
      replayReservationKey?: string;
      providerRetryAttempt?: number;
    } = {},
  ) =>
    kind === "follow_up"
      ? t.action(internal.ticketActions.internalAction.processFollowUp, {
          actionId,
          ...replay,
        })
      : t.action(internal.ticketActions.internalAction.regenerateWithFeedback, {
          actionId,
          ...replay,
        });
  const read = async () => (await t.run((ctx) => ctx.db.get(actionId)))!;
  return { t, run, read, actionId };
}

// Claude reads a file in the first turn and answers later turns with an error.
function claudeFailsAfterOneTurn(status: number) {
  let turns = 0;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (!String(input).startsWith("https://api.anthropic.com/"))
      return new Response("{}", { status: 503 });
    if (turns++ > 0) return Response.json({ error: {} }, { status });
    return Response.json({
      model: "claude-opus-5-6",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "missing.ts" },
        },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 4 },
    });
  });
}

async function cancelSchedules(
  t: ReturnType<typeof convexTest>,
): Promise<void> {
  await t.run(async (ctx) => {
    for (const job of await ctx.db.system
      .query("_scheduled_functions")
      .collect())
      if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
}

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(["follow_up", "answer"] as const)(
  "a failed %s generation with a paid turn behind it",
  (kind) => {
    it("fails at once when the provider rejects the request itself", async () => {
      claudeFailsAfterOneTurn(400);
      const { t, run, read } = await setup(kind);
      await run();
      expect(await read()).toMatchObject({
        status: "failed",
        errorMessage: "AI provider rejected the request with HTTP 400",
      });
      await cancelSchedules(t);
    });

    it("keeps the paid turn for a retry when the provider is only busy", async () => {
      claudeFailsAfterOneTurn(429);
      const { t, run, read } = await setup(kind);
      await run();
      expect(await read()).toMatchObject({
        status: "pending",
        resultCheckpointKey: expect.any(String),
      });
      await cancelSchedules(t);
    });

    it("fails a replay whose request no longer matches the paid one", async () => {
      claudeFailsAfterOneTurn(429);
      const { t, run, read, actionId } = await setup(kind);
      await run();
      const { resultCheckpointKey } = await read();
      await t.run((ctx) =>
        ctx.db.patch(actionId, {
          chatHistory: [{ role: "user", content: "How?", timestamp: 1 }],
          ...(kind === "answer" ? { userFeedback: "How?" } : {}),
        }),
      );
      await run({ replayReservationKey: resultCheckpointKey });
      expect(await read()).toMatchObject({
        status: "failed",
        errorMessage: REPLAY_MISMATCH_MESSAGE,
      });
      await cancelSchedules(t);
    });
  },
);

describe("isPermanentGenerationFailure", () => {
  const rejected = (
    options: ConstructorParameters<typeof ChatProviderRequestError>[2],
    outcome: "not_billed" | "billed" = "not_billed",
  ) => new ChatProviderRequestError("Rejected", outcome, options);

  it.each([
    ["a rejected request", rejected({ httpStatus: 400 }), true],
    ["a billed refusal", rejected({ refusal: "cyber" }, "billed"), true],
    [
      "an empty balance",
      rejected({ httpStatus: 400, creditExhausted: true }),
      false,
    ],
    ["a rate limit", rejected({ httpStatus: 429 }), false],
    ["too little time left", rejected({}), false],
    ["an unrelated failure", new Error("Database is busy"), false],
  ])("judges %s", (_name, error, permanent) => {
    expect(isPermanentGenerationFailure(error, undefined)).toBe(permanent);
  });

  it("recognizes a mismatch by the message a deployment reports, on a replay only", () => {
    const mismatch = new Error(
      "Uncaught Error: AI chat reservation identity mismatch\n    at handler (../convex/_ai/chatBilling.ts:756:14)",
    );
    expect(isPermanentGenerationFailure(mismatch, "chat:v1:key")).toBe(true);
    expect(isPermanentGenerationFailure(mismatch, undefined)).toBe(false);
  });
});

describe("with the assistant turned off", () => {
  it.each(["follow_up", "answer"] as const)(
    "stops a %s before any paid request",
    async (kind) => {
      const { t, run, read } = await setup(kind);
      await t.run(async (ctx) => {
        const repository = (await ctx.db.query("repositories").first())!;
        await ctx.db.patch(repository._id, {
          settings: { ...repository.settings, issueAssistantEnabled: false },
        });
      });
      const fetch = claudeFailsAfterOneTurn(400);
      await run();
      expect(
        fetch.mock.calls.filter(([url]) => String(url).includes("anthropic")),
      ).toEqual([]);
      expect(await read()).toMatchObject({
        status: "failed",
        errorMessage: "Repository assistant is disabled",
      });
      expect(
        await t.run((ctx) => ctx.db.query("chatUsageReservations").collect()),
      ).toEqual([]);
    },
  );

  it.each(["follow_up", "answer"] as const)(
    "refuses changes to a waiting %s and keeps the proposal",
    async (kind) => {
      const { t, read, actionId } = await setup(kind);
      const ownerId = await t.run(async (ctx) => {
        const repository = (await ctx.db.query("repositories").first())!;
        await ctx.db.patch(repository._id, {
          settings: { ...repository.settings, issueAssistantEnabled: false },
        });
        await ctx.db.patch(actionId, { status: "pending_approval" });
        return repository.userId;
      });
      const before = await read();
      const owner = await asUser(t, ownerId);
      await expect(
        owner.action(api.ticketActions.action.requestChanges, {
          actionId,
          feedback: "Shorter",
        }),
      ).rejects.toMatchObject({
        data: { code: "ASSISTANT_DISABLED" },
      });
      expect(await read()).toEqual(before);
    },
  );

  it("starts no follow-up for a mention", async () => {
    const { t, read } = await setup("answer");
    const { ticketId, requestedByUserId } = await read();
    const mention = () =>
      t.mutation(internal.ticketActions.internalMutation.createFollowUp, {
        ticketId,
        commentId: 9,
        requestedByUserId,
        commentBody: "@gitdogai why?",
        commentAuthor: "someone",
      });
    await t.run(async (ctx) => {
      const repository = (await ctx.db.query("repositories").first())!;
      await ctx.db.patch(repository._id, {
        settings: { ...repository.settings, issueAssistantEnabled: false },
      });
    });
    expect(await mention()).toBeNull();
    expect(
      await t.run((ctx) => ctx.db.query("ticketActions").collect()),
    ).toHaveLength(1);
  });
});

it.each(["follow_up", "answer"] as const)(
  "holds a %s while GitHub's state is checked",
  async (kind) => {
    const { t, run, read } = await setup(kind);
    const { ticketId } = await read();
    await t.run((ctx) =>
      ctx.db.patch(ticketId, { githubStateAttestationPending: true }),
    );
    const fetch = claudeFailsAfterOneTurn(400);
    await run();
    expect(fetch).not.toHaveBeenCalled();
    expect((await read()).status).toBe("pending");
  },
);

it.each(["follow_up", "answer"] as const)(
  "ends a %s of a deleted ticket before any paid request",
  async (kind) => {
    const { t, run, read } = await setup(kind);
    const { ticketId } = await read();
    await t.run((ctx) => ctx.db.patch(ticketId, { deletedAt: 1 }));
    const fetch = claudeFailsAfterOneTurn(400);
    await run();
    expect(fetch).not.toHaveBeenCalled();
    expect((await read()).status).toBe("failed");
  },
);

it.each(["follow_up", "answer"] as const)(
  "replaces a %s whose ticket changed while it was generated",
  async (kind) => {
    vi.useFakeTimers();
    try {
      const { t, run, read, actionId } = await setup(kind);
      const { ticketId } = await read();
      await t.run((ctx) =>
        ctx.db.patch(actionId, {
          pendingGenerationTarget: {
            kind: kind === "answer" ? "regenerate" : "follow_up",
            expectedAiInputVersion: 1,
            expectedIndexVersion: 1,
          },
        }),
      );
      vi.spyOn(agenticWorkflow, "analyzeIssueWithTools").mockImplementation(
        async () => {
          await t.run((ctx) =>
            ctx.db.patch(ticketId, {
              githubTitle: "Edited",
              aiInputVersion: 2,
            }),
          );
          return { success: false, errors: ["unused"] } as never;
        },
      );
      await run();
      expect((await read()).status).toBe("failed");
      const actions = await t.run((ctx) =>
        ctx.db.query("ticketActions").collect(),
      );
      expect(
        actions.filter((action) => action.status === "pending"),
      ).toMatchObject([
        { pendingGenerationTarget: { expectedAiInputVersion: 2 } },
      ]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  },
);
