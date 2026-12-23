import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Doc, Id } from "../../../convex/_generated/dataModel";
import { FREE_MONTHLY_ALLOWANCE_ENDS_AT } from "../../../convex/_ai/config";
import * as agenticWorkflow from "../../../convex/_ai/issueAnalysis/agenticWorkflow";
import * as formattingWorkflow from "../../../convex/_ai/issueFormatting/workflow";
import { ChatProviderRequestError } from "../../../convex/_ai/providerErrors";
import schema from "../../../convex/schema";
import * as limitNotice from "../../../convex/ticketActions/limitNotice";
import { terminalizeConfirmedNotBilledInitialFailure } from "../../../convex/tickets/internalAction";
import {
  CURRENT_PRIVACY_POLICY_VERSION,
  CURRENT_TERMS_VERSION,
} from "../../../convex/users/legal";

const modules = import.meta.glob("../../../convex/**/*.ts");

type Backend = ReturnType<typeof convexTest>;
type TicketType = "issue" | "discussion";

async function insertRepository(
  t: Backend,
  settings: Partial<Doc<"repositories">["settings"]> = {},
): Promise<Id<"repositories">> {
  return await t.run(async (ctx) => {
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
      installationId: 123,
      ownerGithubAccountId: "verified-owner",
      ownershipVerifiedAt: now,
      accountLogin: "owner",
      accountType: "User",
      targetType: "User",
      createdAt: now,
      updatedAt: now,
    });
    return await ctx.db.insert("repositories", {
      userId,
      installationId: 123,
      githubRepositoryId: 456,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      isActive: true,
      indexSyncPending: false,
      indexVersion: 1,
      indexStatus: "completed",
      indexProgressAt: now,
      ragStatus: "completed",
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      settings: {
        issueAssistantEnabled: true,
        discussionAssistantEnabled: true,
        autoFormatIssue: false,
        autoAnswerQuestions: true,
        tagMaintainersForCodeChanges: true,
        requireApproval: true,
        autoFormatDiscussion: false,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApprovalForDiscussions: true,
        ...settings,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
  });
}

/** Opens a ticket as the webhook does and runs the job it schedules. */
async function openTicket(
  t: Backend,
  ticketType: TicketType,
  beforeProcessing?: () => Promise<unknown>,
) {
  const repository = {
    installationId: 123,
    githubRepositoryId: 456,
    repositoryFullName: "owner/repo",
    action: "opened",
    githubState: "open" as const,
    githubStateUpdatedAt: 1_000,
  };
  const ticketId =
    ticketType === "issue"
      ? await t.mutation(
          internal.tickets.internalMutation.createFromGithubIssue,
          {
            ...repository,
            issueNumber: 42,
            issueTitle: "How do I configure the app?",
            issueBody: "Original body",
            issueUrl: "https://github.com/owner/repo/issues/42",
          },
        )
      : await t.mutation(
          internal.tickets.internalMutation.createFromGithubDiscussion,
          {
            ...repository,
            discussionNumber: 42,
            discussionTitle: "How do I configure the app?",
            discussionBody: "Original body",
            discussionUrl: "https://github.com/owner/repo/discussions/42",
          },
        );
  if (!ticketId) throw new Error("Expected a ticket");
  const job = await t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).find(
      ({ name }) => name === "tickets/internalAction:processNewTicket",
    ),
  );
  if (!job) throw new Error("Expected scheduled processing");
  await beforeProcessing?.();
  await t.action(
    internal.tickets.internalAction.processNewTicket,
    job.args[0] as never,
  );
  return await t.run(async (ctx) => ({
    ticket: await ctx.db.get(ticketId),
    actions: await ctx.db
      .query("ticketActions")
      .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
      .collect(),
  }));
}

const answer = {
  isActionable: false,
  issueType: "question" as const,
  reasoning: "Asks for documentation",
  suggestedResponse: "Edit config.json in the root directory of the project.",
  confidence: 0.9,
};

function mockAnswer(
  result: Awaited<ReturnType<typeof agenticWorkflow.analyzeIssueWithTools>>,
) {
  return vi
    .spyOn(agenticWorkflow, "analyzeIssueWithTools")
    .mockResolvedValue(result);
}

function mockFormatting(
  result: Awaited<ReturnType<typeof formattingWorkflow.analyzeIssueFormatting>>,
) {
  return vi
    .spyOn(formattingWorkflow, "analyzeIssueFormatting")
    .mockResolvedValue(result);
}

