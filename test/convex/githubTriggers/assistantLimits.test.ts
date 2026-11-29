import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { ASSISTANT_TRIGGER_PAUSED_MESSAGE } from "../../../convex/githubTriggers/limits";
import { EDIT_REPROCESS_DELAY_MS } from "../../../convex/tickets/internalMutation";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/tickets/internalMutation.ts": () =>
    import("../../../convex/tickets/internalMutation"),
  "../../../convex/ticketActions/internalMutation.ts": () =>
    import("../../../convex/ticketActions/internalMutation"),
  "../../../convex/ticketActions/internalQuery.ts": () =>
    import("../../../convex/ticketActions/internalQuery"),
};

type Backend = ReturnType<typeof convexTest>;

async function insertRepository(t: Backend): Promise<Id<"repositories">> {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    const now = Date.now();
    await ctx.db.insert("githubInstallations", {
      userId,
      installationId: 123,
      ownerGithubAccountId: "verified-owner",
      ownershipVerifiedAt: now,
      accountLogin: "owner",
      accountType: "Organization",
      targetType: "Organization",
      createdAt: now,
      updatedAt: now,
    });
    return await ctx.db.insert("repositories", {
      indexSyncPending: false,
      indexVersion: 1,
      indexStatus: "completed",
      indexProgressAt: now,
      ragStatus: "completed",
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      userId,
      installationId: 123,
      githubRepositoryId: 456,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      isActive: true,
      settings: {
        issueAssistantEnabled: true,
        discussionAssistantEnabled: true,
        autoFormatIssue: true,
        autoAnswerQuestions: true,
        tagMaintainersForCodeChanges: true,
        requireApproval: false,
        autoFormatDiscussion: true,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApprovalForDiscussions: false,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
  });
}

function openIssue(number: number, githubUserId: number) {
  return {
    installationId: 123,
    githubRepositoryId: 456,
    repositoryFullName: "owner/repo",
    issueNumber: number,
    issueTitle: `Issue ${number}`,
    issueBody: "Body",
    issueUrl: `https://github.com/owner/repo/issues/${number}`,
    action: "opened",
    githubState: "open" as const,
    githubStateUpdatedAt: 1_000 + number,
    githubUserId,
  };
}

async function pendingRuns(t: Backend) {
  return (
    await t.run(async (ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    )
  ).filter(
    (job) =>
      job.state.kind === "pending" &&
      job.name === "tickets/internalAction:processNewTicket",
  );
}

async function cancelScheduledFunctions(t: Backend) {
  await t.run(async (ctx) => {
    for (const job of await ctx.db.system
      .query("_scheduled_functions")
      .collect()) {
      if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
    }
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("assistant work limits for GitHub users", () => {
  it("pauses a user after 10 issues in an hour without affecting others", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t);

    for (let number = 1; number <= 11; number += 1) {
      await t.mutation(
        internal.tickets.internalMutation.createFromGithubIssue,
        openIssue(number, 77),
      );
    }
    await t.mutation(
      internal.tickets.internalMutation.createFromGithubIssue,
      openIssue(12, 88),
    );

    const state = await t.run(async (ctx) => {
      const tickets = await ctx.db.query("tickets").collect();
      const paused = tickets.find((ticket) => ticket.githubNumber === 11)!;
      return {
        paused,
        actions: await ctx.db
          .query("ticketActions")
          .withIndex("by_ticket", (q) => q.eq("ticketId", paused._id))
          .collect(),
      };
    });
    expect(state.paused.githubInitialProcessingPending).toBeUndefined();
    expect(state.actions).toEqual([
      expect.objectContaining({
        status: "failed",
        errorMessage: ASSISTANT_TRIGGER_PAUSED_MESSAGE,
      }),
    ]);
    const runs = await pendingRuns(t);
    expect(runs).toHaveLength(11);
    expect(runs.some((job) => job.args[0].issueTitle === "Issue 11")).toBe(
      false,
    );
    await cancelScheduledFunctions(t);
  });

  it("answers a burst of edits once, for the latest content", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t);
    await t.mutation(
      internal.tickets.internalMutation.createFromGithubIssue,
      openIssue(1, 77),
    );
    await cancelScheduledFunctions(t);

    for (const [index, title] of ["Edit A", "Edit B"].entries()) {
      await t.mutation(
        internal.tickets.internalMutation.createFromGithubIssue,
        {
          ...openIssue(1, 77),
          action: "edited",
          issueTitle: title,
          githubStateUpdatedAt: 5_000 + index,
        },
      );
    }

    const runs = await pendingRuns(t);
    expect(runs).toHaveLength(1);
    expect(runs[0].args[0]).toMatchObject({ issueTitle: "Edit B" });
    expect(runs[0].scheduledTime).toBeGreaterThanOrEqual(
      Date.now() + EDIT_REPROCESS_DELAY_MS - 1_000,
    );
    // The new issue and the first edit count; the second edit only replaces
    // the run the first one scheduled.
    const triggers = await t.run(async (ctx) =>
      ctx.db.query("assistantTriggers").collect(),
    );
    expect(triggers).toHaveLength(2);
    await cancelScheduledFunctions(t);
  });

  it("does not answer an edit once the author used up the hourly limit", async () => {
    const t = convexTest(schema, modules);
    await insertRepository(t);
    for (let number = 1; number <= 10; number += 1) {
      await t.mutation(
        internal.tickets.internalMutation.createFromGithubIssue,
        openIssue(number, 77),
      );
    }
    await cancelScheduledFunctions(t);

    await t.mutation(internal.tickets.internalMutation.createFromGithubIssue, {
      ...openIssue(1, 77),
      action: "edited",
      issueTitle: "Retitled",
      githubStateUpdatedAt: 5_000,
    });

    // Editing would otherwise start an uncounted answer after every pause.
    expect(await pendingRuns(t)).toHaveLength(0);
    await cancelScheduledFunctions(t);
  });

  it("does not limit the repository owner or trusted authors", async () => {
    const t = convexTest(schema, modules);
    const repositoryId = await insertRepository(t);
    await t.run(async (ctx) => {
      const repository = await ctx.db.get(repositoryId);
      await ctx.db.patch(repository!.userId, { githubAccountId: "77" });
    });

    for (let number = 1; number <= 11; number += 1) {
      await t.mutation(
        internal.tickets.internalMutation.createFromGithubIssue,
        openIssue(number, 77),
      );
      await t.mutation(
        internal.tickets.internalMutation.createFromGithubIssue,
        { ...openIssue(100 + number, 88), authorAssociation: "MEMBER" },
      );
    }

    expect(await pendingRuns(t)).toHaveLength(22);
    const triggers = await t.run(async (ctx) =>
      ctx.db.query("assistantTriggers").collect(),
    );
    expect(triggers).toHaveLength(0);
    await cancelScheduledFunctions(t);
  });

  it("keeps the existing answer when a paused user's request is refused", async () => {
    const t = convexTest(schema, modules);
    const repositoryId = await insertRepository(t);
    const { ticketId, answerId } = await t.run(async (ctx) => {
      const repository = await ctx.db.get(repositoryId);
      const now = Date.now();
      await ctx.db.insert("assistantTriggers", {
        repositoryId,
        githubUserId: 77,
        source: "issue",
        outcome: "paused",
        createdAt: now,
      });
      const ticketId = await ctx.db.insert("tickets", {
        aiInputVersion: 1,
        repositoryId,
        userId: repository!.userId,
        githubRepo: "owner/repo",
        ticketType: "issue",
        githubNumber: 1,
        githubTitle: "Issue 1",
        githubBody: "Body",
        status: "open",
        createdAt: now,
      });
      const answerId = await ctx.db.insert("ticketActions", {
        ticketId,
        actionType: "answer",
        chatHistory: [],
        proposalVersion: 1,
        status: "pending_approval",
        createdAt: now,
      });
      return { ticketId, answerId };
    });

    await t.mutation(internal.tickets.internalMutation.createFromGithubIssue, {
      ...openIssue(1, 77),
      issueTitle: "New title",
    });

    const state = await t.run(async (ctx) => ({
      answer: await ctx.db.get(answerId),
      latest: await ctx.db
        .query("ticketActions")
        .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
        .order("desc")
        .first(),
    }));
    expect(state.answer?.status).toBe("pending_approval");
    expect(state.latest?.errorMessage).toBe(ASSISTANT_TRIGGER_PAUSED_MESSAGE);
    expect(await pendingRuns(t)).toHaveLength(0);
  });

  it("records a paused follow-up without scheduling it", async () => {
    const t = convexTest(schema, modules);
    const repositoryId = await insertRepository(t);
    const ticketId = await t.run(async (ctx) => {
      const repository = await ctx.db.get(repositoryId);
      return await ctx.db.insert("tickets", {
        aiInputVersion: 1,
        repositoryId,
        userId: repository!.userId,
        githubRepo: "owner/repo",
        ticketType: "issue",
        githubNumber: 42,
        githubTitle: "Issue",
        status: "open",
        createdAt: Date.now(),
      });
    });

    const results = [];
    for (let commentId = 1; commentId <= 11; commentId += 1) {
      results.push(
        await t.mutation(
          internal.ticketActions.internalMutation.createFollowUp,
          {
            ticketId,
            commentId,
            githubUserId: 77,
            commentBody: "@gitdogbot help",
            commentAuthor: "stranger",
          },
        ),
      );
    }

    expect(results.slice(0, 10).every((id) => id !== null)).toBe(true);
    expect(results[10]).toBeNull();
    const paused = await t.run(async (ctx) =>
      ctx.db
        .query("ticketActions")
        .withIndex("by_ticket_and_source_comment", (q) =>
          q.eq("ticketId", ticketId).eq("sourceCommentId", 11),
        )
        .unique(),
    );
    expect(paused).toMatchObject({
      status: "failed",
      errorMessage: ASSISTANT_TRIGGER_PAUSED_MESSAGE,
    });
    // A redelivery of the paused comment is still a duplicate.
    await expect(
      t.mutation(internal.ticketActions.internalMutation.createFollowUp, {
        ticketId,
        commentId: 11,
        githubUserId: 77,
        commentBody: "@gitdogbot help",
        commentAuthor: "stranger",
      }),
    ).resolves.toBeNull();
    await cancelScheduledFunctions(t);
  });

  it("does not schedule a second answer for content already answered", async () => {
    const t = convexTest(schema, modules);
    const repositoryId = await insertRepository(t);
    const { ticketId, formatActionId } = await t.run(async (ctx) => {
      const repository = await ctx.db.get(repositoryId);
      const now = Date.now();
      const ticketId = await ctx.db.insert("tickets", {
        aiInputVersion: 3,
        repositoryId,
        userId: repository!.userId,
        githubRepo: "owner/repo",
        ticketType: "issue",
        githubNumber: 42,
        githubTitle: "Issue",
        githubBody: "Body",
        status: "open",
        createdAt: now,
      });
      await ctx.db.insert("ticketActions", {
        ticketId,
        actionType: "answer",
        chatHistory: [],
        proposedChanges: {
          originalTitle: "Issue",
          originalBody: "Body",
          suggestedResponse: "Earlier answer",
        },
        proposalVersion: 1,
        status: "completed",
        createdAt: now,
      });
      const formatActionId = await ctx.db.insert("ticketActions", {
        ticketId,
        actionType: "format",
        chatHistory: [],
        proposalVersion: 0,
        status: "pending",
        createdAt: now,
      });
      return { ticketId, formatActionId };
    });

    await t.mutation(
      internal.ticketActions.internalMutation
        .completeInitialFormatAndScheduleAnswer,
      { actionId: formatActionId, outcome: { kind: "completed" } },
    );

    const answers = await t.run(async (ctx) =>
      (
        await ctx.db
          .query("ticketActions")
          .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
          .collect()
      ).filter((action) => action.actionType === "answer"),
    );
    expect(answers).toHaveLength(1);
    expect(await pendingRuns(t)).toHaveLength(0);
    await expect(
      t.query(internal.ticketActions.internalQuery.hasAnswerForTicketContent, {
        ticketId,
      }),
    ).resolves.toBe(true);
  });
});
