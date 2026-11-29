import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Doc } from "../../../convex/_generated/dataModel";
import type { ActionCtx } from "../../../convex/_generated/server";
import schema from "../../../convex/schema";
import * as githubHelpers from "../../../convex/github/helpers";
import * as repositoryIdentity from "../../../convex/github/repositoryIdentity";
import {
  postTokenLimitNotice,
  TOKEN_LIMIT_NOTICE,
} from "../../../convex/ticketActions/limitNotice";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/ticketActions/internalMutation.ts": () =>
    import("../../../convex/ticketActions/internalMutation"),
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function insertTickets(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    const now = Date.now();
    const repositoryId = await ctx.db.insert("repositories", {
      indexSyncPending: false,
      indexVersion: 1,
      indexStatus: "completed",
      indexProgressAt: Date.now(),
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
        autoFormatIssue: false,
        autoAnswerQuestions: true,
        tagMaintainersForCodeChanges: true,
        requireApproval: true,
        autoFormatDiscussion: false,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApprovalForDiscussions: true,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const tickets: Doc<"tickets">[] = [];
    for (const githubNumber of [1, 2]) {
      const ticketId = await ctx.db.insert("tickets", {
        aiInputVersion: 1,
        repositoryId,
        userId,
        githubRepo: "owner/repo",
        ticketType: "issue",
        githubNumber,
        githubTitle: `Issue ${githubNumber}`,
        status: "open",
        createdAt: now,
      });
      tickets.push((await ctx.db.get(ticketId))!);
    }
    return tickets;
  });
}

describe("token limit notice", () => {
  it("posts one neutral notice a day per repository", async () => {
    const t = convexTest(schema, modules);
    const [first, second] = await insertTickets(t);
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      owner: "owner",
      repo: "repo",
      token: "installation-token",
    } as Awaited<
      ReturnType<typeof repositoryIdentity.resolveVerifiedRepositoryAccess>
    >);
    const addIssueComment = vi
      .spyOn(githubHelpers, "addIssueComment")
      .mockResolvedValue(1);
    const ctx = {
      runMutation: (reference: never, args: never) =>
        t.mutation(reference, args),
    } as unknown as ActionCtx;

    await postTokenLimitNotice(ctx, first);
    await postTokenLimitNotice(ctx, second);

    expect(addIssueComment).toHaveBeenCalledOnce();
    expect(addIssueComment).toHaveBeenCalledWith(
      "owner",
      "repo",
      1,
      TOKEN_LIMIT_NOTICE,
      "installation-token",
    );
    expect(TOKEN_LIMIT_NOTICE).not.toMatch(/\d/);

    vi.advanceTimersByTime(24 * 60 * 60_000 + 1);
    await postTokenLimitNotice(ctx, second);
    expect(addIssueComment).toHaveBeenCalledTimes(2);
  });
});