beforeEach(() => {
  vi.useFakeTimers();
  // No test here may reach GitHub or a provider.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("Unexpected network request");
    }),
  );
  for (const method of ["log", "warn", "error"] as const)
    vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("new ticket processing", () => {
  it.each(["issue", "discussion"] as const)(
    "does nothing for an %s when formatting and answers are both off",
    async (ticketType) => {
      const t = convexTest(schema, modules);
      await insertRepository(t, {
        autoAnswerQuestions: false,
        autoAnswerDiscussionQuestions: false,
      });
      const analyze = mockAnswer({ success: true, output: answer, errors: [] });
      const format = mockFormatting({ success: true, errors: [] });

      const { ticket, actions } = await openTicket(t, ticketType);

      expect(actions).toEqual([]);
      expect(ticket?.githubInitialProcessingPending).toBeUndefined();
      expect(analyze).not.toHaveBeenCalled();
      expect(format).not.toHaveBeenCalled();
    },
  );

  it.each(["issue", "discussion"] as const)(
    "only answers an %s when formatting is off, and holds the answer for approval",
    async (ticketType) => {
      const t = convexTest(schema, modules);
      await insertRepository(t);
      const format = mockFormatting({ success: true, errors: [] });
      const chatHistory = [
        { role: "assistant" as const, content: "Reading config", timestamp: 1 },
        {
          role: "assistant" as const,
          content: answer.suggestedResponse,
          timestamp: 2,
        },
      ];
      mockAnswer({ success: true, output: answer, chatHistory, errors: [] });

      const { actions } = await openTicket(t, ticketType);

      expect(format).not.toHaveBeenCalled();
      expect(actions).toEqual([
        expect.objectContaining({
          actionType: "answer",
          status: "pending_approval",
          chatHistory,
          proposedChanges: expect.objectContaining({
            suggestedResponse: answer.suggestedResponse,
            issueType: "question",
            isActionable: false,
          }),
        }),
      ]);
    },
  );

  it.each(["issue", "discussion"] as const)(
    "formats an %s first and holds the suggestion for approval",
    async (ticketType) => {
      const t = convexTest(schema, modules);
      await insertRepository(t, {
        autoFormatIssue: true,
        autoFormatDiscussion: true,
        autoAnswerQuestions: false,
        autoAnswerDiscussionQuestions: false,
      });
      const analyze = mockAnswer({ success: true, output: answer, errors: [] });
      mockFormatting({
        success: true,
        output: {
          needsImprovement: true,
          suggestedTitle: "Question: how to configure the app",
          suggestedBody: "## Question\nOriginal body",
          changesSummary: "Added a heading",
          reasoning: "The body has no structure",
        },
        errors: [],
      });

      const { actions } = await openTicket(t, ticketType);

      expect(analyze).not.toHaveBeenCalled();
      expect(actions).toEqual([
        expect.objectContaining({
          actionType: "format",
          status: "pending_approval",
          proposedChanges: expect.objectContaining({
            originalTitle: "How do I configure the app?",
            suggestedTitle: "Question: how to configure the app",
          }),
        }),
      ]);
    },
  );

  it("leaves a format the owner asked to change to its own run", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t, {
      autoFormatIssue: true,
      autoAnswerQuestions: false,
    });
    const format = mockFormatting({ success: true, errors: [] });

    const { ticket } = await openTicket(t, "issue", async () => {
      const ticketId = await t.run(async (ctx) => {
        const { _id } = (await ctx.db.query("tickets").first())!;
        await ctx.db.insert("ticketActions", {
          ticketId: _id,
          actionType: "format",
          userFeedback: "Shorter",
          chatHistory: [],
          proposalVersion: 0,
          status: "pending",
          createdAt: 1,
        });
        return _id;
      });
      await t.mutation(
        internal.tickets.internalMutation.createFromGithubIssue,
        {
          installationId: 123,
          githubRepositoryId: 456,
          repositoryFullName: "owner/repo",
          issueNumber: 42,
          issueTitle: "How do I configure the app?",
          issueBody: "Edited body",
          issueUrl: "https://github.com/owner/repo/issues/42",
          action: "edited",
          githubState: "open",
          githubStateUpdatedAt: 2_000,
        },
      );
      const edited = await t.run(async (ctx) =>
        (await ctx.db.system.query("_scheduled_functions").collect())
          .filter(({ name }) => name.endsWith("processNewTicket"))
          .find(
            ({ args }) =>
              (args[0] as { expectedAiInputVersion: number })
                .expectedAiInputVersion === 2,
          ),
      );
      expect((await t.run((ctx) => ctx.db.get(ticketId)))?.aiInputVersion).toBe(
        2,
      );
      await t.action(
        internal.tickets.internalAction.processNewTicket,
        edited!.args[0] as never,
      );
    });

    expect(format).not.toHaveBeenCalled();
    expect(ticket?.githubInitialProcessingPending).toBeUndefined();
  });

  it("keeps a waiting format when the first run starts over", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t, {
      autoFormatIssue: true,
      autoAnswerQuestions: false,
    });
    const format = mockFormatting({ success: true, errors: [] });

    const { ticket, actions } = await openTicket(t, "issue", () =>
      t.run(async (ctx) => {
        const { _id } = (await ctx.db.query("tickets").first())!;
        await ctx.db.insert("ticketActions", {
          ticketId: _id,
          actionType: "format",
          chatHistory: [],
          proposalVersion: 0,
          status: "pending_approval",
          createdAt: 1,
        });
      }),
    );

    expect(ticket?.aiInputVersion).toBe(1);
    expect(format).not.toHaveBeenCalled();
    expect(actions).toHaveLength(1);
  });

  it("completes a format action that needs no change", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t, {
      autoFormatIssue: true,
      autoAnswerQuestions: false,
    });
    mockFormatting({ success: true, errors: [] });

    const { actions } = await openTicket(t, "issue");

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      actionType: "format",
      status: "completed",
    });
    expect(actions[0].proposedChanges).toBeUndefined();
  });

  it("completes an answer action when there is nothing to say", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t);
    mockAnswer({
      success: true,
      output: { ...answer, suggestedResponse: undefined },
      errors: [],
    });

    const { actions } = await openTicket(t, "issue");

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      actionType: "answer",
      status: "completed",
    });
    expect(actions[0].proposedChanges).toBeUndefined();
  });

  it("keeps an actionable verdict with the answer", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t);
    mockAnswer({
      success: true,
      output: { ...answer, isActionable: true, issueType: "actionable" },
      errors: [],
    });

    const { actions } = await openTicket(t, "issue");

    expect(actions[0]).toMatchObject({
      status: "pending_approval",
      proposedChanges: { isActionable: true, issueType: "actionable" },
    });
  });

  it("stops when the repository is gone", async () => {
    const t = convexTest(schema, modules);
    const repositoryId = await insertRepository(t);
    const analyze = mockAnswer({ success: true, output: answer, errors: [] });

    const { ticket } = await openTicket(t, "issue", () =>
      t.run(async (ctx) => ctx.db.delete(repositoryId)),
    );

    expect(analyze).not.toHaveBeenCalled();
    expect(ticket?.githubInitialProcessingPending).toBeUndefined();
  });

  it("records why an analysis failed", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t);
    mockAnswer({ success: false, errors: ["Connection timeout"] });

    const { actions } = await openTicket(t, "issue");

    expect(actions).toEqual([
      expect.objectContaining({
        status: "failed",
        errorMessage: "Connection timeout",
      }),
    ]);
  });

  it("shows the token limit on the ticket without calling AI", async () => {
    // Free periods no longer include tokens, and this trial is already spent.
    vi.setSystemTime(FREE_MONTHLY_ALLOWANCE_ENDS_AT + 24 * 60 * 60_000);
    const t = convexTest(schema, modules);
    const repositoryId = await insertRepository(t);
    await t.run(async (ctx) => {
      const repository = (await ctx.db.get(repositoryId))!;
      await ctx.db.insert("trialCreditGrants", {
        userId: repository.userId,
        tokens: 100_000,
        grantedAt: Date.now(),
      });
    });
    const analyze = mockAnswer({ success: true, output: answer, errors: [] });
    const notice = vi
      .spyOn(limitNotice, "postTokenLimitNotice")
      .mockResolvedValue(undefined);

    const { ticket, actions } = await openTicket(t, "issue");

    expect(analyze).not.toHaveBeenCalled();
    expect(actions).toEqual([
      expect.objectContaining({
        actionType: "answer",
        status: "failed",
        errorMessage: expect.stringMatching(/token/i),
      }),
    ]);
    expect(ticket?.githubInitialProcessingPending).toBeUndefined();
    expect(notice).toHaveBeenCalledOnce();
  });
});

