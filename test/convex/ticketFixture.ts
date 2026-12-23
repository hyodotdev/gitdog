import { convexTest } from "convex-test";

import { internal } from "../../convex/_generated/api";
import type { Doc } from "../../convex/_generated/dataModel";
import schema from "../../convex/schema";

const modules = {
  "../../convex/_generated/api.ts": () => import("../../convex/_generated/api"),
  "../../convex/_ai/chatBilling.ts": () =>
    import("../../convex/_ai/chatBilling"),
  "../../convex/github/action.ts": () => import("../../convex/github/action"),
  "../../convex/github/deferredEvents.ts": () =>
    import("../../convex/github/deferredEvents"),
  "../../convex/github/internalQuery.ts": () =>
    import("../../convex/github/internalQuery"),
  "../../convex/repositories/internalQuery.ts": () =>
    import("../../convex/repositories/internalQuery"),
  "../../convex/repositories/mutation.ts": () =>
    import("../../convex/repositories/mutation"),
  "../../convex/ticketActions/action.ts": () =>
    import("../../convex/ticketActions/action"),
  "../../convex/ticketActions/internalAction.ts": () =>
    import("../../convex/ticketActions/internalAction"),
  "../../convex/ticketActions/internalMutation.ts": () =>
    import("../../convex/ticketActions/internalMutation"),
  "../../convex/ticketActions/internalQuery.ts": () =>
    import("../../convex/ticketActions/internalQuery"),
  "../../convex/ticketActions/ownFormat.ts": () =>
    import("../../convex/ticketActions/ownFormat"),
  "../../convex/tickets/internalAction.ts": () =>
    import("../../convex/tickets/internalAction"),
  "../../convex/tickets/internalMutation.ts": () =>
    import("../../convex/tickets/internalMutation"),
  "../../convex/tickets/internalQuery.ts": () =>
    import("../../convex/tickets/internalQuery"),
  "../../convex/tickets/mutation.ts": () =>
    import("../../convex/tickets/mutation"),
  "../../convex/tickets/retention.ts": () =>
    import("../../convex/tickets/retention"),
};

/** A connected repository, with the given fields of its rows changed. */
export async function createRepositoryFixture(
  overrides: {
    installation?: Partial<Doc<"githubInstallations">>;
    repository?: Partial<Doc<"repositories">>;
  } = {},
) {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    const installationId = await ctx.db.insert("githubInstallations", {
      userId,
      installationId: 123,
      ownerGithubAccountId: "verified-owner",
      ownershipVerifiedAt: now,
      accountLogin: "owner",
      accountType: "Organization",
      targetType: "Organization",
      createdAt: now,
      updatedAt: now,
      ...overrides.installation,
    });
    const repositoryId = await ctx.db.insert("repositories", {
      indexSyncPending: false,
      indexVersion: 7,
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
        requireApproval: true,
        autoFormatDiscussion: true,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApprovalForDiscussions: true,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
      ...overrides.repository,
    });
    return { userId, installationId, repositoryId };
  });
  const pendingJobs = async () =>
    await t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter(
        (job) => job.state.kind === "pending",
      ),
    );
  return { t, ...ids, pendingJobs };
}

export const ORIGINAL = { title: "Original title", body: "Original body" };

/** The repository with one open ticket and an answer waiting for approval. */
export async function createTicketFixture(
  ticketType: "issue" | "discussion" = "issue",
) {
  const repository = await createRepositoryFixture();
  const ids = await repository.t.run(async (ctx) => {
    const now = Date.now();
    const ticketId = await ctx.db.insert("tickets", {
      aiInputVersion: 1,
      repositoryId: repository.repositoryId,
      userId: repository.userId,
      githubRepo: "owner/repo",
      ticketType,
      githubNumber: 42,
      githubTitle: ORIGINAL.title,
      githubBody: ORIGINAL.body,
      status: "open",
      createdAt: now,
    });
    const answerId = await ctx.db.insert("ticketActions", {
      ticketId,
      actionType: "answer",
      chatHistory: [],
      proposedChanges: {
        originalTitle: ORIGINAL.title,
        originalBody: ORIGINAL.body,
        suggestedResponse: "Grounded response",
        groundedIndexVersion: 7,
      },
      proposalVersion: 0,
      status: "pending_approval",
      createdAt: now,
    });
    return { ticketId, answerId };
  });
  return { ...repository, ...ids };
}

/** Close and reopen the ticket's issue; returns the first runs it started. */
export async function closeAndReopen(
  fixture: Awaited<ReturnType<typeof createTicketFixture>>,
) {
  const event = {
    installationId: 123,
    githubRepositoryId: 456,
    repositoryFullName: "owner/repo",
    githubNumber: 42,
    ticketType: "issue" as const,
  };
  await fixture.t.mutation(
    internal.tickets.internalMutation.closeByGithubNumber,
    { ...event, githubStateUpdatedAt: 1_000 },
  );
  await fixture.t.mutation(
    internal.tickets.internalMutation.reopenByGithubNumber,
    { ...event, githubStateUpdatedAt: 2_000 },
  );
  return (await fixture.pendingJobs()).filter((job) =>
    job.name.endsWith("processNewTicket"),
  );
}