describe("initial provider failures", () => {
  it.each(["format", "answer"] as const)(
    "should terminalize a confirmed-not-billed initial %s provider failure",
    async (actionType) => {
      const actionId = `${actionType}-action` as Id<"ticketActions">;
      const failPendingGeneration = vi.fn(async () => undefined);
      const error = new ChatProviderRequestError(
        "AI API rejected the request with HTTP 429",
        "not_billed",
        { httpStatus: 429 },
      );

      await expect(
        terminalizeConfirmedNotBilledInitialFailure(
          error,
          actionId,
          failPendingGeneration,
        ),
      ).resolves.toBe(true);
      expect(failPendingGeneration).toHaveBeenCalledOnce();
      expect(failPendingGeneration).toHaveBeenCalledWith(
        actionId,
        error.message,
      );
    },
  );

  it("should leave an ambiguous initial provider failure to durable recovery", async () => {
    const failPendingGeneration = vi.fn(async () => undefined);
    const error = new ChatProviderRequestError(
      "AI API request failed before usage could be verified",
      "ambiguous",
    );

    await expect(
      terminalizeConfirmedNotBilledInitialFailure(
        error,
        "answer-action" as Id<"ticketActions">,
        failPendingGeneration,
      ),
    ).resolves.toBe(false);
    expect(failPendingGeneration).not.toHaveBeenCalled();
  });
});
