import { readFileSync } from "node:fs";
import { join } from "node:path";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../../../convex/schema";
import type { Doc } from "../../../convex/_generated/dataModel";
import { internal, api } from "../../../convex/_generated/api";
import * as helpers from "../../../convex/github/helpers";
import * as repositoryIdentity from "../../../convex/github/repositoryIdentity";
import * as pullRequestGitHub from "../../../convex/pullRequests/github";
import { handlePullRequestEvent } from "../../../convex/pullRequests/webhook";
import * as reviewWorkflow from "../../../convex/pullRequests/workflow";
import * as subscriptionQueries from "../../../convex/subscriptions/internalQuery";
import {
  CURRENT_TERMS_VERSION,
  CURRENT_PRIVACY_POLICY_VERSION,
} from "../../../convex/users/legal";
import { CONTINUATION } from "../../../convex/pullRequests/continuation";
import { drainScheduledFunctions } from "../scheduling";
import { reviewBatchTokenEstimate } from "../../../convex/pullRequests/github";
import {
  CLAUDE_API_ENDS_AT,
  PRICING,
  getFreeIncludedTokens,
} from "../../../convex/_ai/config";
import { encryptProviderKey } from "../../../convex/providerApiKeys/crypto";
import { asUser } from "../../helpers/auth";
const modules = import.meta.glob("../../../convex/**/*.ts");
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});
const source = {
  headSha: "b".repeat(40),
  baseSha: "a".repeat(40),
  title: "Change cache",
  body: "Description",
};
const settings = {
  issueAssistantEnabled: true,
  autoFormatIssue: true,
  autoAnswerQuestions: true,
  tagMaintainersForCodeChanges: true,
  discussionAssistantEnabled: true,
  autoFormatDiscussion: true,
  autoAnswerDiscussionQuestions: true,
  tagMaintainersForDiscussionCodeChanges: true,
  requireApproval: true,
  requireApprovalForDiscussions: true,
  pullRequestReviewsEnabled: true,
  // Most tests here exercise the approval path; reviews post at once when
  // this is unset.
  requireApprovalForPullRequests: true,
};
async function fixture() {
  const t = convexTest(schema, modules);
  // Review status comments go through these, apart from the review request.
  const statusComments = {
    add: vi.spyOn(helpers, "addIssueComment").mockResolvedValue(901),
    update: vi.spyOn(helpers, "updateIssueComment").mockResolvedValue(),
    remove: vi.spyOn(helpers, "deleteIssueComment").mockResolvedValue(),
    // The pull request conversation, read before a single review.
    discussion: vi
      .spyOn(pullRequestGitHub, "readDiscussion")
      .mockResolvedValue([]),
    // Maintainers' replies to earlier findings, read before every review.
    findingReplies: vi
      .spyOn(pullRequestGitHub, "readFindingRepliesWithin")
      .mockResolvedValue([]),
  };
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    // The one-time trial is already used, so quota checks see only the
    // allowance each test sets up.
    await ctx.db.insert("trialCreditGrants", {
      userId,
      tokens: 100_000,
      grantedAt: 1,
    });
    await ctx.db.insert("userProfiles", {
      userId,
      githubUsername: "owner",
      minimumAgeAttestedAt: 1,
      professionalUseAttestedAt: 1,
      termsAcceptedVersion: CURRENT_TERMS_VERSION,
      privacyPolicyAcceptedVersion: CURRENT_PRIVACY_POLICY_VERSION,
      createdAt: 1,
      updatedAt: 1,
    });
    await ctx.db.insert("githubInstallations", {
      userId,
      installationId: 42,
      ownerGithubAccountId: "123",
      ownershipVerifiedAt: 1,
      accountLogin: "owner",
      accountType: "User",
      targetType: "User",
      createdAt: 1,
      updatedAt: 1,
    });
    const repositoryId = await ctx.db.insert("repositories", {
      userId,
      installationId: 42,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      isActive: true,
      indexVersion: 1,
      indexStatus: "completed",
      ragStatus: "completed",
      ragTotalChunks: 1,
      ragIndexedChunks: 1,
      ragFailedChunks: 0,
      indexSyncPending: false,
      indexProgressAt: 1,
      settings,
      monthlyActions: 0,
      lastResetAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    return { userId, repositoryId };
  });
  const observe = (snapshot = source, open = true) =>
    t.mutation(internal.pullRequests.internalMutation.observe, {
      repositoryId: ids.repositoryId,
      number: 12,
      author: "author",
      open,
      snapshot,
    });
  // A review a "@gitdogbot review" comment asks for.
  const request = async (snapshot = source, full = false) =>
    (
      await t.mutation(internal.pullRequests.internalMutation.requestReview, {
        repositoryId: ids.repositoryId,
        number: 12,
        author: "author",
        open: true,
        snapshot,
        full,
      })
    ).actionId;
  return { t, ...ids, observe, request, statusComments };
}
const findings = [
  {
    path: "src/main.ts",
    line: 2,
    priority: "P2" as const,
    title: "Keep the requested key",
    body: "When the caller requests another key, the constant lookup returns an unrelated value. Preserve the caller parameter.",
    confidence: 0.95,
    evidence: [
      {
        path: "src/main.ts",
        ref: "head" as const,
        quote: "return cache.get('constant');",
      },
    ],
  },
];
describe("review commands", () => {
  async function reviewed() {
    const f = await fixture();
    const first = (await f.observe())!;
    await f.t.run((ctx) =>
      ctx.db.patch(first, {
        status: "completed",
        executionResult: { published: true },
        proposedChanges: {
          source,
          mergeBaseSha: source.baseSha,
          findings: [],
          uncoveredFiles: 0,
          changedFiles: 1,
          excludedPaths: [],
        },
      }),
    );
    return { ...f, first };
  }
  const next = { ...source, headSha: "e".repeat(40) };
  const requestStatus = (
    f: Awaited<ReturnType<typeof fixture>>,
    snapshot = source,
    full = false,
  ) =>
    f.t.mutation(internal.pullRequests.internalMutation.requestReview, {
      repositoryId: f.repositoryId,
      number: 12,
      author: "author",
      open: true,
      snapshot,
      full,
    });
  it("reviews a push only when a command asks for it", async () => {
    const f = await reviewed();
    expect(await f.observe(next)).toBeNull();
    const result = await requestStatus(f, next);
    expect(result.status).toBe("started");
    expect(await f.t.run((ctx) => ctx.db.get(result.actionId!))).toMatchObject({
      reviewSince: { headSha: source.headSha },
    });
  });
  it("answers a review of the reviewed commit as up to date", async () => {
    const f = await reviewed();
    expect(await requestStatus(f)).toEqual({
      status: "up_to_date",
      actionId: null,
    });
  });
  // The nightly job deletes what a review says 12 months later.
  async function forgotten(changes: Partial<Doc<"ticketActions">> = {}) {
    const f = await reviewed();
    await f.t.run((ctx) => ctx.db.patch(f.first, changes));
    vi.setSystemTime(Date.now() + 400 * 24 * 60 * 60_000);
    await f.t.mutation(internal.tickets.retention.deleteExpiredHistory, {
      step: "actions",
    });
    const review = await f.t.run((ctx) => ctx.db.get(f.first));
    expect(review?.contentDeletedAt).toBe(Date.now());
    return { ...f, review };
  }
  const unconfirmed = {
    status: "failed" as const,
    executionResult: undefined,
    errorMessage:
      "GitHub publication outcome requires inspection; automatic retries are disabled",
    reviewFailureKind: "publication_unconfirmed" as const,
  };
  it("keeps no content of an old review and shows it nowhere", async () => {
    const f = await forgotten({
      proposedChanges: { source, findings, summary: "Private summary" },
      chatHistory: [{ role: "user", content: "Private chat", timestamp: 1 }],
      userFeedback: "Private feedback",
      reviewFailureDetails: "Private details",
    });
    const stored = JSON.stringify(f.review);
    for (const text of [
      "Private",
      source.title,
      source.body,
      findings[0].title,
      findings[0].path,
    ])
      expect(stored).not.toContain(text);
    const owner = await asUser(f.t, f.userId);
    const ticketId = f.review!.ticketId;
    expect(
      (await owner.query(api.tickets.query.getById, { id: ticketId }))?.actions,
    ).toEqual([]);
    expect(
      await owner.query(api.ticketActions.query.listByTicket, { ticketId }),
    ).toEqual([]);
    expect(
      await owner.query(api.ticketActions.query.getById, { id: f.first }),
    ).toBeNull();
  });
  it("starts no review by itself once the first one is old", async () => {
    const f = await forgotten();
    expect(await f.observe({ ...source, title: "Edited" })).toBeNull();
    expect(await f.observe(next)).toBeNull();
    // Converted to a draft or closed, then back.
    expect(await f.observe(next, false)).toBeNull();
    expect(await f.observe(next)).toBeNull();
    expect(
      await f.t.query(internal.pullRequests.internalQuery.reviewedNumbers, {
        repositoryId: f.repositoryId,
        numbers: [12],
      }),
    ).toEqual([12]);
  });
  it("does not retry a commit whose old review was never posted", async () => {
    for (const changes of [
      { status: "rejected" as const, executionResult: undefined },
      unconfirmed,
    ]) {
      const f = await forgotten(changes);
      expect(await f.observe({ ...source, title: "Edited" })).toBeNull();
      // Nothing finished, so the next push tries again as before.
      expect(await f.observe(next)).not.toBeNull();
    }
  });
  it("still skips an oversized pull request after an old size failure", async () => {
    const f = await forgotten({
      status: "failed",
      executionResult: undefined,
      reviewFailureKind: "too_large",
    });
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.observe, {
        repositoryId: f.repositoryId,
        number: 12,
        author: "author",
        open: true,
        oversized: true,
        snapshot: next,
      }),
    ).toBeNull();
  });
  it("answers a command on a commit with an old review as before", async () => {
    const posted = await forgotten();
    expect((await requestStatus(posted)).status).toBe("up_to_date");
    expect((await requestStatus(posted, source, true)).status).toBe("started");
    expect((await requestStatus(await forgotten(unconfirmed))).status).toBe(
      "up_to_date",
    );
    // Without an approval, asking again may restore one.
    const unchanged = await forgotten({
      executionResult: { published: false, reason: "no_new_changes" },
    });
    expect((await requestStatus(unchanged)).status).toBe("started");
  });
  it("still learns from answers to the findings of an old review", async () => {
    const lessonJobs = async (proposed: unknown[]) => {
      const f = await forgotten({
        proposedChanges: { source, findings: proposed },
      });
      await f.t.mutation(internal.pullRequests.internalMutation.observe, {
        repositoryId: f.repositoryId,
        number: 12,
        author: "author",
        open: false,
        closed: true,
        snapshot: source,
      });
      return await f.t.run(async (ctx) =>
        (await ctx.db.system.query("_scheduled_functions").collect()).filter(
          (job) => job.name.endsWith("recordLessons"),
        ),
      );
    };
    expect(await lessonJobs(findings)).toHaveLength(1);
    expect(await lessonJobs([])).toHaveLength(0);
  });
  it("still reviews only what changed since an old review", async () => {
    const f = await forgotten();
    const result = await requestStatus(f, next);
    expect(await f.t.run((ctx) => ctx.db.get(result.actionId!))).toMatchObject({
      reviewSince: { headSha: source.headSha, mergeBaseSha: source.baseSha },
    });
  });
  it("reviews the whole PR again on a full review", async () => {
    const f = await reviewed();
    const result = await requestStatus(f, source, true);
    expect(result.status).toBe("started");
    const action = await f.t.run((ctx) => ctx.db.get(result.actionId!));
    expect(action?.reviewSince).toBeUndefined();
  });
  it("does not start a second review while one runs", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    });
    expect((await requestStatus(f, source, true)).status).toBe("running");
    expect((await requestStatus(f, next)).status).toBe("running");
  });
  const claim = (f: Awaited<ReturnType<typeof fixture>>, actionId: string) =>
    f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId: actionId as never,
    });
  it("lets a full review of a reviewed commit actually run", async () => {
    const f = await reviewed();
    const result = await requestStatus(f, source, true);
    expect(result.status).toBe("started");
    expect(await claim(f, result.actionId!)).toBeTypeOf("string");
    // A second request while it is queued or running starts nothing.
    expect((await requestStatus(f, source, true)).status).toBe("running");
  });
  it("retries a review that failed on the same commit", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    await claim(f, first);
    await f.t.run((ctx) =>
      ctx.db.patch(first, {
        status: "failed",
        errorMessage: "Token limit reached before review could complete.",
      }),
    );
    const retry = await requestStatus(f);
    expect(retry.status).toBe("started");
    expect(await claim(f, retry.actionId!)).toBeTypeOf("string");
  });
  it("answers a request while a review waits for the owner's approval", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    await f.t.run((ctx) => ctx.db.patch(first, { status: "pending_approval" }));
    expect((await requestStatus(f)).status).toBe("awaiting_approval");
  });
  it("answers a request that read an older head than the last observation", async () => {
    const f = await reviewed();
    await f.t.run(async (ctx) => {
      const ticket = (await ctx.db.query("tickets").first())!;
      await ctx.db.patch(ticket._id, {
        pullRequestObservedAt: Date.now() + 60_000,
      });
    });
    expect(
      (
        await f.t.mutation(
          internal.pullRequests.internalMutation.requestReview,
          {
            repositoryId: f.repositoryId,
            number: 12,
            author: "author",
            open: true,
            observedAt: Date.now(),
            snapshot: next,
            full: false,
          },
        )
      ).status,
    ).toBe("stale");
  });
  describe("comment webhook", () => {
    async function deliver(
      f: Awaited<ReturnType<typeof fixture>>,
      comment: Record<string, unknown>,
      issueAuthor = 2,
    ) {
      const { handlePullRequestCommentEvent } =
        await import("../../../convex/pullRequests/webhook");
      await handlePullRequestCommentEvent(
        {
          runQuery: (ref: never, args: never) => f.t.query(ref, args),
          runMutation: (ref: never, args: never) => f.t.mutation(ref, args),
        } as never,
        {
          action: "created",
          repository: { id: 123 },
          installation: { id: 42 },
          issue: { number: 12, user: { id: issueAuthor }, pull_request: {} },
          comment: {
            id: 500,
            body: "@gitdogbot review",
            author_association: "COLLABORATOR",
            user: { id: 1, login: "octo", type: "User" },
            ...comment,
          },
        },
      );
      return f.t.run((ctx) => ctx.db.query("pullRequestCommands").collect());
    }
    it("records a collaborator's command and schedules it", async () => {
      const f = await fixture();
      expect(await deliver(f, {})).toMatchObject([
        { command: "review", outcome: "accepted", githubUserId: 1 },
      ]);
    });
    it("ignores bots, strangers and comments without a command", async () => {
      const f = await fixture();
      expect(
        await deliver(f, { user: { id: 1, login: "x[bot]", type: "Bot" } }),
      ).toHaveLength(0);
      expect(
        await deliver(f, { id: 501, author_association: "NONE" }),
      ).toHaveLength(0);
      expect(
        await deliver(f, { id: 502, body: "Looks good, thanks @gitdogbot" }),
      ).toHaveLength(0);
    });
    it("turns a fork author's full review into a refusal", async () => {
      const f = await fixture();
      const r = await replies(f);
      await deliver(
        f,
        { body: "@gitdogbot full review", author_association: "NONE" },
        1,
      );
      await drainScheduledFunctions(f.t);
      expect(r.posted()).toContain("Only repository collaborators");
    });
    it("resolves threads for a collaborator but refuses a fork author", async () => {
      const f = await fixture();
      const r = await replies(f);
      const resolve = vi
        .spyOn(pullRequestGitHub, "resolveOwnThreads")
        .mockResolvedValue({ open: 2, resolved: 2 });
      await deliver(
        f,
        { body: "@gitdogbot resolve", author_association: "CONTRIBUTOR" },
        1,
      );
      await drainScheduledFunctions(f.t);
      expect(resolve).not.toHaveBeenCalled();
      expect(r.posted()).toContain("**Review threads not resolved**");
      expect(r.posted()).toContain("Only repository collaborators");
      await deliver(f, { id: 501, body: "@gitdogbot resolve" });
      await drainScheduledFunctions(f.t);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(r.posted()).toContain("**Resolved 2 Gitdog review threads.**");
    });
    it("answers an unknown command with the list of commands", async () => {
      const f = await fixture();
      expect(await deliver(f, { body: "@gitdogbot summarize" })).toMatchObject([
        { command: "help" },
      ]);
    });
  });
  it("reviews the next push automatically when the first review failed", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    await claim(f, first);
    await f.t.run((ctx) =>
      ctx.db.patch(first, { status: "failed", errorMessage: "GitHub 502" }),
    );
    expect(await f.observe(next)).toBeTruthy();
  });
  it("does not retry an oversized PR on every push until it shrinks", async () => {
    const f = await fixture();
    const push = (digit: string, oversized: boolean) =>
      f.t.mutation(internal.pullRequests.internalMutation.observe, {
        repositoryId: f.repositoryId,
        number: 12,
        author: "author",
        open: true,
        oversized,
        snapshot: { ...source, headSha: digit.repeat(40) },
      });
    // The first attempt runs, so the author learns why nothing is reviewed.
    const first = (await push("1", true))!;
    await claim(f, first);
    await f.t.run((ctx) =>
      ctx.db.patch(first, { status: "failed", reviewFailureKind: "too_large" }),
    );
    expect(await push("2", true)).toBeNull();
    const requested = await requestStatus(f, {
      ...source,
      headSha: "2".repeat(40),
    });
    expect(requested.status).toBe("started");
    await claim(f, requested.actionId!);
    await f.t.run((ctx) =>
      ctx.db.patch(requested.actionId!, {
        status: "failed",
        reviewFailureKind: "too_large",
      }),
    );
    expect(await push("3", false)).toBeTruthy();
  });
  it("counts the post window from when publication was scheduled", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    vi.advanceTimersByTime(20 * 60_000);
    // A long review is proposed now and its publication just scheduled.
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId: first,
      source,
      findings: [],
      excludedPaths: [],
      filesRead: [],
      coverage: { changedFiles: 1, uncoveredFiles: 0 },
    });
    expect((await requestStatus(f, source, true)).status).toBe("running");
  });
  it("carries a requested review a push cancelled over to the new head", async () => {
    const f = await reviewed();
    const requested = (await requestStatus(f, next)).actionId!;
    const newer = { ...source, headSha: "f".repeat(40) };
    const carried = (await f.observe(newer))!;
    expect((await f.t.run((ctx) => ctx.db.get(requested)))?.status).toBe(
      "failed",
    );
    expect(await f.t.run((ctx) => ctx.db.get(carried))).toMatchObject({
      reviewRequested: true,
      proposedChanges: { source: { headSha: newer.headSha } },
    });
  });
  it("lets a request restore an approval after a no-change follow-up", async () => {
    const f = await reviewed();
    vi.advanceTimersByTime(60_000);
    const followUp = (await requestStatus(f, next)).actionId!;
    await f.t.run((ctx) =>
      ctx.db.patch(followUp, {
        status: "completed",
        executionResult: { published: false, reason: "no_new_changes" },
      }),
    );
    vi.advanceTimersByTime(60_000);
    // Not approved yet: asking again may approve. It scopes from the earlier
    // review, so it is no model call and never a whole-PR review.
    const rerun = await requestStatus(f, next);
    expect(rerun.status).toBe("started");
    expect(
      (await f.t.run((ctx) => ctx.db.get(rerun.actionId!)))?.reviewSince,
    ).toMatchObject({ headSha: source.headSha });
  });
  it("does not carry a requested review that already waits for approval", async () => {
    const f = await reviewed();
    const requested = (await requestStatus(f, next)).actionId!;
    await f.t.run((ctx) =>
      ctx.db.patch(requested, { status: "pending_approval" }),
    );
    expect(await f.observe({ ...source, headSha: "f".repeat(40) })).toBeNull();
  });
  it("lets a request pass a review whose post never started", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    await f.t.run((ctx) =>
      ctx.db.patch(first, { status: "approved", approvedAt: Date.now() }),
    );
    expect((await requestStatus(f)).status).toBe("running");
    vi.advanceTimersByTime(16 * 60_000);
    expect((await requestStatus(f)).status).toBe("started");
  });
  it("does not post again a review whose post could not be confirmed", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    await claim(f, first);
    await f.t.run((ctx) =>
      ctx.db.patch(first, {
        status: "failed",
        errorMessage:
          "GitHub publication outcome requires inspection; no automatic retry was performed",
      }),
    );
    expect((await requestStatus(f)).status).toBe("up_to_date");
  });
  it("records nothing while pull request reviews are off", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const repo = (await ctx.db.get(f.repositoryId))!;
      await ctx.db.patch(f.repositoryId, {
        settings: { ...repo.settings, pullRequestReviewsEnabled: false },
      });
    });
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.recordCommand, {
        repositoryId: f.repositoryId,
        githubNumber: 12,
        commentId: 9,
        githubUserId: 7,
        login: "octo",
        command: "review",
        allowed: true,
      }),
    ).toBe("unavailable");
  });
  describe("status comment", () => {
    const settle = (f: Awaited<ReturnType<typeof fixture>>, actionId: string) =>
      f.t.action(internal.pullRequests.internalAction.settleStatusComment, {
        actionId: actionId as never,
      });
    async function withAccess(f: Awaited<ReturnType<typeof fixture>>) {
      const identity =
        await import("../../../convex/github/repositoryIdentity");
      const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
      vi.spyOn(identity, "resolveVerifiedRepositoryAccess").mockResolvedValue({
        repository,
        installation: {} as never,
        githubRepositoryId: 123,
        githubRepo: "owner/repo",
        owner: "owner",
        repo: "repo",
        token: "fixture-token",
      });
    }
    it("posts a failure with a reason safe for a public pull request", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "failed",
          errorMessage:
            "Your Anthropic API key was rejected. Replace or remove it in Gitdog settings.",
        }),
      );
      await settle(f, actionId);
      const body = f.statusComments.add.mock.calls[0][3];
      expect(body).toContain("**Review not completed**");
      expect(body).toContain("AI provider settings");
      expect(body).not.toContain("Anthropic API key");
      expect(
        (await f.t.run((ctx) => ctx.db.get(actionId)))?.statusCommentId,
      ).toBe(901);
    });
    it("says when the token limit stopped a review", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "failed",
          errorMessage:
            "Not enough tokens remain for this pull request review. No review was published.",
        }),
      );
      await settle(f, actionId);
      expect(f.statusComments.add.mock.calls[0][3]).toContain(
        "token limit of the account",
      );
    });
    it("removes the status comment once the review itself is posted", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          statusCommentId: 55,
          status: "completed",
          executionResult: {
            published: true,
            reviewUrl:
              "https://github.com/owner/repo/pull/12#pullrequestreview-1",
          },
        }),
      );
      await settle(f, actionId);
      expect(f.statusComments.add).not.toHaveBeenCalled();
      expect(f.statusComments.update).not.toHaveBeenCalled();
      expect(f.statusComments.remove.mock.calls[0][2]).toBe(55);
      expect(
        (await f.t.run((ctx) => ctx.db.get(actionId)))?.statusCommentId,
      ).toBeUndefined();
      // Settling again finds nothing left to change.
      await settle(f, actionId);
      expect(f.statusComments.remove).toHaveBeenCalledTimes(1);
    });
    it("edits the status comment when a review ends without posting one", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          statusCommentId: 55,
          status: "failed",
          errorMessage: "Review generation: something failed",
        }),
      );
      await settle(f, actionId);
      expect(f.statusComments.remove).not.toHaveBeenCalled();
      expect(f.statusComments.update.mock.calls[0][2]).toBe(55);
    });
    it("posts a failure of an automatic review at most once a day", async () => {
      const f = await fixture();
      await withAccess(f);
      const fail = async (headSha: string) => {
        const id = (await f.observe({ ...source, headSha }))!;
        await f.t.run((ctx) =>
          ctx.db.patch(id, {
            status: "failed",
            errorMessage: "Review exceeded its processing deadline",
          }),
        );
        await settle(f, id);
      };
      await fail("c".repeat(40));
      await fail("d".repeat(40));
      expect(f.statusComments.add).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(24 * 60 * 60_000 + 1);
      await fail("e".repeat(40));
      expect(f.statusComments.add).toHaveBeenCalledTimes(2);
    });
    it("tells once that a PR is too large, even on a day with a notice", async () => {
      const f = await fixture();
      await withAccess(f);
      const fail = async (
        headSha: string,
        reviewFailureKind: "github_rate_limit" | "too_large",
      ) => {
        const id = (await f.observe({ ...source, headSha }))!;
        await f.t.run((ctx) =>
          ctx.db.patch(id, { status: "failed", reviewFailureKind }),
        );
        await settle(f, id);
      };
      await fail("c".repeat(40), "github_rate_limit");
      await fail("d".repeat(40), "too_large");
      expect(f.statusComments.add).toHaveBeenCalledTimes(2);
      expect(f.statusComments.add.mock.calls[1][3]).toContain("too large");
      // A diff too large for its content still retries, without a comment.
      await fail("e".repeat(40), "too_large");
      expect(f.statusComments.add).toHaveBeenCalledTimes(2);
    });
    it.each([
      [
        "a review that changed under it as cancelled",
        "Source preflight: The pull request changed before verification finished.",
        "**Review cancelled**",
        "try again",
      ],
      [
        "an oversized pull request without a retry hint",
        "Review covers fewer than 300 changed files; split this PR for complete coverage",
        "too large to review completely. Split it",
        "try again",
      ],
    ])("words %s", async (_case, errorMessage, expected, absent) => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "failed",
          errorMessage,
          statusCommentId: 7,
          ...(expected.includes("cancelled") ? { reviewCancelled: true } : {}),
        }),
      );
      await settle(f, actionId);
      const body = f.statusComments.update.mock.calls[0][3];
      expect(body).toContain(expected);
      expect(body).not.toContain(absent);
    });
    it("says when the owner rejects a review", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "pending_approval",
          statusCommentId: 7,
        }),
      );
      await f.t.mutation(
        internal.ticketActions.internalMutation.rejectPendingApproval,
        { actionId },
      );
      await drainScheduledFunctions(f.t);
      expect(f.statusComments.update.mock.calls.at(-1)?.[3]).toContain(
        "**Review not posted**",
      );
    });
    it("records a review the pull request moved past as cancelled", async () => {
      const f = await fixture();
      const actionId = (await f.observe())!;
      await f.t.mutation(internal.pullRequests.internalMutation.finish, {
        actionId,
        stage: "generation",
        error: "Source preflight: changed",
        cancelled: true,
      });
      expect(await f.t.run((ctx) => ctx.db.get(actionId))).toMatchObject({
        status: "failed",
        reviewCancelled: true,
      });
    });
    it("counts an edited automatic failure toward the daily allowance", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "failed",
          errorMessage:
            "Not enough tokens remain for this pull request review. No review was published.",
          statusCommentId: 7,
        }),
      );
      await settle(f, actionId);
      expect(f.statusComments.update).toHaveBeenCalledTimes(1);
      expect(
        (await f.t.run((ctx) => ctx.db.query("tickets").first()))
          ?.pullRequestLimitNoticeAt,
      ).toBeTypeOf("number");
    });
    it("leaves a running review's comment alone", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) => ctx.db.patch(actionId, { statusCommentId: 7 }));
      await settle(f, actionId);
      expect(f.statusComments.update).not.toHaveBeenCalled();
    });
    // A review that ended with a "Reviewing" comment already on GitHub.
    async function ended(patch: Partial<Doc<"ticketActions">> = {}) {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          statusCommentId: 55,
          status: "failed",
          errorMessage: "Review exceeded its processing deadline",
          ...patch,
        }),
      );
      const retries = async () =>
        (
          await f.t.run((ctx) =>
            ctx.db.system.query("_scheduled_functions").collect(),
          )
        ).filter(
          (job) =>
            job.name.includes("settleStatusComment") &&
            job.state.kind === "pending",
        );
      return { ...f, actionId, retries };
    }
    it.each([
      [
        "GitHub refuses the edit",
        (f: Awaited<ReturnType<typeof ended>>) =>
          f.statusComments.update.mockRejectedValueOnce(
            new Error("Failed to update issue comment (HTTP 502)"),
          ),
      ],
      [
        "the repository access cannot be verified",
        () =>
          vi
            .mocked(repositoryIdentity.resolveVerifiedRepositoryAccess)
            .mockRejectedValueOnce(
              new Error("Repository installation access is not active"),
            ),
      ],
    ])("settles again later when %s", async (_case, fail) => {
      const f = await ended();
      fail(f);
      await settle(f, f.actionId);
      expect(await f.retries()).toMatchObject([
        { args: [{ actionId: f.actionId, attempt: 1 }] },
      ]);
      await drainScheduledFunctions(f.t);
      expect(f.statusComments.update.mock.calls.at(-1)?.[3]).toContain(
        "**Review not completed**",
      );
      expect(await f.retries()).toHaveLength(0);
    });
    it("stops settling after a bounded number of retries", async () => {
      const f = await ended();
      f.statusComments.update.mockRejectedValue(
        new Error("Failed to update issue comment (HTTP 502)"),
      );
      await settle(f, f.actionId);
      await drainScheduledFunctions(f.t);
      // The first attempt and three retries, 30 seconds, 2 and 8 minutes on.
      expect(f.statusComments.update).toHaveBeenCalledTimes(4);
      expect(await f.retries()).toHaveLength(0);
    });
    it("posts the outcome again when its status comment was deleted", async () => {
      const f = await ended();
      f.statusComments.update.mockRejectedValue(
        new Error("Failed to update issue comment (HTTP 404)"),
      );
      await settle(f, f.actionId);
      expect(f.statusComments.add.mock.calls[0][3]).toContain(
        "**Review not completed**",
      );
      expect(
        (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.statusCommentId,
      ).toBe(901);
      expect(await f.retries()).toHaveLength(0);
    });
    it("forgets a deleted status comment nobody waits on", async () => {
      const f = await ended({ reviewCancelled: true });
      f.statusComments.update.mockRejectedValue(
        new Error("Failed to update issue comment (HTTP 404)"),
      );
      await settle(f, f.actionId);
      expect(f.statusComments.add).not.toHaveBeenCalled();
      expect(
        (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.statusCommentId,
      ).toBeUndefined();
    });
    it("never repeats a post GitHub may have accepted", async () => {
      const f = await ended({ statusCommentId: undefined });
      f.statusComments.add.mockRejectedValueOnce(
        new Error("Failed to add issue comment (HTTP 502)"),
      );
      await expect(settle(f, f.actionId)).rejects.toThrow("HTTP 502");
      expect(await f.retries()).toHaveLength(0);
      expect(f.statusComments.add).toHaveBeenCalledTimes(1);
    });
    it("removes its own post when a concurrent settle recorded one first", async () => {
      const f = await ended({ statusCommentId: undefined });
      f.statusComments.add.mockImplementationOnce(async () => {
        await f.t.run((ctx) =>
          ctx.db.patch(f.actionId, { statusCommentId: 7 }),
        );
        return 901;
      });
      await settle(f, f.actionId);
      expect(f.statusComments.remove.mock.calls[0][2]).toBe(901);
      expect(
        (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.statusCommentId,
      ).toBe(7);
    });
    it("settles a review that ended before its comment was recorded", async () => {
      const f = await fixture();
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "failed",
          errorMessage:
            "Pull request changed or closed; this review is superseded",
        }),
      );
      await f.t.mutation(
        internal.pullRequests.internalMutation.recordStatusComment,
        { actionId, commentId: 9, reviewing: true },
      );
      const scheduled = await f.t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      );
      expect(
        scheduled.some((job) => job.name.includes("settleStatusComment")),
      ).toBe(true);
    });
    it("does not settle when an expiry finds the review already moved on", async () => {
      const f = await fixture();
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "completed",
          executionResult: { published: true },
        }),
      );
      const before = (
        await f.t.run((ctx) =>
          ctx.db.system.query("_scheduled_functions").collect(),
        )
      ).length;
      await f.t.mutation(internal.pullRequests.internalMutation.expire, {
        actionId,
      });
      const after = await f.t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      );
      expect(
        after
          .slice(before)
          .some((job) => job.name.includes("settleStatusComment")),
      ).toBe(false);
    });
    it("posts nothing for a recheck or a cancelled review without a comment", async () => {
      const f = await fixture();
      await withAccess(f);
      const actionId = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: "failed",
          reviewVerificationOnly: true,
          errorMessage: "GitHub 502",
        }),
      );
      await settle(f, actionId);
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          reviewVerificationOnly: undefined,
          errorMessage:
            "Pull request changed or closed; this review is superseded",
        }),
      );
      await settle(f, actionId);
      expect(f.statusComments.add).not.toHaveBeenCalled();
    });
    it("does not offer a retry when nothing in the pull request could be read", async () => {
      // A pull request that changed only a 564 KB lockfile.
      const f = await ended({
        reviewFailureKind: "unreadable",
        errorMessage:
          "AI generation and evidence validation: The review finished without inspecting a changed file at the reviewed commit. Files over 40 KB, binary files and diffs without reviewable lines cannot be inspected. No review was published.",
      });
      await settle(f, f.actionId);
      expect(f.statusComments.update.mock.calls[0][3]).toBe(
        `**Review not completed** for ${source.headSha}\n\nGitdog could not read the changes in this pull request. Binary files and files too large to show around their diff cannot be reviewed.`,
      );
    });
    it("records why a post that timed out cannot be asked for again", async () => {
      const f = await fixture();
      const [posting, generating] = [
        (await f.observe())!,
        (await f.observe({ ...source, headSha: "c".repeat(40) }))!,
      ];
      await f.t.run((ctx) =>
        ctx.db.patch(posting, { status: "approved", executionClaimedAt: 5 }),
      );
      for (const [actionId, claimedAt] of [
        [posting, 5],
        [generating, undefined],
      ] as const)
        await f.t.mutation(internal.pullRequests.internalMutation.expire, {
          actionId,
          claimedAt,
        });
      expect(
        (await f.t.run((ctx) => ctx.db.get(posting)))?.reviewFailureKind,
      ).toBe("publication_unconfirmed");
      expect(await f.t.run((ctx) => ctx.db.get(generating))).toMatchObject({
        status: "failed",
        errorMessage: "Review exceeded its processing deadline",
      });
      expect(
        (await f.t.run((ctx) => ctx.db.get(generating)))?.reviewFailureKind,
      ).toBeUndefined();
    });
  });
  it("pauses a commenter who sends too many commands", async () => {
    const f = await fixture();
    const r = await replies(f);
    const send = (commentId: number) =>
      f.t.mutation(internal.pullRequests.internalMutation.recordCommand, {
        repositoryId: f.repositoryId,
        githubNumber: 12,
        commentId,
        githubUserId: 7,
        login: "octo",
        command: "help",
        allowed: true,
      });
    for (let id = 1; id <= 10; id++) expect(await send(id)).toBe("accepted");
    expect(await send(1)).toBe("duplicate");
    expect(await send(11)).toBe("pause_now");
    expect(await send(12)).toBe("paused");
    // Someone else is not affected.
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.recordCommand, {
        repositoryId: f.repositoryId,
        githubNumber: 12,
        commentId: 100,
        githubUserId: 8,
        login: "other",
        command: "help",
        allowed: true,
      }),
    ).toBe("accepted");
    await drainScheduledFunctions(f.t);
    // Ten help replies, one pause notice and the other commenter's reply;
    // the redelivery and the paused command post nothing.
    const bodies = r.comment.mock.calls.map((call) => call[3]);
    expect(bodies).toHaveLength(12);
    expect(
      bodies.filter((body) => body.includes("sent too many Gitdog commands")),
    ).toHaveLength(1);
    vi.advanceTimersByTime(24 * 60 * 60_000 + 1);
    expect(await send(13)).toBe("accepted");
  });
  async function replies(f: Awaited<ReturnType<typeof fixture>>) {
    const identity = await import("../../../convex/github/repositoryIdentity");
    const github = await import("../../../convex/pullRequests/github");
    const helpers = await import("../../../convex/github/helpers");
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(identity, "resolveVerifiedRepositoryAccess").mockResolvedValue({
      repository,
      installation: {} as never,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      owner: "owner",
      repo: "repo",
      token: "fixture-token",
    });
    vi.spyOn(github, "getPullRequest").mockResolvedValue({
      id: 1,
      number: 12,
      state: "open",
      draft: false,
      title: source.title,
      body: source.body,
      user: { login: "author" },
      head: { sha: next.headSha },
      base: { sha: source.baseSha, repo: { id: 123 } },
      changed_files: 1,
    } as never);
    const comment = vi.spyOn(helpers, "addIssueComment").mockResolvedValue(1);
    const run = (command: "review" | "full_review" | "help" | "pause_now") =>
      f.t.action(internal.pullRequests.internalAction.runCommand, {
        repositoryId: f.repositoryId,
        number: 12,
        command,
        login: "octo",
      });
    return { comment, run, posted: () => comment.mock.calls.at(-1)?.[3] };
  }
  it("answers each command on the pull request", async () => {
    const f = await reviewed();
    const r = await replies(f);
    await r.run("help");
    expect(r.posted()).toContain("`@gitdogbot full review`");
    // A started review answers in its own status comment, not a reply.
    await r.run("review");
    expect(r.comment).toHaveBeenCalledTimes(1);
    await r.run("review");
    expect(r.posted()).toContain("**A review is already running.**");
    await r.run("pause_now");
    expect(r.posted()).toContain("@octo sent too many Gitdog commands");
    expect(r.comment).toHaveBeenCalledTimes(3);
  });
  it("runs the same review commands from the CLI without posting a reply", async () => {
    const f = await reviewed();
    const r = await replies(f);
    const ticketId = (await f.t.run((ctx) => ctx.db.get(f.first)))!.ticketId;
    const run = async (command: "review" | "full_review") =>
      (await asUser(f.t, f.userId)).action(api.pullRequests.action.command, {
        ticketId,
        command,
      });
    expect(await run("review")).toMatchObject({
      command: "review",
      status: "started",
      headSha: next.headSha,
      actionId: expect.any(String),
    });
    expect((await run("full_review")).status).toBe("running");
    expect(r.comment).not.toHaveBeenCalled();
    const stranger = await f.t.run((ctx) => ctx.db.insert("users", {}));
    await expect(
      (await asUser(f.t, stranger)).action(api.pullRequests.action.command, {
        ticketId,
        command: "review",
      }),
    ).rejects.toThrow("not authorized");
  });
});
describe("PR review durable lifecycle", () => {
  it("does not enqueue bot-authored pull requests through observation", async () => {
    const f = await fixture();
    for (const author of ["dependabot[bot]", "renovate[bot]", "custom[BOT]"]) {
      expect(
        await f.t.mutation(internal.pullRequests.internalMutation.observe, {
          repositoryId: f.repositoryId,
          number: 12,
          author,
          open: true,
          snapshot: source,
        }),
      ).toBeNull();
    }
    expect(await f.t.run((ctx) => ctx.db.query("tickets").take(1))).toEqual([]);
    expect(
      await f.t.run((ctx) => ctx.db.query("ticketActions").take(1)),
    ).toEqual([]);
  });
  it("deduplicates repeated webhook snapshots", async () => {
    const f = await fixture();
    const id = await f.observe();
    expect(id).toBeTruthy();
    expect(await f.observe()).toBeNull();
  });
  it("updates the queued review after a PR edit and does not rerun the commit after completion", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    const edited = {
      ...source,
      title: "Revised title",
      body: "Updated description",
    };
    await expect(f.observe(edited)).resolves.toBeNull();
    await expect(f.t.run((ctx) => ctx.db.get(actionId))).resolves.toMatchObject(
      {
        status: "pending",
        proposedChanges: { source: edited },
      },
    );
    await expect(
      f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
        actionId,
      }),
    ).resolves.toBeTypeOf("string");
    await expect(
      f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId,
        source: edited,
        findings: [],
        excludedPaths: [],
        filesRead: [],
      }),
    ).resolves.toBe(true);

    await expect(
      f.observe({ ...edited, body: "Another update" }),
    ).resolves.toBeNull();
    const actions = await f.t.run((ctx) =>
      ctx.db.query("ticketActions").take(2),
    );
    expect(actions).toHaveLength(1);
    // The no-findings summary goes straight to publication.
    expect(actions[0]).toMatchObject({ _id: actionId, status: "approved" });
  });
  it("keeps generating through a description edit without starting another review", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    });
    const edited = { ...source, body: "Edited while generating" };
    await expect(f.observe(edited)).resolves.toBeNull();
    await expect(f.observe(edited)).resolves.toBeNull();
    const actions = await f.t.run((ctx) =>
      ctx.db.query("ticketActions").take(2),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ _id: actionId, status: "pending" });
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: ["head:src/main.ts"],
    });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "pending_approval",
    );
    await f.observe({ ...edited, title: "Edited before approval" });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "pending_approval",
    );
  });
  it("posts a review with findings at once when approval was never turned on", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const repository = (await ctx.db.get(f.repositoryId))!;
      const { requireApprovalForPullRequests: _unset, ...rest } =
        repository.settings;
      await ctx.db.patch(f.repositoryId, { settings: rest });
    });
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: ["head:src/main.ts"],
    });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "approved",
    );
  });
  it("waits for human approval when it is on and uses the dedicated claim", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: ["head:src/main.ts"],
    });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "pending_approval",
    );
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.claim, {
        actionId,
        manual: false,
      }),
    ).toBe(false);
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.claim, {
        actionId,
        manual: true,
      }),
    ).toBeTypeOf("number");
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.claim, {
        actionId,
        manual: true,
      }),
    ).toBe(false);
  });
  it("posts a summary for a review without findings, without approval", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings: [],
      excludedPaths: ["binary.png"],
      filesRead: ["head:src/main.ts"],
      coverage: { changedFiles: 2, uncoveredFiles: 1 },
    });
    const action = await f.t.run((ctx) => ctx.db.get(actionId));
    expect(action).toMatchObject({
      status: "approved",
      proposedChanges: { changedFiles: 2, uncoveredFiles: 1 },
    });
    expect(action?.proposedChanges?.suggestedResponse).toContain(
      "**No issues found**",
    );
    expect(action?.proposedChanges?.suggestedResponse).toContain(
      "1 of 2 changed files was not fully reviewed.",
    );
    expect(action).not.toHaveProperty("executionResult");
  });
  describe("generation failures", () => {
    const pullRequest = {
      id: 100,
      number: 12,
      state: "open",
      draft: false,
      title: source.title,
      body: source.body,
      user: { login: "author" },
      head: { sha: source.headSha },
      base: { sha: source.baseSha, repo: { id: 123 } },
      changed_files: 1,
    };
    const changedFile = {
      filename: "src/a.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -0,0 +1 @@\n+a",
    };
    async function generate(responses: unknown[], failure?: Error) {
      vi.spyOn(
        repositoryIdentity,
        "resolveVerifiedRepositoryAccess",
      ).mockResolvedValue({
        owner: "owner",
        repo: "repo",
        githubRepositoryId: 123,
        token: "fixture-token",
      } as repositoryIdentity.VerifiedRepositoryAccess);
      const fetch = vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry");
      for (const response of responses) fetch.mockResolvedValueOnce(response);
      if (failure) fetch.mockRejectedValueOnce(failure);
      const f = await fixture();
      const actionId = (await f.observe())!;
      await f.t.action(internal.pullRequests.internalAction.generate, {
        actionId,
      });
      records = await f.t.run((ctx) => ctx.db.query("reviewRecords").collect());
      return await f.t.run((ctx) => ctx.db.get(actionId));
    }
    let records: Doc<"reviewRecords">[] = [];
    it("records the failed pinned source request on the review ticket", async () => {
      const filename = "src/pages/[id].tsx";
      const tree = {
        truncated: false,
        tree: [{ type: "blob", path: filename }],
      };
      const action = await generate(
        [
          pullRequest,
          {
            merge_base_commit: { sha: source.baseSha },
            files: [{ ...changedFile, filename }],
          },
          tree,
          tree,
        ],
        new Error("Read review context failed (HTTP 404)"),
      );
      expect(action).toMatchObject({
        status: "failed",
        reviewFailureDetails: [
          "Stage · AI generation and evidence validation",
          "Request · Read GitHub source file",
          `File · ${filename} @ ${source.headSha.slice(0, 12)}`,
          "Reason · GitHub could not find the requested resource (HTTP 404).",
        ].join("\n"),
      });
      // A run that failed after a model was chosen is recorded with the
      // stage it stopped in.
      expect(records).toMatchObject([
        {
          kind: "full",
          outcome: "failed",
          failedStage: "AI generation and evidence validation",
          changedFiles: 1,
        },
      ]);
    });
    it("explains that a PR has too many changed files", async () => {
      expect(
        await generate([
          pullRequest,
          {
            merge_base_commit: { sha: source.baseSha },
            files: Array.from({ length: 300 }, (_, i) => ({
              ...changedFile,
              filename: `src/file-${i}.ts`,
            })),
          },
        ]),
      ).toMatchObject({
        status: "failed",
        errorMessage:
          "Review covers fewer than 300 changed files; split this PR for complete coverage",
        reviewFailureKind: "too_large",
      });
    });
    it.each([
      [
        "a pull request without a changed file as unreadable",
        [{ merge_base_commit: { sha: source.baseSha }, files: [] }],
        undefined,
        "unreadable",
      ],
      [
        "a GitHub rate limit",
        [],
        new helpers.GitHubAppRateLimitError("Read pull request diff", 100, 403),
        "github_rate_limit",
      ],
      [
        "no kind for a failure the owner cannot act on",
        [
          {
            merge_base_commit: { sha: source.baseSha },
            files: [{ ...changedFile, additions: 5 }],
          },
        ],
        undefined,
        undefined,
      ],
    ])("records %s", async (_case, responses, failure, kind) => {
      const action = await generate([pullRequest, ...responses], failure);
      expect(action?.status).toBe("failed");
      expect(action?.reviewFailureKind).toBe(kind);
    });
    it("explains that a PR diff exceeds the review budget", async () => {
      const oversized = {
        ...changedFile,
        additions: 40_000,
        patch: `@@ -0,0 +1,40000 @@${"\n+a".repeat(40_000)}`,
      };
      expect(
        await generate([
          pullRequest,
          { merge_base_commit: { sha: source.baseSha }, files: [oversized] },
          // Batches drop the oversized diff, which leaves nothing to review.
          { merge_base_commit: { sha: source.baseSha }, files: [oversized] },
        ]),
      ).toMatchObject({
        status: "failed",
        errorMessage:
          "Pull request diff exceeds the review budget; split this PR",
        reviewFailureKind: "too_large",
        reviewFailureDetails:
          "Stage · Source preflight\nReason · Pull request diff exceeds the review budget; split this PR",
      });
    });
    it("describes a mismatched diff without storing its payload", async () => {
      const action = await generate([
        pullRequest,
        {
          merge_base_commit: { sha: source.baseSha },
          files: [{ ...changedFile, additions: 5 }],
        },
      ]);
      expect(action).toMatchObject({ status: "failed" });
      expect(action?.reviewFailureDetails).toContain(
        "GitHub's diff did not match the expected changed files and line counts.",
      );
    });
  });
  it("invalidates prior proposals on a new head and refuses late generation", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.observe({ ...source, headSha: "c".repeat(40) });
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId,
        source,
        findings,
        excludedPaths: [],
        filesRead: [],
      }),
    ).toBe(false);
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "failed",
    );
  });
  it("drops a push while a review runs and reviews only when none is running", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    });
    const next = { ...source, headSha: "c".repeat(40) };
    expect(await f.observe(next)).toBeNull();
    expect(await f.t.run((ctx) => ctx.db.get(actionId))).toMatchObject({
      status: "pending",
    });
    const ticket = async () =>
      f.t.run(async (ctx) =>
        ctx.db.get((await ctx.db.get(actionId))!.ticketId),
      );
    expect((await ticket())?.pullRequestHeadSha).toBe(source.headSha);
    // The running review still finishes on its own commit.
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId,
        source,
        findings: [],
        excludedPaths: [],
        filesRead: [],
      }),
    ).toBe(true);
    await f.t.run((ctx) =>
      ctx.db.patch(actionId, {
        status: "completed",
        executionResult: { published: true },
      }),
    );
    // Once it is done, a push alone no longer starts a review; a command
    // does.
    expect(await f.observe(next)).toBeNull();
    expect(await f.request(next)).toBeTruthy();
    expect((await ticket())?.pullRequestHeadSha).toBe(next.headSha);
  });
  it("keeps a review waiting for approval after a dropped push", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    });
    expect(await f.observe({ ...source, headSha: "c".repeat(40) })).toBeNull();
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: [],
    });
    await f.t.finishAllScheduledFunctions(() => {});
    // The deadline of the run that wrote it must not observe the push either.
    await f.t.mutation(internal.pullRequests.internalMutation.expire, {
      actionId,
    });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "pending_approval",
    );
    expect(
      await f.t.run((ctx) => ctx.db.query("ticketActions").collect()),
    ).toHaveLength(1);
    expect(await observations(f)).toBe(0);
    // Once the owner rejects it, the push is observed.
    await f.t.mutation(
      internal.ticketActions.internalMutation.rejectPendingApproval,
      { actionId },
    );
    await vi.advanceTimersByTimeAsync(1);
    await f.t.finishInProgressScheduledFunctions();
    expect(await observations(f)).toBe(1);
  });
  // How often a dropped push was observed again.
  const observations = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.t.run(
      async (ctx) =>
        (await ctx.db.system.query("_scheduled_functions").collect()).filter(
          (job) => job.name === "pullRequests/internalAction:observe",
        ).length,
    );
  it.each(["never ran", "gave up"])(
    "does not let an approved review whose post %s hold back later pushes",
    async (post) => {
      const f = await fixture();
      const actionId = (await f.observe())!;
      await f.t.mutation(
        internal.pullRequests.internalMutation.claimGeneration,
        {
          actionId,
        },
      );
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId,
        source,
        findings: [],
        excludedPaths: [],
        filesRead: [],
      });
      expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
        "approved",
      );
      const next = { ...source, headSha: "c".repeat(40) };
      // The post is due any moment, so a push waits for it.
      expect(await f.observe(next)).toBeNull();
      if (post === "gave up")
        await f.t.mutation(
          internal.pullRequests.internalMutation
            .observeAfterUnclaimedPublication,
          { actionId },
        );
      else
        await f.t.run((ctx) =>
          ctx.db.patch(actionId, { approvedAt: Date.now() - 5 * 60_000 }),
        );
      // That review never posted, so the push reviews again.
      expect(await f.observe(next)).toBeTruthy();
      expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
        "failed",
      );
    },
  );
  it("closing or converting to draft prevents approval", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: [],
    });
    await f.observe(source, false);
    expect(
      await f.t.mutation(internal.pullRequests.internalMutation.claim, {
        actionId,
        manual: true,
      }),
    ).toBe(false);
  });
  it("cannot overwrite a live claim from a concurrent preflight failure", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: [],
    });
    const claimedAt = await f.t.mutation(
      internal.pullRequests.internalMutation.claim,
      { actionId, manual: true },
    );
    await f.t.mutation(internal.pullRequests.internalMutation.finish, {
      actionId,
      stage: "preflight",
      error: "concurrent failure",
    });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "approved",
    );
    await f.t.mutation(internal.pullRequests.internalMutation.finish, {
      actionId,
      stage: "publication",
      claimedAt: claimedAt as number,
      reviewId: 99,
      reviewUrl: "https://github.com/owner/repo/pull/12#pullrequestreview-99",
    });
    expect((await f.t.run((ctx) => ctx.db.get(actionId)))?.status).toBe(
      "completed",
    );
  });
  it("requires legal eligibility and active settings before generation", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const p = await ctx.db
        .query("userProfiles")
        .withIndex("by_user", (q) => q.eq("userId", f.userId))
        .unique();
      await ctx.db.patch(p!._id, { termsAcceptedVersion: "2000-01-01" });
    });
    expect(await f.observe()).toBeNull();
  });
  it("retains new settings when an older client saves issue settings", async () => {
    const f = await fixture();
    const { pullRequestReviewsEnabled: _, ...oldSettings } = settings;
    void _;
    await (
      await asUser(f.t, f.userId)
    ).mutation(api.repositories.mutation.updateSettings, {
      repositoryId: f.repositoryId,
      settings: oldSettings,
    });
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))?.settings
        .pullRequestReviewsEnabled,
    ).toBe(true);
  });
  it("rejects non-owner settings changes", async () => {
    const f = await fixture();
    const other = await f.t.run((ctx) => ctx.db.insert("users", {}));
    await expect(
      (await asUser(f.t, other)).mutation(
        api.repositories.mutation.updateSettings,
        {
          repositoryId: f.repositoryId,
          settings,
        },
      ),
    ).rejects.toThrow("unauthorized");
  });
});

describe("open pull requests when reviews turn on", () => {
  const scheduled = (f: Awaited<ReturnType<typeof fixture>>, name: string) =>
    f.t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter(
        (job) => job.name.includes(name),
      ),
    );
  it("starts reviews of open pull requests once, when reviews turn on", async () => {
    const f = await fixture();
    await f.t.run((ctx) =>
      ctx.db.patch(f.repositoryId, {
        settings: { ...settings, pullRequestReviewsEnabled: false },
      }),
    );
    const owner = await asUser(f.t, f.userId);
    for (let i = 0; i < 2; i++)
      await owner.mutation(api.repositories.mutation.updateSettings, {
        repositoryId: f.repositoryId,
        settings,
      });
    expect(await scheduled(f, "reviewOpenPullRequests")).toHaveLength(1);
  });
  it("reviews only a few recently updated pull requests by people, spaced out", async () => {
    const f = await fixture();
    const github = await import("../../../convex/pullRequests/github");
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      repository,
      installation: {} as never,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      owner: "owner",
      repo: "repo",
      token: "fixture-token",
    });
    const day = 24 * 60 * 60_000;
    const pull = (
      number: number,
      extra: { draft?: boolean; login?: string; daysAgo?: number } = {},
    ) => ({
      id: number,
      number,
      state: "open",
      draft: extra.draft ?? false,
      title: `PR ${number}`,
      body: null,
      user: { login: extra.login ?? "person" },
      head: { sha: "a".repeat(40) },
      base: { sha: "b".repeat(40), repo: { id: 123 } },
      changed_files: 1,
      updated_at: new Date(
        Date.now() - (extra.daysAgo ?? 1) * day,
      ).toISOString(),
    });
    vi.spyOn(github, "listOpenPullRequests").mockResolvedValue([
      pull(1, { draft: true }),
      pull(2, { login: "dependabot[bot]" }),
      pull(3),
      pull(4),
      pull(5),
      pull(6),
      pull(7),
      pull(8),
      pull(9, { daysAgo: 40 }),
    ]);
    await f.t.action(
      internal.pullRequests.internalAction.reviewOpenPullRequests,
      { repositoryId: f.repositoryId },
    );
    const jobs = (await scheduled(f, "internalAction:observe")).sort(
      (a, b) => a.scheduledTime - b.scheduledTime,
    );
    expect(
      jobs.map((job) => (job.args[0] as { number: number }).number),
    ).toEqual([3, 4, 5, 6, 7]);
    // An account runs one review at a time.
    expect(
      jobs[1].scheduledTime - jobs[0].scheduledTime,
    ).toBeGreaterThanOrEqual(12 * 60_000 - 1_000);
  });
  it("starts at most one catch-up an hour, however often reviews toggle", async () => {
    const f = await fixture();
    const owner = await asUser(f.t, f.userId);
    for (const enabled of [false, true, false, true])
      await owner.mutation(api.repositories.mutation.updateSettings, {
        repositoryId: f.repositoryId,
        settings: { ...settings, pullRequestReviewsEnabled: enabled },
      });
    expect(await scheduled(f, "reviewOpenPullRequests")).toHaveLength(1);
  });
  it("starts a catch-up when a repository with reviews on is reactivated", async () => {
    const f = await fixture();
    const owner = await asUser(f.t, f.userId);
    await owner.mutation(api.repositories.mutation.toggleActive, {
      repositoryId: f.repositoryId,
      isActive: false,
    });
    await owner.mutation(api.repositories.mutation.toggleActive, {
      repositoryId: f.repositoryId,
      isActive: true,
    });
    expect(await scheduled(f, "reviewOpenPullRequests")).toHaveLength(1);
  });
  it("skips reviewed and malformed pull requests, and accounts without tokens", async () => {
    const f = await fixture();
    const github = await import("../../../convex/pullRequests/github");
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      repository,
      installation: {} as never,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      owner: "owner",
      repo: "repo",
      token: "fixture-token",
    });
    // Pull request 12 already has a review from the fixture.
    const reviewed = await f.observe();
    expect(reviewed).not.toBeNull();
    const fresh = new Date().toISOString();
    const pull = (number: number, user: unknown = { login: "person" }) =>
      ({
        number,
        draft: false,
        user,
        updated_at: fresh,
      }) as never;
    vi.spyOn(github, "listOpenPullRequests").mockResolvedValue([
      null as never,
      pull(12),
      pull(13, null),
      pull(14),
    ]);
    await f.t.action(
      internal.pullRequests.internalAction.reviewOpenPullRequests,
      { repositoryId: f.repositoryId },
    );
    const jobs = await scheduled(f, "internalAction:observe");
    expect(
      jobs.map((job) => (job.args[0] as { number: number }).number),
    ).toEqual([14]);
    // An account that cannot pay for reviews gets none scheduled.
    vi.spyOn(
      subscriptionQueries,
      "checkAccountTokenAllowance",
    ).mockResolvedValue({ allowed: false } as never);
    await f.t.action(
      internal.pullRequests.internalAction.reviewOpenPullRequests,
      { repositoryId: f.repositoryId },
    );
    expect(await scheduled(f, "internalAction:observe")).toHaveLength(1);
  });
  it("grants a new account its trial before checking it can pay", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      for (const grant of await ctx.db.query("trialCreditGrants").collect())
        await ctx.db.delete(grant._id);
    });
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockRejectedValue(new Error("Stop after the allowance check"));
    const allowance = vi.spyOn(
      subscriptionQueries,
      "checkAccountTokenAllowance",
    );
    await f.t.action(
      internal.pullRequests.internalAction.reviewOpenPullRequests,
      { repositoryId: f.repositoryId },
    );
    const grants = await f.t.run((ctx) =>
      ctx.db.query("trialCreditGrants").collect(),
    );
    expect(grants).toHaveLength(1);
    expect(allowance).toHaveBeenCalled();
  });
  it("does nothing for a repository with reviews off", async () => {
    const f = await fixture();
    const github = await import("../../../convex/pullRequests/github");
    const list = vi.spyOn(github, "listOpenPullRequests");
    await f.t.run((ctx) =>
      ctx.db.patch(f.repositoryId, {
        settings: { ...settings, pullRequestReviewsEnabled: false },
      }),
    );
    await f.t.action(
      internal.pullRequests.internalAction.reviewOpenPullRequests,
      { repositoryId: f.repositoryId },
    );
    expect(list).not.toHaveBeenCalled();
    expect(await scheduled(f, "internalAction:observe")).toHaveLength(0);
  });
});

describe("bot review quota protection at the live GitHub boundary", () => {
  async function liveFixture(author: { login: string; type?: string }) {
    const f = await fixture();
    const github = await import("../../../convex/pullRequests/github");
    const billing = await import("../../../convex/_ai/chatBilling");
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      repository,
      installation: {} as never,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      owner: "owner",
      repo: "repo",
      token: "fixture-token",
    });
    vi.spyOn(github, "getPullRequest").mockResolvedValue({
      id: 1,
      number: 12,
      state: "open",
      draft: false,
      title: source.title,
      body: source.body,
      user: author,
      head: { sha: source.headSha },
      base: { sha: source.baseSha, repo: { id: 123 } },
      changed_files: 1,
    });
    const snapshot = vi.spyOn(github, "snapshot");
    const provider = vi.spyOn(billing, "createMeteredProvider");
    return { ...f, snapshot, provider };
  }
  it.each([
    { login: "dependabot[bot]", type: "Bot" },
    { login: "renovate[bot]" },
    { login: "custom-automation", type: "Bot" },
  ])(
    "blocks live bot %j before scheduling, source reads or billing",
    async (author) => {
      const f = await liveFixture(author);
      await f.t.action(internal.pullRequests.internalAction.observe, {
        repositoryId: f.repositoryId,
        number: 12,
      });
      expect(
        await f.t.run((ctx) => ctx.db.query("ticketActions").take(1)),
      ).toEqual([]);
      // Simulate a job queued before the bot exclusion was deployed.
      const actionId = (await f.observe())!;
      await f.t.action(internal.pullRequests.internalAction.generate, {
        actionId,
      });
      expect(f.snapshot).not.toHaveBeenCalled();
      expect(f.provider).not.toHaveBeenCalled();
      expect(await f.t.run((ctx) => ctx.db.get(actionId))).toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining(
          "Bot-authored pull requests are excluded",
        ),
      });
      await expect(
        (await asUser(f.t, f.userId)).action(api.pullRequests.action.recheck, {
          actionId,
        }),
      ).rejects.toMatchObject({
        data: {
          code: "BOT_PULL_REQUEST",
          message: "Bot-authored pull requests are not reviewed",
        },
      });
      expect(f.provider).not.toHaveBeenCalled();
    },
  );
  it("remembers what maintainers declined when a reviewed pull request closes", async () => {
    const f = await liveFixture({ login: "robotics-maintainer", type: "User" });
    const github = await import("../../../convex/pullRequests/github");
    const observe = () =>
      f.t.action(internal.pullRequests.internalAction.observe, {
        repositoryId: f.repositoryId,
        number: 12,
      });
    const scheduledLessons = async () =>
      (
        await f.t.run((ctx) =>
          ctx.db.system.query("_scheduled_functions").collect(),
        )
      ).filter(
        (job) => job.name === "pullRequests/internalAction:recordLessons",
      ).length;
    await observe();
    const open = await github.getPullRequest({} as never, 12);
    vi.mocked(github.getPullRequest).mockResolvedValue({
      ...open,
      state: "closed",
    });
    // A pull request Gitdog never reviewed teaches nothing.
    await observe();
    expect(await scheduledLessons()).toBe(0);
    vi.mocked(github.getPullRequest).mockResolvedValue(open);
    await observe();
    const publish = (findings: unknown[]) =>
      f.t.run(async (ctx) => {
        const action = (await ctx.db.query("ticketActions").first())!;
        await ctx.db.patch(action._id, {
          status: "completed",
          executionResult: { published: true },
          proposedChanges: { findings },
        });
      });
    // A review that posted no findings left nothing to answer.
    await publish([]);
    vi.mocked(github.getPullRequest).mockResolvedValue({
      ...open,
      state: "closed",
    });
    await observe();
    expect(await scheduledLessons()).toBe(0);
    vi.mocked(github.getPullRequest).mockResolvedValue(open);
    await observe();
    await publish([{ path: "src/resolver.ts" }]);
    // A draft is not open, but it is not closed either.
    vi.mocked(github.getPullRequest).mockResolvedValue({
      ...open,
      draft: true,
    });
    await observe();
    expect(await scheduledLessons()).toBe(0);
    vi.mocked(github.getPullRequest).mockResolvedValue({
      ...open,
      state: "closed",
    });
    await observe();
    expect(await scheduledLessons()).toBe(1);
    const declined = {
      path: "src/resolver.ts",
      finding: "Adding this method breaks existing resolvers",
      replies: [{ author: "owner", text: "Won't fix: it mirrors the schema." }],
    };
    const at = (minute: number) =>
      `2026-12-01T00:${String(minute).padStart(2, "0")}:00Z`;
    const read = vi.spyOn(github, "readAnsweredFindings").mockResolvedValue([
      { at: at(30), thread: declined },
      // An older thread on the same file and finding: the newer one stands.
      {
        at: at(20),
        thread: {
          ...declined,
          replies: [{ author: "owner", text: "Fixed in abc1234." }],
        },
      },
      {
        at: at(10),
        thread: {
          path: "src/cache.ts",
          finding: "The cache key ignores the locale",
          replies: [{ author: "owner", text: "Fixed in abc1234." }],
        },
      },
    ]);
    const record = (number = 12) =>
      f.t.action(internal.pullRequests.internalAction.recordLessons, {
        repositoryId: f.repositoryId,
        number,
      });
    const lessons = () =>
      f.t.run((ctx) => ctx.db.query("repoLearnings").collect());
    await record();
    await record();
    // Every file's threads are read, and a fixed answer is kept too.
    expect(read.mock.calls[0][3]).toBeUndefined();
    // Strictly: an unanswerable push check fails the recording.
    expect(read.mock.calls[0][4]).toBe(true);
    const resolver = async () =>
      (await lessons()).find((l) =>
        l.idempotencyKey?.startsWith("review-lesson:src/resolver.ts\n"),
      )!;
    expect(await lessons()).toHaveLength(2);
    expect(await resolver()).toMatchObject({
      source: "github-review:owner/repo#12",
      sourceType: "correction",
      isTrusted: true,
      idempotencyKey:
        "review-lesson:src/resolver.ts\nAdding this method breaks existing resolvers",
    });
    // Kept out of the keyword search other answers use.
    expect((await resolver()).repositoryTrustKey).toBeUndefined();
    expect((await resolver()).content).toContain(
      'File: src/resolver.ts\nGitdog reported: "Adding this method breaks existing resolvers"',
    );
    // An older pull request's answer, recorded again, does not undo the
    // newer decision.
    read.mockResolvedValue([
      {
        at: at(5),
        thread: {
          ...declined,
          replies: [{ author: "owner", text: "Fixed in 0123abc." }],
        },
      },
    ]);
    await record(9);
    expect((await resolver()).content).toContain("Won't fix");
    // The same pull request's lesson always takes what its thread now says,
    // even when a newer answer there was removed.
    read.mockResolvedValue([
      {
        at: at(25),
        thread: {
          ...declined,
          replies: [{ author: "owner", text: "Leaving this for now." }],
        },
      },
    ]);
    await record();
    expect((await resolver()).content).toContain("Leaving this for now.");
    // A newer answer replaces the lesson.
    read.mockResolvedValue([
      {
        at: at(40),
        thread: {
          ...declined,
          replies: [
            ...declined.replies,
            { author: "owner", text: "Fixed in def5678 after all." },
          ],
        },
      },
    ]);
    await record();
    expect((await resolver()).content).toContain("Fixed in def5678 after all.");
    // A file keeps only its newest lessons.
    read.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({
        at: at(50 - i),
        thread: { ...declined, finding: `Finding ${i}` },
      })),
    );
    await record();
    const kept = (await lessons()).filter((l) =>
      l.idempotencyKey?.startsWith("review-lesson:src/resolver.ts\n"),
    );
    expect(kept).toHaveLength(10);
    expect(kept.map((l) => l.idempotencyKey)).not.toContain(
      "review-lesson:src/resolver.ts\nFinding 11",
    );
  });
  it("still schedules a human PR from the authoritative observation", async () => {
    const f = await liveFixture({ login: "robotics-maintainer", type: "User" });
    await f.t.action(internal.pullRequests.internalAction.observe, {
      repositoryId: f.repositoryId,
      number: 12,
    });
    expect(
      await f.t.run((ctx) => ctx.db.query("ticketActions").take(1)),
    ).toHaveLength(1);
  });
  it.each([
    { changedFiles: 300, reviews: 1 },
    { changedFiles: 299, reviews: 2 },
  ])(
    "asks GitHub whether a PR that was too large still is: $changedFiles files",
    async ({ changedFiles, reviews }) => {
      const f = await liveFixture({ login: "author", type: "User" });
      const first = (await f.observe())!;
      await f.t.run((ctx) =>
        ctx.db.patch(first, {
          status: "failed",
          reviewFailureKind: "too_large",
        }),
      );
      const github = await import("../../../convex/pullRequests/github");
      const live = await github.getPullRequest({} as never, 12);
      vi.mocked(github.getPullRequest).mockResolvedValue({
        ...live,
        head: { sha: "e".repeat(40) },
        changed_files: changedFiles,
      });
      // The clock stands still, and an older observation is ignored.
      vi.setSystemTime(Date.now() + 1_000);
      await f.t.action(internal.pullRequests.internalAction.observe, {
        repositoryId: f.repositoryId,
        number: 12,
      });
      const ticket = await f.t.run((ctx) => ctx.db.query("tickets").first());
      expect(ticket?.pullRequestHeadSha).toBe("e".repeat(40));
      expect(
        await f.t.run((ctx) => ctx.db.query("ticketActions").take(5)),
      ).toHaveLength(reviews);
    },
  );
});

it("does not allow a late older observation to supersede the new head", async () => {
  const f = await fixture();
  const actionId = await f.t.mutation(
    internal.pullRequests.internalMutation.observe,
    {
      repositoryId: f.repositoryId,
      number: 12,
      author: "author",
      open: true,
      snapshot: { ...source, headSha: "d".repeat(40) },
      observedAt: 200,
    },
  );
  expect(
    await f.t.mutation(internal.pullRequests.internalMutation.observe, {
      repositoryId: f.repositoryId,
      number: 12,
      author: "author",
      open: true,
      snapshot: source,
      observedAt: 100,
    }),
  ).toBeNull();
  const row = await f.t.run((ctx) => ctx.db.get(actionId!));
  expect(row?.status).toBe("pending");
});
it("claims generation only once", async () => {
  const f = await fixture();
  const actionId = (await f.observe())!;
  expect(
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    }),
  ).toBeTypeOf("string");
  expect(
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    }),
  ).toBeNull();
});

it("allows one generation across two automatic actions already queued for the same commit", async () => {
  const f = await fixture();
  const first = (await f.observe())!;
  const second = await f.t.run(async (ctx) => {
    const original = (await ctx.db.get(first))!;
    return ctx.db.insert("ticketActions", {
      ticketId: original.ticketId,
      actionType: "review",
      proposedChanges: { source },
      proposalVersion: 1,
      status: "pending",
      chatHistory: [],
      createdAt: Date.now(),
    });
  });
  const claims = await Promise.all(
    [first, second].map((actionId) =>
      f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
        actionId,
      }),
    ),
  );
  expect(claims.filter((token) => typeof token === "string")).toHaveLength(1);
  const rows = await f.t.run((ctx) => ctx.db.query("ticketActions").take(3));
  expect(rows).toContainEqual(
    expect.objectContaining({
      status: "failed",
      errorMessage: "Automatic review already attempted for this commit",
    }),
  );
});

async function publicationFixture(
  empty = false,
  uncoveredFiles = 1,
  openRequests?: Array<{ author: string; request: string }>,
) {
  const f = await fixture();
  const actionId = (await f.observe())!;
  const suggestion = {
    startLine: 2,
    original: " return cache.get('constant');",
    replacement: " return cache.get(key);",
  };
  await f.t.mutation(internal.pullRequests.internalMutation.propose, {
    actionId,
    source,
    findings: empty ? [] : [{ ...findings[0], suggestion }],
    excludedPaths: [],
    filesRead: ["head:src/main.ts"],
    ...(empty ? { coverage: { changedFiles: 3, uncoveredFiles } } : {}),
    ...(openRequests ? { openRequests } : {}),
  });
  const identity = await import("../../../convex/github/repositoryIdentity");
  const github = await import("../../../convex/pullRequests/github");
  const helpers = await import("../../../convex/github/helpers");
  const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
  vi.spyOn(identity, "resolveVerifiedRepositoryAccess").mockResolvedValue({
    repository,
    installation: {} as never,
    githubRepositoryId: 123,
    githubRepo: "owner/repo",
    owner: "owner",
    repo: "repo",
    token: "fixture-token",
  });
  // The owner's own pull request, which a clean review may approve.
  const pullRequest = {
    id: 1,
    number: 12,
    state: "open",
    draft: false,
    title: source.title,
    body: source.body,
    user: { login: "author" },
    head: { sha: source.headSha },
    base: { sha: source.baseSha, repo: { id: 123 } },
    changed_files: 1,
    author_association: "OWNER",
  };
  const live = vi
    .spyOn(github, "getPullRequest")
    .mockResolvedValue(pullRequest);
  vi.spyOn(github, "snapshot").mockResolvedValue({
    headSha: source.headSha,
    baseSha: source.baseSha,
    recoveredPatches: new Map(),
    files: [
      {
        filename: "src/main.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch:
          "@@ -1,3 +1,3 @@\n function find(key) {\n- return cache.get(key);\n+ return cache.get('constant');\n }",
      },
    ],
  });
  vi.spyOn(github, "readReviewFile").mockResolvedValue(
    "function find(key) {\n return cache.get('constant');\n}",
  );
  vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue([]);
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      id: 77,
      commit_id: source.headSha,
      body: `<!-- gitdog-pr-review:${actionId} -->`,
      html_url: "https://github.com/owner/repo/pull/12#pullrequestreview-77",
    }),
  );
  return { ...f, actionId, live, fetch, pullRequest };
}
afterEach(() => vi.restoreAllMocks());
it("publishes one COMMENT review with native suggestions against the exact head", async () => {
  const f = await publicationFixture();
  expect(
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: true,
    }),
  ).toEqual({ success: true });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
  expect(request).toMatchObject({
    event: "COMMENT",
    commit_id: source.headSha,
    comments: [
      {
        path: "src/main.ts",
        line: 2,
        side: "RIGHT",
        body: expect.stringContaining(
          "```suggestion\n return cache.get(key);\n```",
        ),
      },
    ],
  });
  expect(
    (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
  ).toMatchObject({ reviewId: 77, published: true });
});
describe("a post that cannot claim its review", () => {
  const publish = (
    f: Awaited<ReturnType<typeof publicationFixture>>,
    manual: boolean,
  ) =>
    f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual,
    });
  const action = (f: Awaited<ReturnType<typeof publicationFixture>>) =>
    f.t.run((ctx) => ctx.db.get(f.actionId));
  const outage = new Error(
    "GitHub repository identity lookup failed after 2 attempts (HTTP 502)",
  );
  it("fails the review instead of leaving it approved for good", async () => {
    const f = await publicationFixture(true);
    await f.t.run(async (ctx) => {
      const profile = (await ctx.db.query("userProfiles").first())!;
      await ctx.db.patch(profile._id, { termsAcceptedVersion: "older" });
    });
    expect((await publish(f, false)).success).toBe(false);
    expect(await action(f)).toMatchObject({
      status: "failed",
      errorMessage: expect.stringContaining("no review was published"),
    });
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it("leaves an automatic post alone when the owner also approves", async () => {
    const f = await publicationFixture(true);
    expect((await publish(f, true)).success).toBe(false);
    expect(await action(f)).toMatchObject({
      status: "approved",
      approvedAt: expect.any(Number),
    });
    expect(await publish(f, false)).toEqual({ success: true });
  });
  it("fails a review whose post never ran, once it can no longer claim", async () => {
    const f = await publicationFixture(true);
    const approvedAt = (await action(f))!.approvedAt!;
    const jobs = await f.t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(jobs).toContainEqual(
      expect.objectContaining({
        name: "pullRequests/internalMutation:expire",
        args: [{ actionId: f.actionId, approvedAt }],
      }),
    );
    const expire = (at: number) =>
      f.t.mutation(internal.pullRequests.internalMutation.expire, {
        actionId: f.actionId,
        approvedAt: at,
      });
    // The deadline of an earlier attempt ends nothing.
    await expire(approvedAt - 1);
    expect((await action(f))?.status).toBe("approved");
    await expire(approvedAt);
    expect((await action(f))?.status).toBe("failed");
  });
  it("never expires a claimed post through its approval deadline", async () => {
    const f = await publicationFixture(true);
    const approvedAt = (await action(f))!.approvedAt!;
    await f.t.mutation(internal.pullRequests.internalMutation.claim, {
      actionId: f.actionId,
      manual: false,
    });
    await f.t.mutation(internal.pullRequests.internalMutation.expire, {
      actionId: f.actionId,
      approvedAt,
    });
    expect((await action(f))?.status).toBe("approved");
  });
  it("posts once after GitHub was briefly unavailable", async () => {
    const f = await publicationFixture(true);
    f.live.mockRejectedValueOnce(outage);
    expect((await publish(f, false)).success).toBe(false);
    expect((await action(f))?.status).toBe("approved");
    await drainScheduledFunctions(f.t);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(await action(f)).toMatchObject({
      status: "completed",
      executionResult: { published: true },
    });
  });
  it("gives up after a bounded number of tries", async () => {
    const f = await publicationFixture(true);
    f.live.mockRejectedValue(outage);
    await drainScheduledFunctions(f.t);
    expect(f.live).toHaveBeenCalledTimes(4);
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await action(f))?.status).toBe("failed");
  });
  it("keeps an approval the owner gave during an outage retryable", async () => {
    const f = await publicationFixture();
    f.live.mockRejectedValueOnce(outage);
    expect(await publish(f, true)).toMatchObject({
      success: false,
      reason: expect.stringContaining("still waits for your approval"),
    });
    expect((await action(f))?.status).toBe("pending_approval");
    expect(await publish(f, true)).toEqual({ success: true });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });
  it("does not retry what another read of GitHub cannot change", async () => {
    const f = await publicationFixture(true);
    f.live.mockRejectedValueOnce(
      new Error("Read pull request failed (HTTP 404)"),
    );
    await publish(f, false);
    expect((await action(f))?.status).toBe("failed");
  });
});
it("posts a summary review without inline comments when nothing was found", async () => {
  const f = await publicationFixture(true);
  const snapshot = vi.spyOn(
    await import("../../../convex/pullRequests/github"),
    "snapshot",
  );
  expect(
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    }),
  ).toEqual({ success: true });
  expect(snapshot).not.toHaveBeenCalled();
  const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
  expect(request).not.toHaveProperty("comments");
  expect(request.body).toBe(
    `**No issues found** in ${source.headSha}\n\n1 of 3 changed files was not fully reviewed.\n\n<sub>Not a merge approval. Tests were not run. [Gitdog](https://gitdog.dev)</sub>\n\n<!-- gitdog-pr-review:${f.actionId} -->`,
  );
  expect(
    (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
  ).toMatchObject({ reviewId: 77, published: true });
});
describe("approval", () => {
  const ownApproval = {
    id: 5,
    state: "APPROVED",
    body: "earlier",
    commit_id: "c".repeat(40),
    html_url: "https://github.com/owner/repo/pull/12#pullrequestreview-5",
    user: { type: "Bot", login: "gitdogbot[bot]" },
  };
  async function github(
    threads: Array<{ isResolved: boolean }>,
    graphql: {
      failed?: boolean;
      more?: boolean;
      dismissFails?: boolean;
      errors?: boolean;
      author?: string;
      reviews?: unknown[];
      // The author's permission, or null when GitHub cannot be asked.
      permission?: string | null;
    } = {},
  ) {
    const helpers = await import("../../../convex/github/helpers");
    return vi
      .mocked(helpers.fetchGitHubAppJsonWithRetry)
      .mockImplementation(async (url) => {
        if (url.endsWith("/permission")) {
          if (graphql.permission === null)
            throw new Error("Permission unavailable");
          return { permission: graphql.permission ?? "write" } as never;
        }
        if (url.endsWith("/graphql") && graphql.failed)
          throw new Error("GraphQL unavailable");
        if (url.includes("/dismissals") && graphql.dismissFails)
          throw new Error("Dismissal refused");
        if (url.endsWith("/graphql"))
          return {
            ...(graphql.errors ? { errors: [{ message: "partial" }] } : {}),
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: graphql.more === true },
                    nodes: threads.map((t) => ({
                      ...t,
                      comments: {
                        nodes: [
                          { author: { login: graphql.author ?? "gitdogbot" } },
                        ],
                      },
                    })),
                  },
                },
              },
            },
          } as never;
        if (url.includes("/reviews?"))
          return [ownApproval, ...(graphql.reviews ?? [])] as never;
        return {} as never;
      });
  }
  it("lists a reviewer's unaddressed request instead of approving", async () => {
    const f = await publicationFixture(true, 0, [
      {
        author: "maintainer",
        request: "Release the audio session when playback ends naturally.",
      },
    ]);
    // With approval required, a review that says something waits for it.
    expect((await f.t.run((ctx) => ctx.db.get(f.actionId)))?.status).toBe(
      "pending_approval",
    );
    await github([]);
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: true,
    });
    const posted = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(posted.event).toBe("COMMENT");
    expect(posted.body).toContain("**Not yet addressed from the discussion**");
    expect(posted.body).toContain(
      "- maintainer: Release the audio session when playback ends naturally.",
    );
  });
  it("does not approve over a thread someone else left open", async () => {
    const f = await publicationFixture(true, 0);
    await github([{ isResolved: false }], { author: "maintainer" });
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
      "COMMENT",
    );
  });
  it.each([
    [["CHANGES_REQUESTED"], "COMMENT"],
    [["CHANGES_REQUESTED", "COMMENTED"], "COMMENT"],
    [["CHANGES_REQUESTED", "APPROVED"], "APPROVE"],
    [["CHANGES_REQUESTED", "DISMISSED"], "APPROVE"],
  ])(
    "after a maintainer's reviews %j, a clean review posts %s",
    async (states, event) => {
      const f = await publicationFixture(true, 0);
      await github([], {
        reviews: states.map((state, i) => ({
          id: 100 + i,
          state,
          body: "",
          commit_id: "c".repeat(40),
          html_url: "https://github.com/owner/repo/pull/12",
          user: { type: "User", login: "maintainer" },
        })),
      });
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: false,
      });
      expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
        event,
      );
    },
  );
  it("approves a fully covered review with nothing found", async () => {
    const f = await publicationFixture(true, 0);
    const calls = await github([{ isResolved: true }]);
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.event).toBe("APPROVE");
    expect(request.body).toContain("Approved because no issues were found");
    expect(calls.mock.calls.some(([url]) => url.includes("/dismissals"))).toBe(
      false,
    );
  });
  it.each([
    ["an earlier Gitdog thread is unresolved", [{ isResolved: false }], {}],
    ["the thread read fails", [], { failed: true }],
    ["the threads do not fit one page", [], { more: true }],
    ["GitHub reports errors with the threads", [], { errors: true }],
  ] as const)("only comments when %s", async (_case, threads, graphql) => {
    const f = await publicationFixture(true, 0);
    const calls = await github([...threads], graphql);
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: false,
      }),
    ).toEqual({ success: true });
    expect(calls.mock.calls.some(([url]) => url.endsWith("/graphql"))).toBe(
      true,
    );
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
      "COMMENT",
    );
  });
  it("only comments when the PR head moved past the reviewed commit", async () => {
    const f = await publicationFixture(true, 0);
    const calls = await github([]);
    const answer = calls.getMockImplementation()!;
    calls.mockImplementation(async (url, ...rest) =>
      url.includes("/compare/")
        ? ({ status: "ahead" } as never)
        : answer(url, ...rest),
    );
    f.live.mockResolvedValue({
      ...f.pullRequest,
      head: { sha: "d".repeat(40) },
    });
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string)).toMatchObject({
      event: "COMMENT",
      commit_id: source.headSha,
    });
  });
  it.each(["OWNER", "MEMBER", "COLLABORATOR"])(
    "approves a clean review of a pull request by a repository %s",
    async (author_association) => {
      const f = await publicationFixture(true, 0);
      await github([]);
      f.live.mockResolvedValue({ ...f.pullRequest, author_association });
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: false,
      });
      expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
        "APPROVE",
      );
    },
  );
  it.each([
    ["MEMBER", "read"],
    ["COLLABORATOR", "none"],
    ["MEMBER", null],
  ])(
    "only comments for a %s author whose push access reads %j",
    async (author_association, permission) => {
      const f = await publicationFixture(true, 0);
      const calls = await github([], { permission });
      f.live.mockResolvedValue({ ...f.pullRequest, author_association });
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: false,
      });
      expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
        "COMMENT",
      );
      expect(
        calls.mock.calls.some(([url]) =>
          url.endsWith("/collaborators/author/permission"),
        ),
      ).toBe(true);
    },
  );
  it.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", ""])(
    "only comments on a clean review of a pull request by an author GitHub calls %j",
    async (author_association) => {
      const f = await publicationFixture(true, 0);
      const calls = await github([]);
      f.live.mockResolvedValue({ ...f.pullRequest, author_association });
      expect(
        await f.t.action(internal.pullRequests.internalAction.publish, {
          actionId: f.actionId,
          manual: false,
        }),
      ).toEqual({ success: true });
      const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
      expect(request.event).toBe("COMMENT");
      expect(request.body).toContain("**No issues found**");
      expect(request.body).toContain("Not a merge approval");
      expect(request.body).not.toContain("Approved");
      // No approval is tracked, and the thread read it would need is skipped.
      expect(
        (await f.t.run((ctx) => ctx.db.query("tickets").first()))
          ?.pullRequestApprovedSha,
      ).toBeUndefined();
      expect(calls.mock.calls.some(([url]) => url.endsWith("/graphql"))).toBe(
        false,
      );
    },
  );
  it("does not approve when the author stops being trusted before the post", async () => {
    const f = await publicationFixture(true, 0);
    await github([]);
    f.live
      .mockResolvedValueOnce(f.pullRequest)
      .mockResolvedValue({ ...f.pullRequest, author_association: "NONE" });
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
      "COMMENT",
    );
  });
  // The first review posted findings as threads; they were resolved and an
  // unrelated line was pushed. Only a trusted author's follow-up approves.
  it.each([
    ["CONTRIBUTOR", "COMMENT"],
    ["COLLABORATOR", "APPROVE"],
  ])(
    "posts a clean follow-up after resolved findings for a %s author as %s",
    async (author_association, event) => {
      const f = await publicationFixture();
      await f.t.run((ctx) =>
        ctx.db.patch(f.actionId, {
          status: "completed",
          executionResult: { published: true, inlineFindings: true },
          proposedChanges: {
            source,
            mergeBaseSha: source.baseSha,
            findings,
            changedFiles: 1,
            uncoveredFiles: 0,
            coverageComplete: true,
            excludedPaths: [],
          },
        }),
      );
      const next = { ...source, headSha: "e".repeat(40) };
      const actionId = (await f.request(next))!;
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId,
        source: next,
        findings: [],
        excludedPaths: [],
        filesRead: ["head:README.md"],
        coverage: { changedFiles: 1, uncoveredFiles: 0, since: source.headSha },
      });
      await github([{ isResolved: true }]);
      f.live.mockResolvedValue({
        ...f.pullRequest,
        head: { sha: next.headSha },
        author_association,
      });
      f.fetch.mockClear();
      f.fetch.mockResolvedValue(
        Response.json({
          id: 78,
          commit_id: next.headSha,
          body: `<!-- gitdog-pr-review:${actionId} -->`,
          html_url:
            "https://github.com/owner/repo/pull/12#pullrequestreview-78",
        }),
      );
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId,
        manual: false,
      });
      expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
        event,
      );
    },
  );
  it("posts a comment when GitHub refuses the approval", async () => {
    const f = await publicationFixture(true, 0);
    await github([]);
    const posted = f.fetch.getMockImplementation()!;
    f.fetch
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockImplementation(posted);
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: false,
      }),
    ).toEqual({ success: true });
    const [first, second] = f.fetch.mock.calls.map(
      (call) => JSON.parse(call[1]!.body as string) as Record<string, string>,
    );
    expect(first.event).toBe("APPROVE");
    expect(second.event).toBe("COMMENT");
    expect(second.body).toContain("Not a merge approval");
  });
  it("withdraws its approval once a newer commit is pushed", async () => {
    const f = await publicationFixture(true, 0);
    await github([]);
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    const ticket = () =>
      f.t.run(async (ctx) => ctx.db.query("tickets").first());
    expect((await ticket())?.pullRequestApprovedSha).toBe(source.headSha);
    // The same commit observed again keeps the approval.
    await f.observe();
    expect((await ticket())?.pullRequestApprovedSha).toBe(source.headSha);
    const calls = await github([]);
    const headSha = "e".repeat(40);
    vi.spyOn(pullRequestGitHub, "getPullRequest").mockResolvedValue({
      ...(await pullRequestGitHub.getPullRequest({} as never, 12)),
      head: { sha: headSha },
    });
    await f.observe({ ...source, headSha });
    await drainScheduledFunctions(f.t);
    // Forgotten only once the dismissal ran.
    expect((await ticket())?.pullRequestApprovedSha).toBeUndefined();
    const dismissal = calls.mock.calls.find(([url]) =>
      url.endsWith("/pulls/12/reviews/5/dismissals"),
    );
    expect(JSON.stringify(dismissal)).toContain("review to review them.");
  });
  describe("when a newer commit is pushed to a pull request Gitdog no longer reviews", () => {
    async function approved() {
      const f = await publicationFixture(true, 0);
      await github([]);
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: false,
      });
      const ticket = async () =>
        (await f.t.run((ctx) => ctx.db.query("tickets").first()))!;
      expect((await ticket()).pullRequestApprovedSha).toBe(source.headSha);
      const push = async (headSha = "e".repeat(40)) => {
        const live = await pullRequestGitHub.getPullRequest({} as never, 12);
        vi.spyOn(pullRequestGitHub, "getPullRequest").mockResolvedValue({
          ...live,
          head: { sha: headSha },
        });
        // The access check itself, instead of the fixture's stand-in.
        vi.mocked(
          repositoryIdentity.resolveVerifiedRepositoryAccess,
        ).mockImplementation(async (_ctx, _id, options) => {
          const repository = (await f.t.run((ctx) =>
            ctx.db.get(f.repositoryId),
          ))!;
          if (!repository.isActive && !options?.allowPaused)
            throw new Error("Repository installation access is not active");
          return {
            repository,
            installation: {} as never,
            githubRepositoryId: 123,
            githubRepo: "owner/repo",
            owner: "owner",
            repo: "repo",
            token: "fixture-token",
          };
        });
        const calls = await github([], {
          reviews: [{ ...ownApproval, id: 6, commit_id: source.headSha }],
        });
        calls.mockClear();
        f.statusComments.add.mockClear();
        await handlePullRequestEvent(
          {
            runQuery: (query: never, args: never) => f.t.query(query, args),
            scheduler: {
              runAfter: (_delay: number, action: never, args: never) =>
                f.t.action(action, args),
            },
          } as never,
          {
            action: "synchronize",
            repository: { id: 123 },
            installation: { id: 42 },
            pull_request: { number: 12 },
          },
        );
        await drainScheduledFunctions(f.t);
        const dismissals = calls.mock.calls.filter(([url]) =>
          url.endsWith("/reviews/6/dismissals"),
        );
        // A review command would be ignored here, so none is suggested.
        expect(JSON.stringify(dismissals)).not.toContain("Comment @");
        return dismissals.length;
      };
      return { ...f, ticket, push };
    }
    type Approved = Awaited<ReturnType<typeof approved>>;
    const states: Array<[string, (f: Approved) => Promise<void>]> = [
      [
        "the repository is paused",
        (f) =>
          f.t.run((ctx) => ctx.db.patch(f.repositoryId, { isActive: false })),
      ],
      [
        "reviews are off",
        (f) =>
          f.t.run((ctx) =>
            ctx.db.patch(f.repositoryId, {
              settings: { ...settings, pullRequestReviewsEnabled: false },
            }),
          ),
      ],
      [
        "its ticket was deleted",
        async (f) => {
          const { _id } = await f.ticket();
          await f.t.run((ctx) => ctx.db.patch(_id, { deletedAt: 1 }));
        },
      ],
    ];
    it.each(states)("withdraws only the approval when %s", async (_, set) => {
      const f = await approved();
      await set(f);
      const before = await f.ticket();
      const reviews = await f.t.run((ctx) =>
        ctx.db.query("ticketActions").collect(),
      );
      expect(await f.push()).toBe(1);
      const { pullRequestApprovedSha, ...rest } = await f.ticket();
      expect(pullRequestApprovedSha).toBeUndefined();
      expect(before).toMatchObject(rest);
      expect(
        await f.t.run((ctx) => ctx.db.query("ticketActions").collect()),
      ).toEqual(reviews);
      expect(f.statusComments.add).not.toHaveBeenCalled();
    });
    it.each(states)(
      "keeps an approval of the current commit when %s",
      async (_, set) => {
        const f = await approved();
        await set(f);
        expect(await f.push(source.headSha)).toBe(0);
        expect((await f.ticket()).pullRequestApprovedSha).toBe(source.headSha);
      },
    );
  });
  it("only comments after a push was dropped during the review", async () => {
    const f = await publicationFixture(true, 0);
    await github([]);
    await f.t.run(async (ctx) => {
      const ticket = (await ctx.db.query("tickets").first())!;
      await ctx.db.patch(ticket._id, { pullRequestDroppedAt: 1 });
    });
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
      "COMMENT",
    );
  });
  it("does not withdraw an approval when only the thread read fails", async () => {
    const f = await publicationFixture(true, 0);
    const calls = await github([], { failed: true });
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(calls.mock.calls.some(([url]) => url.includes("/dismissals"))).toBe(
      false,
    );
  });
  it("dismisses earlier approvals when an already posted review had findings", async () => {
    const f = await publicationFixture();
    const calls = await github([]);
    const answer = calls.getMockImplementation()!;
    calls.mockImplementation(async (url, ...rest) =>
      url.includes("/reviews?")
        ? ([
            {
              id: 9,
              state: "COMMENTED",
              body: `<!-- gitdog-pr-review:${f.actionId} -->`,
              commit_id: source.headSha,
              html_url:
                "https://github.com/owner/repo/pull/12#pullrequestreview-9",
              user: { type: "Bot", login: "gitdogbot[bot]" },
            },
            ownApproval,
          ] as never)
        : answer(url, ...rest),
    );
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      }),
    ).toEqual({ success: true });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(
      calls.mock.calls.some(([url]) => url.endsWith("/reviews/5/dismissals")),
    ).toBe(true);
  });
  it.each([
    [0, "approved"],
    [1, "completed"],
  ])(
    "offers a no-change follow-up for approval only when everything was reviewed (first review left %i files)",
    async (uncovered, status) => {
      const f = await fixture();
      const first = (await f.observe())!;
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId: first,
        source,
        findings: [],
        excludedPaths: uncovered ? ["binary.png"] : [],
        filesRead: [],
        coverage: { changedFiles: 2, uncoveredFiles: uncovered },
      });
      await f.t.run((ctx) =>
        ctx.db.patch(first, {
          status: "completed",
          executionResult: { published: true },
        }),
      );
      const next = { ...source, headSha: "e".repeat(40) };
      const second = (await f.request(next))!;
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId: second,
        source: next,
        findings: [],
        excludedPaths: [],
        filesRead: [],
        coverage: { changedFiles: 0, uncoveredFiles: 0, since: source.headSha },
      });
      const action = await f.t.run((ctx) => ctx.db.get(second));
      expect(action?.status).toBe(status);
      if (status === "approved")
        expect(action?.proposedChanges?.suggestedResponse).toContain(
          `No pull request changes since ${source.headSha}.`,
        );
    },
  );
  it("does not approve a review that had nothing to review", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings: [],
      excludedPaths: [],
      filesRead: [],
      // A pull request that only deletes files.
      coverage: { changedFiles: 0, uncoveredFiles: 0 },
    });
    expect(
      (await f.t.run((ctx) => ctx.db.get(actionId)))?.proposedChanges
        ?.coverageComplete,
    ).toBe(false);
  });
  it("records how many findings a single review left out", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      findingCount: 10,
      excludedPaths: [],
      filesRead: [],
      coverage: { changedFiles: 1, uncoveredFiles: 0 },
    });
    const proposal = (await f.t.run((ctx) => ctx.db.get(actionId)))
      ?.proposedChanges;
    expect(proposal?.findingCount).toBe(10);
    expect(proposal?.suggestedResponse).toContain(
      "Showing the 1 highest-priority findings out of 10.",
    );
  });
  it("builds a follow-up on the review of the commit it started from", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    const ticketId = (await f.t.run((ctx) => ctx.db.get(first)))!.ticketId;
    await f.t.run((ctx) => ctx.db.delete(first));
    const finished = (headSha: string, coverageComplete: boolean) =>
      f.t.run((ctx) =>
        ctx.db.insert("ticketActions", {
          ticketId,
          actionType: "review",
          status: "completed",
          proposalVersion: 1,
          chatHistory: [],
          createdAt: Date.now(),
          executionResult: { published: true, inlineFindings: true },
          proposedChanges: {
            source: { ...source, headSha },
            mergeBaseSha: source.baseSha,
            findings: [],
            uncoveredFiles: coverageComplete ? 0 : 1,
            changedFiles: 1,
            excludedPaths: [],
            coverageComplete,
          },
        }),
      );
    await finished(source.headSha, true);
    vi.advanceTimersByTime(1000);
    // A newer, incomplete review of another commit must not be the base.
    await finished("c".repeat(40), false);
    const next = { ...source, headSha: "e".repeat(40) };
    const followUp = (await f.request(next))!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId: followUp,
      source: next,
      findings: [],
      excludedPaths: [],
      filesRead: [],
      coverage: { changedFiles: 1, uncoveredFiles: 0, since: source.headSha },
    });
    expect(
      (await f.t.run((ctx) => ctx.db.get(followUp)))?.proposedChanges
        ?.coverageComplete,
    ).toBe(true);
  });
  it("remembers an approval whose post outcome is unclear", async () => {
    const f = await publicationFixture(true, 0);
    await github([]);
    f.fetch.mockRejectedValue(new TypeError("network interruption"));
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(
      (await f.t.run((ctx) => ctx.db.query("tickets").first()))
        ?.pullRequestApprovedSha,
    ).toBe(source.headSha);
  });
  it("keeps an approval of the current head and retries a failed withdrawal", async () => {
    const f = await publicationFixture(true, 0);
    const calls = await github([]);
    const answer = calls.getMockImplementation()!;
    const current = { ...ownApproval, id: 6, commit_id: source.headSha };
    calls.mockImplementation(async (url, ...rest) =>
      url.includes("/reviews?")
        ? ([ownApproval, current] as never)
        : answer(url, ...rest),
    );
    const ticketId = (await f.t.run((ctx) => ctx.db.query("tickets").first()))!
      ._id;
    const withdraw = () =>
      f.t.action(internal.pullRequests.internalAction.dismissStaleApproval, {
        repositoryId: f.repositoryId,
        number: 12,
        ticketId,
        staleSha: "c".repeat(40),
      });
    await f.t.run(async (ctx) => {
      // Only the withdrawal is under test, not the review's own post.
      await ctx.db.patch(f.actionId, { status: "completed" });
      await ctx.db.patch(ticketId, { pullRequestApprovedSha: "c".repeat(40) });
    });
    f.live.mockRejectedValueOnce(new Error("GitHub unavailable"));
    await withdraw();
    expect(
      (await f.t.run((ctx) => ctx.db.get(ticketId)))?.pullRequestApprovedSha,
    ).toBe("c".repeat(40));
    // Tried again without waiting for another push.
    await drainScheduledFunctions(f.t);
    const dismissed = calls.mock.calls
      .map(([url]) => url)
      .filter((url) => url.includes("/dismissals"));
    expect(dismissed).toEqual([
      "https://api.github.com/repos/owner/repo/pulls/12/reviews/5/dismissals",
    ]);
    expect(
      (await f.t.run((ctx) => ctx.db.get(ticketId)))?.pullRequestApprovedSha,
    ).toBeUndefined();
  });
  it("keeps an approval newer than the review that found issues", async () => {
    const f = await publicationFixture();
    const calls = await github([]);
    const answer = calls.getMockImplementation()!;
    calls.mockImplementation(async (url, ...rest) =>
      url.includes("/reviews?")
        ? ([{ ...ownApproval, id: 500 }] as never)
        : answer(url, ...rest),
    );
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: true,
    });
    expect(calls.mock.calls.some(([url]) => url.includes("/dismissals"))).toBe(
      false,
    );
  });
  async function noChangeFollowUp(removedFiles?: number) {
    const f = await publicationFixture(true, 0);
    await f.t.run((ctx) =>
      ctx.db.patch(f.actionId, {
        status: "completed",
        executionResult: { published: true, inlineFindings: true },
      }),
    );
    const next = { ...source, headSha: "e".repeat(40) };
    const actionId = (await f.request(next))!;
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source: next,
      findings: [],
      excludedPaths: [],
      filesRead: [],
      coverage: {
        changedFiles: 0,
        uncoveredFiles: 0,
        since: source.headSha,
        ...(removedFiles ? { removedFiles } : {}),
      },
    });
    const live = await f.live.getMockImplementation()!(
      {} as never,
      12 as never,
    );
    f.live.mockResolvedValue({ ...live, head: { sha: next.headSha } } as never);
    const publish = () =>
      f.t.action(internal.pullRequests.internalAction.publish, {
        actionId,
        manual: false,
      });
    return { ...f, actionId, next, publish };
  }
  it("approves again after a push that changed nothing in the PR diff", async () => {
    const f = await noChangeFollowUp();
    await github([]);
    f.fetch.mockClear();
    f.fetch.mockResolvedValue(
      Response.json({
        id: 78,
        commit_id: f.next.headSha,
        body: `<!-- gitdog-pr-review:${f.actionId} -->`,
        html_url: "https://github.com/owner/repo/pull/12#pullrequestreview-78",
      }),
    );
    expect(await f.publish()).toEqual({ success: true });
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.event).toBe("APPROVE");
    expect(request.body).toContain(
      `No pull request changes since ${source.headSha}.`,
    );
  });
  it("posts nothing for a no-change follow-up that cannot approve", async () => {
    const f = await noChangeFollowUp();
    await github([{ isResolved: false }]);
    f.fetch.mockClear();
    expect(await f.publish()).toEqual({ success: true });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
    ).toEqual({ published: false, reason: "no_new_changes" });
  });
  it("posts nothing for a no-change follow-up of an untrusted author", async () => {
    const f = await noChangeFollowUp();
    await github([]);
    f.live.mockResolvedValue({
      ...f.pullRequest,
      head: { sha: f.next.headSha },
      author_association: "CONTRIBUTOR",
    });
    f.fetch.mockClear();
    expect(await f.publish()).toEqual({ success: true });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
    ).toEqual({ published: false, reason: "no_new_changes" });
  });
  it("does not approve again after a push that only deleted files", async () => {
    const f = await noChangeFollowUp(1);
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
    ).toEqual({ published: false, reason: "no_new_changes" });
  });
  it("keeps tracking an approval GitHub refused to dismiss after a push", async () => {
    const f = await publicationFixture(true, 0);
    const calls = await github([], { dismissFails: true });
    const ticketId = (await f.t.run((ctx) => ctx.db.query("tickets").first()))!
      ._id;
    await f.t.run(async (ctx) => {
      // Only the withdrawal is under test, not the review's own post.
      await ctx.db.patch(f.actionId, { status: "completed" });
      await ctx.db.patch(ticketId, { pullRequestApprovedSha: "c".repeat(40) });
    });
    await f.t.action(
      internal.pullRequests.internalAction.dismissStaleApproval,
      {
        repositoryId: f.repositoryId,
        number: 12,
        ticketId,
        staleSha: "c".repeat(40),
      },
    );
    await drainScheduledFunctions(f.t);
    expect(
      calls.mock.calls.filter(([url]) => url.includes("/dismissals")),
    ).toHaveLength(4);
    expect(
      (await f.t.run((ctx) => ctx.db.get(ticketId)))?.pullRequestApprovedSha,
    ).toBe("c".repeat(40));
  });
  it("keeps tracking an approval while a review may still post it", async () => {
    const f = await publicationFixture(true, 0);
    const ticketId = (await f.t.run((ctx) => ctx.db.query("tickets").first()))!
      ._id;
    await f.t.run(async (ctx) => {
      await ctx.db.patch(ticketId, { pullRequestApprovedSha: source.headSha });
      await ctx.db.patch(f.actionId, { executionClaimedAt: 1 });
    });
    await f.t.mutation(internal.pullRequests.internalMutation.forgetApproval, {
      ticketId,
      staleSha: source.headSha,
    });
    expect(
      (await f.t.run((ctx) => ctx.db.get(ticketId)))?.pullRequestApprovedSha,
    ).toBe(source.headSha);
  });
  it("keeps a server error as an outcome that needs inspection", async () => {
    const f = await publicationFixture();
    await github([]);
    f.fetch.mockResolvedValue(new Response(null, { status: 502 }));
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: true,
    });
    const action = await f.t.run((ctx) => ctx.db.get(f.actionId));
    expect(action?.errorMessage).toContain("requires inspection");
    expect(action?.reviewFailureKind).toBe("publication_unconfirmed");
  });
  it("records a review GitHub refused as not published, so it can be retried", async () => {
    const f = await publicationFixture();
    await github([]);
    f.fetch.mockResolvedValue(new Response(null, { status: 403 }));
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: true,
    });
    expect((await f.t.run((ctx) => ctx.db.get(f.actionId)))?.errorMessage).toBe(
      "GitHub did not accept the review; no review was published",
    );
  });
  it("records a pull request closed after the claim as cancelled", async () => {
    const f = await publicationFixture();
    await github([]);
    const live = await f.live.getMockImplementation()!(
      {} as never,
      12 as never,
    );
    // The read before the claim still sees the reviewed head.
    f.live.mockResolvedValueOnce(live as never).mockResolvedValue({
      ...live,
      state: "closed",
    } as never);
    f.fetch.mockClear();
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: true,
    });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionClaimedAt,
    ).toBeDefined();
    expect(await f.t.run((ctx) => ctx.db.get(f.actionId))).toMatchObject({
      status: "failed",
      reviewCancelled: true,
    });
  });
  it("records an earlier approval GitHub refused to dismiss", async () => {
    const f = await publicationFixture();
    await github([], { dismissFails: true });
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      }),
    ).toEqual({ success: true });
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
    ).toMatchObject({ published: true, keptApprovals: [5] });
  });
  it("only comments when a changed file was not fully reviewed", async () => {
    const f = await publicationFixture(true, 1);
    await github([]);
    await f.t.action(internal.pullRequests.internalAction.publish, {
      actionId: f.actionId,
      manual: false,
    });
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
      "COMMENT",
    );
  });
  it("dismisses an earlier Gitdog approval when a review has findings", async () => {
    const f = await publicationFixture();
    const calls = await github([]);
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      }),
    ).toEqual({ success: true });
    expect(JSON.parse(f.fetch.mock.calls[0][1]!.body as string).event).toBe(
      "COMMENT",
    );
    const dismissal = calls.mock.calls.find(([url]) =>
      url.endsWith("/pulls/12/reviews/5/dismissals"),
    );
    expect(dismissal?.[3]).toMatchObject({ method: "PUT" });
    // Every finding became a thread, so a later review may approve.
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
    ).toMatchObject({ inlineFindings: true });
  });
  it.each([
    [1, [false, false], undefined],
    [0, [true, true], undefined],
    // Findings of the first review that never became threads.
    [0, [true, false], false],
    [0, [true, true], true],
  ])(
    "carries coverage into a follow-up when the first review left %i files (inline findings: %s)",
    async (uncovered, expected, inlineFindings) => {
      const f = await fixture();
      const first = (await f.observe())!;
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId: first,
        source,
        findings: [],
        excludedPaths: uncovered ? ["binary.png"] : [],
        filesRead: [],
        coverage: { changedFiles: 2, uncoveredFiles: uncovered },
      });
      await f.t.run(async (ctx) => {
        const proposal = (await ctx.db.get(first))!.proposedChanges;
        await ctx.db.patch(first, {
          status: "completed",
          executionResult: {
            published: true,
            ...(inlineFindings === undefined ? {} : { inlineFindings }),
          },
          ...(inlineFindings === undefined
            ? {}
            : { proposedChanges: { ...proposal, findingCount: 2 } }),
        });
      });
      const next = { ...source, headSha: "e".repeat(40) };
      const second = (await f.request(next))!;
      await f.t.mutation(internal.pullRequests.internalMutation.propose, {
        actionId: second,
        source: next,
        findings: [],
        excludedPaths: [],
        filesRead: [],
        coverage: { changedFiles: 1, uncoveredFiles: 0, since: source.headSha },
      });
      const proposals = await f.t.run(async (ctx) => [
        (await ctx.db.get(first))?.proposedChanges?.coverageComplete,
        (await ctx.db.get(second))?.proposedChanges?.coverageComplete,
      ]);
      expect(proposals).toEqual(expected);
    },
  );
});
describe("batched publication", () => {
  async function batchedPublication() {
    const f = await publicationFixture();
    // Turn the saved review into a batched one whose evidence also quotes a
    // changed file that has no finding of its own.
    await f.t.run(async (ctx) => {
      const action = (await ctx.db.get(f.actionId))!;
      const [finding] = action.proposedChanges.findings;
      await ctx.db.patch(f.actionId, {
        proposedChanges: {
          ...action.proposedChanges,
          batchCount: 4,
          findingCount: 1,
          changedFiles: 70,
          uncoveredFiles: 0,
          findings: [
            {
              ...finding,
              evidence: [
                ...finding.evidence,
                {
                  path: "src/large.ts",
                  ref: "head",
                  quote: "const large = true;",
                },
              ],
            },
          ],
        },
      });
    });
    const github = await import("../../../convex/pullRequests/github");
    const snapshot = vi.spyOn(github, "snapshot");
    vi.spyOn(github, "readReviewFile").mockImplementation(async (_a, path) =>
      path === "src/large.ts"
        ? "const large = true;"
        : "function find(key) {\n return cache.get('constant');\n}",
    );
    return { ...f, snapshot };
  }
  it("re-reads the diff of every changed file its evidence cites", async () => {
    const f = await batchedPublication();
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      }),
    ).toEqual({ success: true });
    const options = f.snapshot.mock.calls[0][2] as {
      findingPaths: Set<string>;
    };
    expect([...options.findingPaths].sort()).toEqual([
      "src/large.ts",
      "src/main.ts",
    ]);
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.comments).toHaveLength(1);
  });
  it("re-reads each quoted file the way its review group saw it", async () => {
    const github = await import("../../../convex/pullRequests/github");
    for (const windowed of [false, true, undefined]) {
      const f = await batchedPublication();
      await f.t.run(async (ctx) => {
        const action = (await ctx.db.get(f.actionId))!;
        const proposal = action.proposedChanges;
        await ctx.db.patch(f.actionId, {
          proposedChanges: {
            ...proposal,
            findings: proposal.findings.map(
              (finding: { evidence: object[] }) => ({
                ...finding,
                evidence: finding.evidence.map((e) => ({ ...e, windowed })),
              }),
            ),
          },
        });
      });
      const read = vi.mocked(github.readReviewFile);
      read.mockClear();
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      });
      const changed = read.mock.calls.find(
        ([, path]) => path === "src/main.ts",
      )?.[3];
      // A group that read the file whole quotes the whole file; evidence
      // saved before the flag existed keeps the earlier rule.
      if (windowed === false) expect(changed).toBeUndefined();
      else expect(changed).toMatchObject({ filename: "src/main.ts" });
      vi.restoreAllMocks();
    }
  });
  it("checks findings that saw one file differently against their own reads", async () => {
    const f = await batchedPublication();
    const github = await import("../../../convex/pullRequests/github");
    await f.t.run(async (ctx) => {
      const action = (await ctx.db.get(f.actionId))!;
      const [first] = action.proposedChanges.findings;
      const tag = (windowed: boolean) =>
        first.evidence
          .filter((e: { path: string }) => e.path === "src/main.ts")
          .map((e: object) => ({ ...e, windowed }));
      await ctx.db.patch(f.actionId, {
        proposedChanges: {
          ...action.proposedChanges,
          findingCount: 2,
          findings: [
            { ...first, evidence: tag(true) },
            {
              ...first,
              title: "Keep the requested key in the second group",
              suggestion: undefined,
              evidence: tag(false),
            },
          ],
        },
      });
    });
    const read = vi.mocked(github.readReviewFile);
    read.mockClear();
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      }),
    ).toEqual({ success: true });
    const views = read.mock.calls
      .filter(([, path]) => path === "src/main.ts")
      .map((call) => call[3] !== undefined);
    expect(views.sort()).toEqual([false, true]);
  });
  it("falls back to one body when GitHub rejects an inline comment", async () => {
    const f = await batchedPublication();
    await f.t.run(async (ctx) => {
      const action = (await ctx.db.get(f.actionId))!;
      await ctx.db.patch(f.actionId, {
        proposedChanges: {
          ...action.proposedChanges,
          openRequests: [{ author: "hyochan", request: "Add a cache test." }],
        },
      });
    });
    f.fetch.mockResolvedValueOnce(new Response("{}", { status: 422 }));
    expect(
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      }),
    ).toEqual({ success: true });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    const retry = JSON.parse(f.fetch.mock.calls[1][1]!.body as string);
    expect(retry).not.toHaveProperty("comments");
    expect(retry.body).toContain("`src/main.ts:2`");
    expect(retry.body).toContain("Add a cache test.");
    expect(retry.body).toContain(`<!-- gitdog-pr-review:${f.actionId} -->`);
    // Findings in one body have no threads to resolve.
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.executionResult,
    ).toMatchObject({ inlineFindings: false });
  });
});
it("still posts on the reviewed commit after a newer push", async () => {
  const f = await publicationFixture();
  const helpers = await import("../../../convex/github/helpers");
  vi.mocked(helpers.fetchGitHubAppJsonWithRetry).mockImplementation(
    async (url) =>
      (url.includes("/compare/") ? { status: "ahead" } : []) as never,
  );
  f.live.mockResolvedValue({
    id: 1,
    number: 12,
    state: "open",
    draft: false,
    title: source.title,
    body: source.body,
    user: { login: "author" },
    head: { sha: "d".repeat(40) },
    base: { sha: source.baseSha, repo: { id: 123 } },
    changed_files: 1,
  });
  expect(
    (
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      })
    ).success,
  ).toBe(true);
  const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
  expect(request.commit_id).toBe(source.headSha);
});
it("does not retry an ambiguous GitHub POST", async () => {
  const f = await publicationFixture();
  f.fetch.mockRejectedValue(new TypeError("network interruption"));
  expect(
    (
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      })
    ).success,
  ).toBe(false);
  expect(
    (
      await f.t.action(internal.pullRequests.internalAction.publish, {
        actionId: f.actionId,
        manual: true,
      })
    ).success,
  ).toBe(false);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(
    (await f.t.run((ctx) => ctx.db.get(f.actionId)))?.errorMessage,
  ).toContain("requires inspection");
});

it("reviews an unposted superseded proposal again when its PR is reopened", async () => {
  const f = await fixture();
  const first = await f.observe();
  await f.observe(source, false);
  const second = await f.observe();
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
});

describe("explicit verification of failed reviews", () => {
  async function failedFixture() {
    const f = await fixture();
    const failedId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.finish, {
      actionId: failedId,
      stage: "generation",
      error: "Original generation failed",
    });
    await f.observe(source, false);
    const expectedObservedAt = await f.t.run(async (ctx) => {
      const action = await ctx.db.get(failedId);
      return (await ctx.db.get(action!.ticketId))!.pullRequestObservedAt;
    });
    const queue = () =>
      f.t.mutation(internal.pullRequests.internalMutation.queueVerification, {
        actionId: failedId,
        requestedByUserId: f.userId,
        source,
        observedAt: Date.now(),
        expectedObservedAt,
        author: "author",
        open: false,
      });
    return { ...f, failedId, queue, expectedObservedAt };
  }
  it("does not enqueue a bot recheck through the internal mutation", async () => {
    const f = await failedFixture();
    await expect(
      f.t.mutation(internal.pullRequests.internalMutation.queueVerification, {
        actionId: f.failedId,
        requestedByUserId: f.userId,
        source,
        observedAt: Date.now(),
        expectedObservedAt: f.expectedObservedAt,
        author: "dependabot[bot]",
        open: false,
      }),
    ).rejects.toThrow("current access or settings");
    expect(
      await f.t.run((ctx) => ctx.db.query("ticketActions").take(2)),
    ).toHaveLength(1);
  });
  it("deduplicates an overlapping recheck after the first request updates observation time", async () => {
    const f = await failedFixture();
    const args = {
      actionId: f.failedId,
      requestedByUserId: f.userId,
      source,
      observedAt: (f.expectedObservedAt ?? 0) + 1,
      expectedObservedAt: f.expectedObservedAt,
      author: "author",
      open: false,
    };
    const first = await f.t.mutation(
      internal.pullRequests.internalMutation.queueVerification,
      args,
    );
    expect(
      await f.t.mutation(
        internal.pullRequests.internalMutation.queueVerification,
        args,
      ),
    ).toBe(first);
  });
  it("refreshes a stale source atomically from the authoritative recheck", async () => {
    const f = await failedFixture();
    const latest = {
      ...source,
      headSha: "c".repeat(40),
      title: "Latest title",
    };
    const actionId = await f.t.mutation(
      internal.pullRequests.internalMutation.queueVerification,
      {
        actionId: f.failedId,
        requestedByUserId: f.userId,
        source: latest,
        observedAt: Date.now(),
        expectedObservedAt: f.expectedObservedAt,
        author: "author",
        open: false,
      },
    );
    const row = await f.t.run((ctx) => ctx.db.get(actionId));
    expect(row?.proposedChanges?.source).toEqual(latest);
    expect(await f.t.run((ctx) => ctx.db.get(row!.ticketId))).toMatchObject({
      pullRequestHeadSha: latest.headSha,
      githubTitle: latest.title,
      status: "closed",
    });
  });
  it("does not let verification-only history block a normal review after reopening", async () => {
    const f = await failedFixture();
    await f.t.run((ctx) =>
      ctx.db.patch(f.failedId, {
        errorMessage:
          "Pull request changed or closed; this review is superseded",
      }),
    );
    const verificationId = await f.queue();
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId: verificationId,
      source,
      findings: [],
      excludedPaths: [],
      filesRead: ["head:src/main.ts"],
    });
    const reopened = await f.observe(source, true);
    expect(reopened).toBeTruthy();
    expect(reopened).not.toBe(verificationId);
    expect(await f.t.run((ctx) => ctx.db.get(reopened!))).not.toHaveProperty(
      "reviewVerificationOnly",
    );
  });
  it("creates one new verification and preserves closed ticket and failed history", async () => {
    const f = await failedFixture();
    const before = await f.t.run((ctx) => ctx.db.get(f.failedId));
    const actionId = await f.queue();
    expect(actionId).not.toBe(f.failedId);
    expect(await f.queue()).toBe(actionId);
    expect(await f.t.run((ctx) => ctx.db.get(f.failedId))).toEqual(before);
    const row = await f.t.run((ctx) => ctx.db.get(actionId));
    expect(row).toMatchObject({
      status: "pending",
      reviewVerificationOnly: true,
      reviewRecheckOfActionId: f.failedId,
      requestedByUserId: f.userId,
    });
    expect(await f.t.run((ctx) => ctx.db.get(row!.ticketId))).toMatchObject({
      status: "closed",
    });
    await f.observe(source, false);
    expect(await f.t.run((ctx) => ctx.db.get(actionId))).toMatchObject({
      status: "pending",
    });
  });
  it("completes findings without ever publishing, even with automatic approval configured", async () => {
    const f = await failedFixture();
    await f.t.run((ctx) =>
      ctx.db.patch(f.repositoryId, {
        settings: { ...settings, requireApprovalForPullRequests: false },
      }),
    );
    const actionId = await f.queue();
    await f.t.mutation(internal.pullRequests.internalMutation.propose, {
      actionId,
      source,
      findings,
      excludedPaths: [],
      filesRead: ["head:src/main.ts"],
    });
    expect(await f.t.run((ctx) => ctx.db.get(actionId))).toMatchObject({
      status: "completed",
      executionResult: { published: false, reason: "verification_only" },
    });
    for (const manual of [true, false]) {
      await f.t.run((ctx) =>
        ctx.db.patch(actionId, {
          status: manual ? "pending_approval" : "approved",
        }),
      );
      expect(
        await f.t.mutation(internal.pullRequests.internalMutation.claim, {
          actionId,
          manual,
        }),
      ).toBe(false);
      expect(
        await f.t.action(internal.pullRequests.internalAction.publish, {
          actionId,
          manual,
        }),
      ).toMatchObject({ success: false });
    }
  });
  it("rejects another owner, revoked installation, opt-out and stale observations", async () => {
    const f = await failedFixture();
    const stranger = await f.t.run((ctx) => ctx.db.insert("users", {}));
    await expect(
      f.t.mutation(internal.pullRequests.internalMutation.queueVerification, {
        actionId: f.failedId,
        requestedByUserId: stranger,
        source,
        observedAt: Date.now(),
        expectedObservedAt: f.expectedObservedAt,
        author: "author",
        open: false,
      }),
    ).rejects.toThrow();
    await expect(
      f.t.mutation(internal.pullRequests.internalMutation.queueVerification, {
        actionId: f.failedId,
        requestedByUserId: f.userId,
        source,
        observedAt: Date.now(),
        expectedObservedAt: (f.expectedObservedAt ?? 0) - 1,
        author: "author",
        open: false,
      }),
    ).rejects.toThrow("newer");
    await f.t.run((ctx) =>
      ctx.db.patch(f.repositoryId, {
        settings: { ...settings, pullRequestReviewsEnabled: false },
      }),
    );
    await expect(f.queue()).rejects.toThrow("settings");
    await f.t.run((ctx) =>
      ctx.db.patch(f.repositoryId, { settings, githubAccessRevokedAt: 1 }),
    );
    await expect(f.queue()).rejects.toThrow("access");
  });
  it("rejects unauthenticated and foreign public requests before any GitHub access", async () => {
    const f = await failedFixture();
    const access = vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    );
    await expect(
      f.t.action(api.pullRequests.action.recheck, { actionId: f.failedId }),
    ).rejects.toThrow("authenticated");
    const stranger = await f.t.run((ctx) => ctx.db.insert("users", {}));
    await expect(
      (await asUser(f.t, stranger)).action(api.pullRequests.action.recheck, {
        actionId: f.failedId,
      }),
    ).rejects.toThrow("authorized");
    expect(access).not.toHaveBeenCalled();
  });
  it("generates a real evidence-backed result on a closed PR without publication", async () => {
    const f = await failedFixture();
    const github = await import("../../../convex/pullRequests/github");
    const billing = await import("../../../convex/_ai/chatBilling");
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      repository,
      installation: {} as never,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      owner: "owner",
      repo: "repo",
      token: "fixture-token",
    });
    vi.spyOn(github, "getPullRequest").mockResolvedValue({
      id: 1,
      number: 12,
      state: "closed",
      draft: false,
      title: source.title,
      body: source.body,
      user: { login: "author" },
      head: { sha: source.headSha },
      base: { sha: source.baseSha, repo: { id: 123 } },
      changed_files: 1,
    });
    const snapshot = vi.spyOn(github, "snapshot").mockResolvedValue({
      headSha: source.headSha,
      baseSha: source.baseSha,
      recoveredPatches: new Map(),
      changedFiles: 1,
      files: [
        {
          filename: "src/main.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-old\n+new",
        },
      ],
    });
    vi.spyOn(github, "treePaths").mockResolvedValue([]);
    vi.spyOn(github, "readReviewFile").mockResolvedValue(
      "new implementation source",
    );
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        content: "",
        finishReason: "tool_use",
        toolUse: [
          {
            id: "read",
            name: "read_file",
            input: { path: "src/main.ts", ref: "head" },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '{"findings":[]}',
        finishReason: "stop",
      });
    vi.spyOn(billing, "createMeteredProvider").mockReturnValue({
      name: "fixture",
      providerId: "openai",
      modelId: "fixture",
      chat,
    });
    const actionId = await f.queue();
    await f.t.action(internal.pullRequests.internalAction.generate, {
      actionId,
    });
    expect(snapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: "closed" }),
    );
    expect(chat).toHaveBeenCalledTimes(2);
    expect(await f.t.run((ctx) => ctx.db.get(actionId))).toMatchObject({
      status: "completed",
      proposedChanges: { findings: [], filesRead: ["head:src/main.ts"] },
      executionResult: { published: false, reason: "verification_only" },
    });
  });
});

describe("batched PR reviews", () => {
  const ASKED_AGAIN = /\/(retry|openai)$/;
  // Holds are in quota tokens, so they scale with the model weight.
  const BATCH = reviewBatchTokenEstimate();
  const tokens = (n: number) => n.toLocaleString("en-US");
  async function batchFixture(
    failedPage?: number | number[],
    largeFiles = 0,
    purchasedTokens = 10_000_000,
    largeIndexes: number[] = [],
    fileCount = 61,
    pageFailure: () => Error = () => new Error("Fixture model failure"),
    // Whether a group asked again, by a retry or on the fallback model,
    // fails again, as a recurring failure does.
    retryFails = true,
  ) {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const now = new Date(Date.now());
      await ctx.db.insert("subscriptions", {
        userId: f.userId,
        plan: "free",
        status: "active",
        includedTokens: getFreeIncludedTokens(Date.now()),
        purchasedTokens,
        serviceFeeRate: PRICING.PLATFORM_FEE_FREE,
        periodStart: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        periodEnd: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
        createdAt: now.getTime(),
        updatedAt: now.getTime(),
      });
    });
    const github = await import("../../../convex/pullRequests/github");
    const billing = await import("../../../convex/_ai/chatBilling");
    await f.t.run((ctx) =>
      ctx.db.patch(f.repositoryId, {
        settings: { ...settings, requireApprovalForPullRequests: false },
      }),
    );
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      repository,
      installation: {} as never,
      owner: "owner",
      repo: "repo",
      githubRepo: "owner/repo",
      githubRepositoryId: 123,
      token: "fixture-token",
    });
    const files = Array.from({ length: fileCount }, (_, index) => ({
      filename: `src/file-${index + 1}.ts`,
      status: index >= 16 && index < 32 ? "removed" : "modified",
      additions: 1,
      deletions: 1,
      patch:
        "@@ -2 +2 @@\n- return cache.get(key);\n+ return cache.get('constant');" +
        (index < largeFiles || largeIndexes.includes(index)
          ? `\n ${"x".repeat(60_000)}`
          : ""),
    }));
    const live = {
      id: 1,
      number: 12,
      state: "open",
      draft: false,
      title: source.title,
      body: source.body,
      user: { login: "author" },
      head: { sha: source.headSha },
      base: { sha: source.baseSha, repo: { id: 123 } },
      changed_files: files.length,
    };
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockImplementation(
      async (url) => {
        const { pathname } = new URL(url);
        if (pathname.includes(`/compare/${source.baseSha}...`))
          return {
            merge_base_commit: { sha: source.baseSha },
            files,
          } as never;
        if (pathname.includes(`/compare/${source.headSha}...`))
          return {
            status: "ahead",
            files: [{ filename: "src/file-1.ts" }, { filename: "README.md" }],
          } as never;
        if (pathname.includes("/compare/"))
          return { merge_base_commit: { sha: source.baseSha } } as never;
        if (pathname.endsWith("/pulls/12/reviews")) return [] as never;
        if (pathname.endsWith("/pulls/12")) return live as never;
        throw new Error(`Unexpected fixture request: ${pathname}`);
      },
    );
    vi.spyOn(github, "treePaths").mockResolvedValue(
      files.map((f) => f.filename),
    );
    vi.spyOn(github, "readReviewFile").mockResolvedValue(
      "function find(key) {\n return cache.get('constant');\n}",
    );
    const batches: string[] = [];
    // The provider each billing key ran on.
    const routes = new Map<string, string>();
    vi.spyOn(billing, "createMeteredProvider").mockImplementation(
      (_ctx, args) => {
        batches.push(args.generationKey);
        routes.set(args.generationKey, args.provider.providerId ?? "");
        const batch = args.generationKey.includes("/batch/");
        // A group asked again bills under its own key ending in "/retry",
        // or "/openai" on the fallback model.
        const askedAgain = ASKED_AGAIN.test(args.generationKey);
        const parts = args.generationKey.replace(ASKED_AGAIN, "").split("/");
        const page = batch ? Number(parts.at(-2)) : 0;
        const group = Number(parts.at(-1));
        const path = batch
          ? files[(page - 1) * 16 + group - 1].filename
          : "src/file-1.ts";
        const candidate = {
          ...findings[0],
          path,
          evidence: [{ ...findings[0].evidence[0], path }],
          suggestion: {
            startLine: 2,
            original: " return cache.get('constant');",
            replacement: " return cache.get(key);",
          },
        };
        return {
          name: "fixture",
          providerId: args.generationKey.endsWith("/openai")
            ? "openai"
            : "anthropic",
          modelId: "fixture",
          chat: async (_messages, options) => {
            const failing =
              page === failedPage ||
              failedPage === -1 ||
              (Array.isArray(failedPage) && failedPage.includes(page));
            // Unless told otherwise, a retried group fails again.
            if (failing && (retryFails || !askedAgain)) throw pageFailure();
            return {
              content: JSON.stringify(
                options?.billingLabel === "pr-review/critique"
                  ? { retainedFindingIds: ["F1"] }
                  : { findings: page === 3 ? [] : [candidate] },
              ),
              finishReason: "stop",
            };
          },
        };
      },
    );
    const actionId = (await f.observe())!;
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: 87,
        commit_id: source.headSha,
        body: `<!-- gitdog-pr-review:${actionId} -->`,
      }),
    );
    return {
      ...f,
      actionId,
      fetch,
      batches,
      routes,
      live,
      files,
      generate: (page?: number, group?: number) =>
        f.t.action(internal.pullRequests.internalAction.generate, {
          actionId,
          page,
          group,
        }),
      publish: () =>
        f.t.action(internal.pullRequests.internalAction.publish, {
          actionId,
          manual: false,
        }),
      getAction: () => f.t.run((ctx) => ctx.db.get(actionId)),
    };
  }

  it.each([
    [false, 0],
    [true, 1],
  ])(
    "stays quiet within a day of an automatic failure unless requested (requested %s)",
    async (requested, posts) => {
      const f = await batchFixture();
      await f.t.run(async (ctx) => {
        const action = (await ctx.db.get(f.actionId))!;
        await ctx.db.patch(action.ticketId, {
          pullRequestLimitNoticeAt: Date.now(),
        });
        if (requested)
          await ctx.db.patch(f.actionId, { reviewRequested: true });
      });
      await f.generate();
      expect(f.statusComments.add).toHaveBeenCalledTimes(posts);
    },
  );
  it("reads replies to Gitdog's findings for a batch group's files only", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    await f.generate();
    const calls = f.statusComments.findingReplies.mock.calls;
    expect(calls).toHaveLength(1);
    const paths = calls[0][4];
    expect(paths.size).toBeGreaterThan(0);
    expect(paths.size).toBeLessThan(61);
    // A batch group reads no discussion.
    expect(f.statusComments.discussion).not.toHaveBeenCalled();
  });
  it("hands the replies it read to the review", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    const review = vi.spyOn(reviewWorkflow, "reviewWithContext");
    const replies = [
      {
        path: "src/file-1.ts",
        finding: "Adding this method breaks existing resolvers",
        replies: [{ author: "owner", text: "Won't fix" }],
      },
    ];
    f.statusComments.findingReplies.mockResolvedValueOnce(replies);
    await f.generate();
    expect(review.mock.calls[0][0].findingReplies).toEqual(replies);
  });
  it("shows a group the lessons of other pull requests about its files", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    const review = vi.spyOn(reviewWorkflow, "reviewWithContext");
    const { lessonKey } = await import("../../../convex/pullRequests/lessons");
    const lesson = (path: string, number: number, answer: string) => ({
      repositoryId: f.repositoryId,
      content: `File: ${path}\nGitdog reported: "Finding ${number}"\nMaintainers answered: owner: ${answer}`,
      source: `github-review:owner/repo#${number}`,
      idempotencyKey: lessonKey(path, `Finding ${number}`),
      sourceType: "correction" as const,
      isTrusted: true,
      embeddingDataProvenance: "private_user_input" as const,
      createdAt: number,
    });
    const decline = lesson(
      "src/file-1.ts",
      1,
      "By design, the caller checks it.",
    );
    const fixes = [2, 3, 4].map((n) =>
      lesson("src/file-2.ts", n, `Fixed in abc12${n}4.`),
    );
    await f.t.run(async (ctx) => {
      for (const row of [decline, ...fixes])
        await ctx.db.insert("repoLearnings", row);
      // This pull request's own replies are read as replies, not lessons.
      await ctx.db.insert("repoLearnings", lesson("src/file-1.ts", 12, "x"));
      // A file of the same name elsewhere is another file.
      await ctx.db.insert("repoLearnings", lesson("lib/file-1.ts", 8, "y"));
    });
    await f.generate();
    // Each file's newest first: newer fixes elsewhere do not hide the
    // decline.
    expect(review.mock.calls[0][0].repositoryLessons).toEqual([
      decline.content,
      fixes[2].content,
      fixes[1].content,
    ]);
  });
  it("reviews without replies when none could be read", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    f.statusComments.findingReplies.mockResolvedValueOnce(undefined);
    await f.generate();
    expect(f.batches).toHaveLength(1);
    expect((await f.getAction())?.status).not.toBe("failed");
  });
  it("shows a reviewing comment once, when the review starts", async () => {
    const f = await batchFixture();
    await f.generate();
    expect(f.statusComments.add).toHaveBeenCalledTimes(1);
    expect(f.statusComments.add.mock.calls[0][3]).toContain("**Reviewing**");
    expect((await f.getAction())?.statusCommentId).toBe(901);
    await f.generate(2);
    expect(f.statusComments.add).toHaveBeenCalledTimes(1);
  });
  it("records what each review run covered, proposed and kept", async () => {
    const f = await batchFixture();
    await f.generate();
    const records = () =>
      f.t.run((ctx) =>
        ctx.db
          .query("reviewRecords")
          .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
          .collect(),
      );
    const [record] = await records();
    expect(record).toMatchObject({
      kind: "full",
      outcome: "proposed",
      // The provider that answered, as the metered route reports it.
      providerId: "anthropic",
      modelId: "fixture",
      page: 1,
      group: 0,
      keySource: "gitdog",
      changedFiles: 16,
      inspectedFiles: 16,
      uncoveredFiles: 0,
      steps: 2,
      candidates: 2,
      discarded: 0,
      findings: 1,
      openRequests: 0,
    });
    expect(record.trace?.at(-1)).toEqual({
      step: "pr-review/critique",
      kept: ["Keep the requested key"],
      discarded: [],
    });
    // The trace is cleared after its retention window; the counts stay.
    vi.setSystemTime(record.traceExpiresAt! + 1);
    await f.t.mutation(
      internal.pullRequests.internalMutation.trimReviewTraces,
      {},
    );
    const [trimmed] = await records();
    expect(trimmed).not.toHaveProperty("trace");
    expect(trimmed).not.toHaveProperty("traceExpiresAt");
    expect(trimmed).toMatchObject({ findings: 1, candidates: 2 });
  });
  it("combines findings from a 61-file PR into one review body after all batches finish", async () => {
    const f = await batchFixture();
    await f.generate();
    await f.generate();
    await f.generate(2);
    await f.generate(2);
    await f.generate(3);
    expect(await f.getAction()).toMatchObject({
      status: "pending",
      reviewBatch: { page: 4 },
    });
    expect(f.fetch).not.toHaveBeenCalled();
    await f.t.mutation(internal.pullRequests.internalMutation.expire, {
      actionId: f.actionId,
      page: 3,
    });
    await drainScheduledFunctions(f.t);
    expect(await f.getAction()).toMatchObject({
      status: "completed",
      executionResult: { published: true, reviewId: 87 },
      proposedChanges: {
        batchCount: 4,
        findings: [{ path: "src/file-1.ts" }, { path: "src/file-49.ts" }].map(
          (finding) => expect.objectContaining(finding),
        ),
        excludedPaths: expect.arrayContaining([
          "src/file-17.ts",
          "src/file-32.ts",
        ]),
      },
    });
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual([
      "1/1",
      "3/1",
      "4/1",
    ]);
    expect(await f.getAction()).not.toHaveProperty("reviewQuotaHold");
    expect(await f.publish()).toMatchObject({ success: false });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request).toMatchObject({
      event: "COMMENT",
      commit_id: source.headSha,
    });
    // Batched findings are posted inline under a short summary.
    expect(
      request.comments.map((c: { path: string; line: number }) => [
        c.path,
        c.line,
      ]),
    ).toEqual([
      ["src/file-1.ts", 2],
      ["src/file-49.ts", 2],
    ]);
    expect(JSON.stringify(request.comments)).toContain(
      "return cache.get(key);",
    );
    expect(request.body).toContain("**2 potential issues**");
    expect(request.body).not.toContain("were not fully reviewed");
    expect(request.body).toContain(`<!-- gitdog-pr-review:${f.actionId} -->`);
    // Approvers still preview every finding.
    expect((await f.getAction())?.proposedChanges?.suggestedResponse).toContain(
      "src/file-49.ts:2",
    );
    expect(
      await f.observe({ ...source, body: "Edit only the description" }),
    ).toBeNull();
  });

  it("holds batches at the weight of the models that serve reviews now", async () => {
    vi.setSystemTime(CLAUDE_API_ENDS_AT);
    const f = await batchFixture(undefined, 2, 10_000_000, [], 3);
    await f.generate();
    // Only the fallback model, at weight 1, serves once the Claude route ends.
    expect((await f.getAction())?.reviewQuotaHold).toBe(2 * 100_000);
  });
  it("reviews a 3-file PR over the diff budget in batches and publishes one review", async () => {
    const f = await batchFixture(undefined, 2, 10_000_000, [], 3);
    await f.generate();
    expect(await f.getAction()).toMatchObject({
      status: "pending",
      reviewBatch: { page: 1, group: 1, claimed: false },
      reviewQuotaHold: 2 * BATCH,
    });
    await f.generate(1, 1);
    await drainScheduledFunctions(f.t);
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual([
      "1/1",
      "1/2",
      "1/3",
    ]);
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true, reviewId: 87 },
      proposedChanges: { batchCount: 3, changedFiles: 3 },
    });
    expect(action).not.toHaveProperty("reviewQuotaHold");
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.comments.map((c: { path: string }) => c.path)).toEqual([
      "src/file-1.ts",
      "src/file-2.ts",
      "src/file-3.ts",
    ]);
  });

  it("publishes a single-batch review when one oversized diff is left out", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 3);
    f.files[2].patch += `\n ${"x".repeat(110_000)}`;
    await f.generate();
    await drainScheduledFunctions(f.t);
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual(["1/1"]);
    expect(await f.getAction()).toMatchObject({
      status: "completed",
      executionResult: { published: true, reviewId: 87 },
      proposedChanges: {
        batchCount: 1,
        excludedPaths: expect.arrayContaining(["src/file-3.ts"]),
      },
    });
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.comments.map((c: { path: string }) => c.path)).toEqual([
      "src/file-1.ts",
    ]);
    expect(request.body).toContain(
      "1 of 3 changed files was not fully reviewed.",
    );
  });

  it("reviews each diff group of a large page in its own action", async () => {
    const f = await batchFixture(undefined, 2);
    await f.generate();
    expect(await f.getAction()).toMatchObject({
      status: "pending",
      reviewBatch: { page: 1, group: 1, claimed: false },
      // Two groups left on this page plus three pages for the other 45 files.
      reviewQuotaHold: 5 * BATCH,
    });
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual(["1/1"]);
    await f.generate(1, 1);
    await f.generate(1, 1);
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual([
      "1/1",
      "1/2",
    ]);
    expect(await f.getAction()).toMatchObject({
      status: "pending",
      reviewBatch: { page: 1, group: 2 },
    });
    await f.t.mutation(internal.pullRequests.internalMutation.expire, {
      actionId: f.actionId,
      page: 1,
      group: 1,
    });
    expect((await f.getAction())?.status).toBe("pending");
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("runs every batch on the owner's own key without a quota hold", async () => {
    const previousKey = process.env.BYOK_ENCRYPTION_KEY;
    process.env.BYOK_ENCRYPTION_KEY = btoa("k".repeat(32));
    try {
      const f = await batchFixture(undefined, 2, 0, [], 3);
      const apiKey = `sk-proj-${"b".repeat(40)}`;
      await f.t.mutation(internal.providerApiKeys.internalMutation.upsert, {
        userId: f.userId,
        provider: "openai",
        ...(await encryptProviderKey(f.userId, "openai", apiKey)),
        last4: apiKey.slice(-4),
      });
      await f.generate();
      expect(await f.getAction()).toMatchObject({
        status: "pending",
        reviewBatch: { page: 1, group: 1, claimed: false },
      });
      expect(await f.getAction()).not.toHaveProperty("reviewQuotaHold");
      await f.generate(1, 1);
      await drainScheduledFunctions(f.t);
      expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual([
        "1/1",
        "1/2",
        "1/3",
      ]);
      const billing = await import("../../../convex/_ai/chatBilling");
      expect(
        vi
          .mocked(billing.createMeteredProvider)
          .mock.calls.every(([, args]) => args.provider.keySource === "user"),
      ).toBe(true);
      const action = await f.getAction();
      expect(action).toMatchObject({
        status: "completed",
        executionResult: { published: true, reviewId: 87 },
      });
      expect(action).not.toHaveProperty("reviewQuotaUserId");
    } finally {
      if (previousKey === undefined) delete process.env.BYOK_ENCRYPTION_KEY;
      else process.env.BYOK_ENCRYPTION_KEY = previousKey;
    }
  });

  it("refuses a batched review the remaining tokens cannot cover before any model call", async () => {
    const f = await batchFixture(undefined, 0, 0);
    await f.generate();
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "failed",
      errorMessage:
        "Not enough tokens remain for this pull request review. No review was published.",
      reviewFailureKind: "token_limit",
    });
    expect(action?.reviewFailureDetails).toContain("Stage · Token quota check");
    expect(action?.reviewFailureDetails).toContain(
      `at least 4 more review batches, estimated at ${tokens(4 * BATCH)} tokens; 100,000 tokens remain.`,
    );
    expect(f.batches).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
    // The pull request is told that the review limit was reached.
    const scheduled = await f.t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(
      scheduled.filter((job) => job.name.includes("settleStatusComment")),
    ).toHaveLength(1);
  });

  it("reports an interrupted quota check without blaming review evidence", async () => {
    const f = await batchFixture();
    vi.spyOn(
      subscriptionQueries,
      "checkAccountTokenAllowance",
    ).mockRejectedValue(new Error("Transient database failure"));
    await f.generate();
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "failed",
      errorMessage:
        "The token balance could not be verified for this pull request review. No review was published.",
      reviewFailureKind: "balance_unverified",
      reviewFailureDetails:
        "Stage · Token quota check (review batch 1)\nReason · The token quota check did not complete, so the review did not start.",
    });
    expect(action).not.toHaveProperty("reviewQuotaHold");
    expect(f.batches).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("keeps the repository document out of the quota reservation", () => {
    const source = readFileSync(
      join(process.cwd(), "convex/pullRequests/internalMutation.ts"),
      "utf8",
    );
    const reservation = source.slice(
      source.indexOf("async function checkBatchQuota"),
      source.indexOf("export const propose"),
    );
    // Indexing patches the repository faster than the usage read finishes,
    // so reading it here fails the reservation on every retry.
    expect(reservation).toContain("ticket.userId");
    expect(reservation).not.toMatch(
      /\.get\([^)]*repositoryId|"repositories"|\brepo\b/,
    );
  });

  it("holds the expected tokens and shrinks the hold as batches finish", async () => {
    const f = await batchFixture();
    await f.generate();
    expect(await f.getAction()).toMatchObject({
      reviewQuotaUserId: f.userId,
      reviewQuotaHold: 3 * BATCH,
      reviewBatch: { page: 2 },
    });
    await f.generate(2);
    expect((await f.getAction())?.reviewQuotaHold).toBe(2 * BATCH);
  });

  it.each([
    ["pending", true],
    ["failed", false],
  ] as const)(
    "accounts for a %s batched review that holds tokens",
    async (status, refused) => {
      const f = await batchFixture(undefined, 0, 4 * BATCH);
      const ticketId = (await f.getAction())!.ticketId;
      const holderId = await f.t.run((ctx) =>
        ctx.db.insert("ticketActions", {
          ticketId,
          actionType: "review",
          status,
          proposalVersion: 1,
          // Another pull request's review holding tokens for the same account.
          proposedChanges: { source: { ...source, headSha: "d".repeat(40) } },
          chatHistory: [],
          createdAt: 1,
          reviewQuotaUserId: f.userId,
          reviewQuotaHold: 4 * BATCH,
        }),
      );
      await f.generate();
      const action = await f.getAction();
      if (refused) {
        expect(action?.status).toBe("failed");
        expect(action?.reviewFailureDetails).toContain(
          `100,000 tokens remain after ${tokens(4 * BATCH)} held by other reviews in progress.`,
        );
        expect(f.batches).toEqual([]);
      } else {
        expect(action).toMatchObject({
          status: "pending",
          reviewBatch: { page: 2 },
        });
        // A hold left behind by an ended action is released, not counted.
        expect(await f.t.run((ctx) => ctx.db.get(holderId))).not.toHaveProperty(
          "reviewQuotaHold",
        );
      }
    },
  );

  it("reserves for the first page's real groups before any model call", async () => {
    const f = await batchFixture(undefined, 2, 3 * BATCH);
    await f.generate();
    const action = await f.getAction();
    expect(action?.status).toBe("failed");
    expect(action?.reviewFailureDetails).toContain(
      `at least 6 more review batches, estimated at ${tokens(6 * BATCH)} tokens; ${tokens(3 * BATCH + 100_000)} tokens remain.`,
    );
    expect(f.batches).toEqual([]);
  });

  it("stops before spending more when a later page needs more than the hold", async () => {
    const f = await batchFixture(
      undefined,
      0,
      4 * BATCH - 100_000,
      [32, 33, 34],
    );
    await f.generate();
    const ticketId = (await f.getAction())!.ticketId;
    await f.t.run((ctx) =>
      ctx.db.insert("ticketActions", {
        ticketId,
        actionType: "review",
        status: "pending",
        proposalVersion: 1,
        proposedChanges: { source: { ...source, headSha: "d".repeat(40) } },
        chatHistory: [],
        createdAt: 1,
        reviewQuotaUserId: f.userId,
        reviewQuotaHold: 2 * BATCH,
      }),
    );
    await f.generate(2);
    await f.generate(3);
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "failed",
      errorMessage:
        "Not enough tokens remain for this pull request review. No review was published.",
      reviewFailureKind: "token_limit",
    });
    expect(action?.reviewFailureDetails).toContain(
      "Stage · Token quota check (review batch 3)",
    );
    expect(action).not.toHaveProperty("reviewQuotaHold");
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual([
      "1/1",
      "3/1",
    ]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("finishes a batched review when only the description changes between batches", async () => {
    const f = await batchFixture();
    await f.generate();
    f.live.body = "Edited between batches";
    await f.observe({ ...source, body: "Edited between batches" });
    expect(await f.getAction()).toMatchObject({
      status: "pending",
      reviewBatch: { page: 2 },
    });
    await f.generate(2);
    expect(await f.getAction()).toMatchObject({ reviewBatch: { page: 3 } });
  });

  it("fails without posting when a page splits differently between its groups", async () => {
    const f = await batchFixture(undefined, 2);
    await f.generate();
    expect(await f.getAction()).toMatchObject({
      reviewBatch: { page: 1, group: 1 },
    });
    f.files[2].patch = f.files[0].patch;
    await f.generate(1, 1);
    const action = await f.getAction();
    expect(action?.status).toBe("failed");
    expect(action?.reviewBatch).toBeUndefined();
    expect(f.batches.map((key) => key.split("/batch/")[1])).toEqual(["1/1"]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("fails when no changed file was inspected even though guides were read", async () => {
    const f = await batchFixture();
    const github = await import("../../../convex/pullRequests/github");
    const { ReviewContextLimitError } =
      await import("../../../convex/pullRequests/errors");
    vi.spyOn(github, "treePaths").mockResolvedValue([
      ...f.files.map((file) => file.filename),
      "README.md",
    ]);
    vi.spyOn(github, "readReviewFile").mockImplementation(
      async (_access, path) => {
        if (path === "README.md") return "Repository guidance.";
        throw new ReviewContextLimitError();
      },
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    const action = await f.getAction();
    expect(action?.status).toBe("failed");
    expect(action?.reviewFailureKind).toBe("unreadable");
    expect(action?.reviewBatch).toBeUndefined();
    expect(action?.reviewFailureDetails).toContain("review batch 4");
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it("offers a retry when every batch failed on files it could read", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    // Two large diffs, one of them a deletion, batch 32 files. Only the
    // first page has code to review, and the model fails on both its groups.
    const f = await batchFixture(
      -1,
      1,
      10_000_000,
      [16],
      32,
      () => new ChatProviderRequestError("Unreadable output", "billed"),
    );
    for (const [page, group] of [
      [undefined, undefined],
      [1, 1],
      [2, undefined],
      [2, 1],
    ])
      await f.generate(page, group);
    const action = await f.getAction();
    expect(action?.status).toBe("failed");
    expect(action?.errorMessage).toContain(
      "finished without inspecting a changed file",
    );
    expect(action?.reviewFailureKind).toBeUndefined();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("drops a push that lands while a review runs and finishes on its commit", async () => {
    const f = await batchFixture();
    await f.generate();
    expect(await f.getAction()).toMatchObject({ reviewBatch: { page: 2 } });
    const next = { ...source, headSha: "c".repeat(40) };
    f.live.head = { sha: next.headSha };
    // The push is dropped: no new review, and the running one is kept.
    expect(await f.observe(next)).toBeNull();
    expect(
      await f.t.run((ctx) => ctx.db.query("ticketActions").collect()),
    ).toHaveLength(1);
    for (const page of [2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    expect(await f.getAction()).toMatchObject({
      status: "completed",
      executionResult: { published: true },
    });
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.commit_id).toBe(source.headSha);
    // Once it ended, the PR was observed again: the dropped head is now the
    // PR's head, and a command reviews it from the commit just reviewed.
    expect(
      await f.t.run((ctx) => ctx.db.query("ticketActions").collect()),
    ).toHaveLength(1);
    expect(
      (await f.t.run((ctx) => ctx.db.query("tickets").first()))
        ?.pullRequestHeadSha,
    ).toBe(next.headSha);
    await f.request(next);
    const actions = await f.t.run((ctx) =>
      ctx.db.query("ticketActions").collect(),
    );
    expect(actions).toHaveLength(2);
    expect(actions[1]).toMatchObject({
      proposedChanges: { source: { headSha: next.headSha } },
      reviewSince: { headSha: source.headSha },
    });
  });

  it("posts a finished review although a push lands before its post claims it", async () => {
    const f = await batchFixture();
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    expect(await f.getAction()).toMatchObject({ status: "approved" });
    const next = { ...source, headSha: "c".repeat(40) };
    f.live.head = { sha: next.headSha };
    expect(await f.observe(next)).toBeNull();
    await drainScheduledFunctions(f.t);
    expect(await f.getAction()).toMatchObject({
      status: "completed",
      executionResult: { published: true },
    });
    // The next review builds on the posted one instead of starting over.
    const nextId = (await f.request(next))!;
    expect((await f.t.run((ctx) => ctx.db.get(nextId)))?.reviewSince).toEqual({
      headSha: source.headSha,
      mergeBaseSha: source.baseSha,
    });
  });
  it("reviews only the files a later push changed", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    await f.generate();
    await f.generate(2);
    await f.generate(3);
    await f.generate(4);
    await drainScheduledFunctions(f.t);
    expect((await f.getAction())?.executionResult).toMatchObject({
      published: true,
    });
    const next = { ...source, headSha: "e".repeat(40) };
    f.live.head = { sha: next.headSha };
    const nextId = (await f.request(next))!;
    expect(await f.t.run((ctx) => ctx.db.get(nextId))).toMatchObject({
      reviewSince: { headSha: source.headSha, mergeBaseSha: source.baseSha },
    });
    expect(
      (await f.t.run((ctx) => ctx.db.get(nextId)))?.reviewSince,
    ).not.toHaveProperty("uncoveredPaths");
    f.batches.length = 0;
    f.fetch.mockResolvedValue(
      Response.json({
        id: 88,
        commit_id: next.headSha,
        body: `<!-- gitdog-pr-review:${nextId} -->`,
      }),
    );
    await f.t.action(internal.pullRequests.internalAction.generate, {
      actionId: nextId,
    });
    await drainScheduledFunctions(f.t);
    // One single review of the changed PR file, not 61 files in batches.
    expect(f.batches).toEqual([`pr/${nextId}/${next.headSha}`]);
    const action = await f.t.run((ctx) => ctx.db.get(nextId));
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true, reviewId: 88 },
      proposedChanges: {
        changedFiles: 1,
        reviewedSince: source.headSha,
        findings: [expect.objectContaining({ path: "src/file-1.ts" })],
      },
    });
    const request = JSON.parse(f.fetch.mock.calls.at(-1)![1]!.body as string);
    expect(request.body).toContain(
      `Reviewed the 1 file changed since ${source.headSha}.`,
    );
    expect(request.comments).toHaveLength(1);
  });

  it("does not resend files a legacy follow-up record carried", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    const next = { ...source, headSha: "e".repeat(40) };
    f.live.head = { sha: next.headSha };
    const nextId = (await f.request(next))!;
    await f.t.run((ctx) =>
      ctx.db.patch(nextId, {
        reviewSince: {
          headSha: source.headSha,
          mergeBaseSha: source.baseSha,
          uncoveredPaths: ["src/file-40.ts", "src/file-41.ts"],
        },
      }),
    );
    f.batches.length = 0;
    await f.t.action(internal.pullRequests.internalAction.generate, {
      actionId: nextId,
    });
    expect(f.batches).toEqual([`pr/${nextId}/${next.headSha}`]);
    // The carried files are not sent with the one file the push changed.
    expect(
      (await f.t.run((ctx) => ctx.db.get(nextId)))?.proposedChanges,
    ).toMatchObject({ changedFiles: 1, reviewedSince: source.headSha });
  });

  async function followUp(
    changed: Set<string> | null,
    previous: Set<string> | null = null,
  ) {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    const github = await import("../../../convex/pullRequests/github");
    vi.spyOn(github, "changedSince").mockResolvedValue(
      changed && { paths: changed, mergeBaseSha: source.baseSha, previous },
    );
    const next = { ...source, headSha: "e".repeat(40) };
    f.live.head = { sha: next.headSha };
    const nextId = (await f.request(next))!;
    f.batches.length = 0;
    f.fetch.mockClear();
    await f.t.action(internal.pullRequests.internalAction.generate, {
      actionId: nextId,
    });
    return { ...f, nextId, next };
  }
  async function largeFollowUp(changedIndexes: number[], grow: number[]) {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    // The push grows files past what one review can carry.
    for (const index of grow)
      f.files[index].patch += `\n ${"x".repeat(60_000)}`;
    const changed = new Set(changedIndexes.map((i) => f.files[i].filename));
    const github = await import("../../../convex/pullRequests/github");
    vi.spyOn(github, "changedSince").mockResolvedValue({
      paths: new Set([...changed, "docs/only-on-main.md"]),
      mergeBaseSha: source.baseSha,
      previous: changed,
    });
    const next = { ...source, headSha: "e".repeat(40) };
    f.live.head = { sha: next.headSha };
    const nextId = (await f.request(next))!;
    f.batches.length = 0;
    f.fetch.mockResolvedValue(
      Response.json({
        id: 89,
        commit_id: next.headSha,
        body: `<!-- gitdog-pr-review:${nextId} -->`,
      }),
    );
    await f.t.action(internal.pullRequests.internalAction.generate, {
      actionId: nextId,
    });
    const getNext = () => f.t.run((ctx) => ctx.db.get(nextId));
    return { ...f, next, nextId, getNext };
  }
  it("batches only the changed files when they do not fit one review", async () => {
    // 20 changed files over two pages, two of them past one review's budget.
    const indexes = [...Array.from({ length: 18 }, (_, i) => i), 40, 41];
    const f = await largeFollowUp(indexes, [40, 41]);
    // The first batch keeps the scope to the PR files it covers.
    const first = await f.getNext();
    expect(first?.reviewBatch?.result).toMatchObject({
      changedFiles: 20,
      scope: { since: source.headSha, removedFiles: 0 },
    });
    expect([...first!.reviewBatch!.result!.scope!.paths].sort()).toEqual(
      indexes.map((i) => f.files[i].filename).sort(),
    );
    await drainScheduledFunctions(f.t);
    // Batches of the 20 changed files over two pages, not 61 over four.
    const pages = new Set(
      f.batches.map((key) => key.split("/batch/")[1].split("/")[0]),
    );
    expect(pages).toEqual(new Set(["1", "2"]));
    const action = await f.getNext();
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true, reviewId: 89 },
      proposedChanges: {
        changedFiles: 20,
        reviewedSince: source.headSha,
      },
    });
    // A group of only removed files counts as a batch without a model call.
    expect(action?.proposedChanges?.batchCount).toBeGreaterThanOrEqual(
      f.batches.length,
    );
    const request = JSON.parse(f.fetch.mock.calls.at(-1)![1]!.body as string);
    expect(request.body).toContain(`changed since ${source.headSha}`);
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.nextId))
        .collect(),
    );
    expect(records.length).toBeGreaterThan(1);
    expect(records.every((record) => record.kind === "scoped")).toBe(true);
  });
  it("reports a large push with nothing reviewable without batches", async () => {
    // Only removed files and one diff too large to review.
    const f = await largeFollowUp(
      [...Array.from({ length: 16 }, (_, i) => i + 16), 40],
      [40, 40],
    );
    await drainScheduledFunctions(f.t);
    expect(f.batches).toEqual([]);
    expect((await f.getNext())?.proposedChanges).toMatchObject({
      reviewedSince: source.headSha,
      uncoveredFiles: 1,
      coverageComplete: false,
    });
  });
  it("reviews the whole PR again after a force push", async () => {
    const f = await followUp(null);
    expect(f.batches).toEqual([`pr/${f.nextId}/${f.next.headSha}/batch/1/1`]);
  });
  it("does not approve again after a push deleted a file the PR added", async () => {
    // src/added.ts was in the reviewed diff and is gone from the PR now.
    const f = await followUp(
      new Set(["src/added.ts"]),
      new Set(["src/added.ts", "src/file-1.ts"]),
    );
    await drainScheduledFunctions(f.t);
    // No review is posted; the requested review says it found nothing new.
    const urls = f.fetch.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes("/reviews"))).toBe(false);
    expect(f.statusComments.add.mock.calls.at(-1)?.[3]).toContain(
      "**No new changes to review**",
    );
    expect(await f.t.run((ctx) => ctx.db.get(f.nextId))).toMatchObject({
      status: "completed",
      executionResult: { published: false, reason: "no_new_changes" },
      proposedChanges: { coverageComplete: false },
    });
  });
  it("completes without posting when a push changed nothing in the PR diff", async () => {
    const f = await followUp(new Set(["README.md"]));
    await drainScheduledFunctions(f.t);
    expect(f.batches).toEqual([]);
    const urls = f.fetch.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes("/reviews"))).toBe(false);
    const body = f.statusComments.add.mock.calls.at(-1)?.[3];
    expect(body).toContain("**No new changes to review**");
    // The author may not run a full review, so the advice names who can.
    expect(body).toContain("A collaborator can comment");
    expect(await f.t.run((ctx) => ctx.db.get(f.nextId))).toMatchObject({
      status: "completed",
      executionResult: { published: false, reason: "no_new_changes" },
    });
  });

  it("records on each quoted head file whether its group saw it windowed", async () => {
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    const github = await import("../../../convex/pullRequests/github");
    vi.mocked(github.readReviewFile).mockImplementation(
      async (_access, path, _ref, _changed, onWindowed) => {
        if (path === "src/file-1.ts") onWindowed?.();
        return "function find(key) {\n return cache.get('constant');\n}";
      },
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    const evidence = Object.fromEntries(
      ((await f.getAction())?.proposedChanges?.findings ?? []).map(
        (finding: {
          path: string;
          evidence: Array<{ windowed?: boolean }>;
        }) => [finding.path, finding.evidence[0].windowed],
      ),
    );
    expect(evidence).toEqual({
      "src/file-1.ts": true,
      "src/file-49.ts": false,
    });
  });
  it("keeps the paid batches when the model output of one batch cannot be used", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      3,
      0,
      10_000_000,
      [],
      61,
      () => new ChatProviderRequestError("Unreadable output", "billed"),
    );
    await f.generate();
    await f.generate(2);
    await f.generate(3);
    await f.generate(4);
    await drainScheduledFunctions(f.t);
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true },
      proposedChanges: { batchCount: 4 },
    });
    expect(action?.proposedChanges?.excludedPaths).toEqual(
      expect.arrayContaining(["src/file-33.ts", "src/file-48.ts"]),
    );
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.body).toContain("were not fully reviewed");
    // The failed group was asked once more before it was given up.
    expect(f.batches).toContain(
      `pr/${f.actionId}/${source.headSha}/batch/3/1/retry`,
    );
  });
  it("reviews a group's files after one retry of an unusable answer", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      3,
      0,
      10_000_000,
      [],
      61,
      () => new ChatProviderRequestError("Unreadable output", "billed"),
      false,
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true },
    });
    // Page 3's files were reviewed by the retry, not left out.
    expect(action?.proposedChanges?.excludedPaths).not.toContain(
      "src/file-33.ts",
    );
    expect(f.batches).toContain(
      `pr/${f.actionId}/${source.headSha}/batch/3/1/retry`,
    );
  });
  it("finishes a review when the safety filter declines several batches", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    // The last batch succeeds, so the category must carry over from earlier.
    const f = await batchFixture(
      [3, 4],
      0,
      10_000_000,
      [],
      80,
      () =>
        new ChatProviderRequestError("Claude declined the request", "billed", {
          refusal: "cyber",
        }),
    );
    for (const page of [undefined, 2, 3, 4, 5]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    const action = await f.getAction();
    // A decline is about content, so it is not retried on Claude, only once
    // on the fallback model, which declines too here.
    expect(f.batches.some((key) => key.endsWith("/retry"))).toBe(false);
    expect(
      f.batches.filter((key) => key.endsWith("/openai")).length,
    ).toBeGreaterThan(0);
    // Declines are about content, so they do not stop the review.
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true },
    });
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.body).toContain("were not fully reviewed");
    // The category carries across batches to the published review.
    expect(request.body).toContain("(category: `cyber`)");
    // A declined group whose fallback failed is recorded on Claude's route.
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    expect(records.find((r) => r.page === 3)).toMatchObject({
      outcome: "refused",
      providerId: "anthropic",
    });
  });
  it("reviews declined batches on the fallback model", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      3,
      0,
      10_000_000,
      [],
      61,
      () =>
        new ChatProviderRequestError("Claude declined the request", "billed", {
          refusal: "reasoning_extraction",
        }),
      false,
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true },
      proposedChanges: { fallbackFiles: 16 },
    });
    // Page 3's files were reviewed, so none is reported as declined.
    expect(action?.proposedChanges?.excludedPaths).not.toContain(
      "src/file-33.ts",
    );
    expect(action?.proposedChanges?.refusedPaths).toBeUndefined();
    const fallbackKey = `pr/${f.actionId}/${source.headSha}/batch/3/1/openai`;
    // The declined group ran again on OpenAI alone, not the Claude route.
    expect(f.routes.get(fallbackKey)).toBe("openai");
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.body).toContain(
      "16 files declined by Claude's safety filter were reviewed with OpenAI's model instead.",
    );
    expect(request.body).not.toContain("declined to review");
    // The record keeps the category, so fallbacks can be counted.
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    expect(records.find((r) => r.page === 3)).toMatchObject({
      outcome: "proposed",
      providerId: "openai",
      refusalCategory: "reasoning_extraction",
      inspectedFiles: 16,
    });
  });
  it("reviews a declined single review on the fallback model", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      0,
      0,
      10_000_000,
      [],
      3,
      () =>
        new ChatProviderRequestError(
          "Claude declined the request",
          "not_billed",
          { refusal: "cyber" },
        ),
      false,
    );
    await f.generate();
    await drainScheduledFunctions(f.t);
    expect(f.batches).toEqual([
      `pr/${f.actionId}/${source.headSha}`,
      `pr/${f.actionId}/${source.headSha}/openai`,
    ]);
    expect((await f.getAction())?.proposedChanges).toMatchObject({
      fallbackFiles: 3,
    });
  });
  it("stops after too many batches are declined", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      [3, 4, 5, 6, 7, 8],
      0,
      10_000_000,
      [],
      144,
      () =>
        new ChatProviderRequestError("Claude declined the request", "billed", {
          refusal: "general_harms",
        }),
    );
    for (const page of [undefined, 2, 3, 4, 5, 6, 7]) await f.generate(page);
    expect((await f.getAction())?.reviewBatch?.result).toMatchObject({
      refusedGroups: 5,
    });
    await f.generate(8);
    expect((await f.getAction())?.status).toBe("failed");
    expect(f.fetch).not.toHaveBeenCalled();
    // The decline that failed the review still records its category.
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    expect(records.at(-1)).toMatchObject({
      outcome: "failed",
      refusalCategory: "general_harms",
    });
  });
  it("keeps a large review when most of its batches were not declined", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      [8, 9, 10, 11, 12, 13],
      0,
      10_000_000,
      [],
      14 * 16,
      () =>
        new ChatProviderRequestError("Claude declined the request", "billed", {
          refusal: "general_harms",
        }),
    );
    for (let page = 1; page <= 14; page++)
      await f.generate(page === 1 ? undefined : page);
    await drainScheduledFunctions(f.t);
    expect(await f.getAction()).toMatchObject({
      status: "completed",
      executionResult: { published: true },
      proposedChanges: { batchCount: 14, coverageComplete: false },
    });
    // Why the fallback model did not take a declined batch is kept.
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    expect(records.find((r) => r.page === 8)?.trace?.at(-1)?.step).toBe(
      "openai failed: billed",
    );
  });
  it("names the category when every batch was declined and the review fails", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      -1,
      0,
      10_000_000,
      [],
      62,
      () =>
        new ChatProviderRequestError("Claude declined the request", "billed", {
          refusal: "cyber",
        }),
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    expect((await f.getAction())?.status).toBe("failed");
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    // The last batch was declined too, then nothing had been inspected.
    expect(records.at(-1)).toMatchObject({
      outcome: "failed",
      refusalCategory: "cyber",
    });
  });
  it("reports a declined single review and does not carry its files forward", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      0,
      0,
      10_000_000,
      [],
      3,
      () =>
        new ChatProviderRequestError(
          "Claude declined the request",
          "not_billed",
          {
            refusal: "cyber",
          },
        ),
    );
    await f.generate();
    await drainScheduledFunctions(f.t);
    const action = await f.getAction();
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true },
      proposedChanges: {
        refusedPaths: ["src/file-1.ts", "src/file-2.ts", "src/file-3.ts"],
        refusalCategories: ["cyber"],
      },
    });
    const request = JSON.parse(f.fetch.mock.calls[0][1]!.body as string);
    expect(request.body).toContain("could not review the 3 changed files");
    // The category says which safety filter declined, for later diagnosis.
    expect(request.body).toContain(
      "safety filter declined to review 3 files (category: `cyber`)",
    );
    const [record] = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    expect(record).toMatchObject({
      outcome: "refused",
      refusalCategory: "cyber",
    });
    const next = { ...source, headSha: "e".repeat(40) };
    f.live.head = { sha: next.headSha };
    const nextId = (await f.request(next))!;
    expect((await f.t.run((ctx) => ctx.db.get(nextId)))?.reviewSince).toEqual({
      headSha: source.headSha,
      mergeBaseSha: source.baseSha,
    });
  });
  it("stops paying for batches once model output keeps failing", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      -1,
      0,
      10_000_000,
      [],
      61,
      () => new ChatProviderRequestError("Unreadable output", "billed"),
    );
    await f.generate();
    await f.generate(2);
    await f.generate(3);
    expect((await f.getAction())?.reviewBatch?.result).toMatchObject({
      failedGroups: 2,
    });
    await f.generate(4);
    expect((await f.getAction())?.status).toBe("failed");
    expect(f.fetch).not.toHaveBeenCalled();
    // Only the first failed group is asked again; a recurring failure is not.
    expect(f.batches.filter((key) => key.endsWith("/retry"))).toHaveLength(1);
  });
  it("reviews a batch the busy account kept out in the continuation", async () => {
    const { ChatBillingError } =
      await import("../../../convex/_ai/chatBilling");
    const f = await batchFixture(
      3,
      0,
      10_000_000,
      [],
      61,
      () => new ChatBillingError("Busy", "provider_attempt_in_progress"),
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    expect((await f.getAction())?.reviewBatch).toMatchObject({
      page: CONTINUATION.page,
      result: { failedGroups: 1, uncoveredFiles: 16 },
    });
    expect((await f.getAction())?.reviewBatch?.result.leftoverPaths).toContain(
      "src/file-33.ts",
    );
  });
  it("never reopens a batch whose finding the busy account left unverified", async () => {
    const { ChatBillingError } =
      await import("../../../convex/_ai/chatBilling");
    const f = await batchFixture(undefined, 0, 10_000_000, [], 61);
    const review = reviewWorkflow.reviewWithContext;
    vi.spyOn(reviewWorkflow, "reviewWithContext").mockImplementation(
      async (args) => {
        if (args.files[0].filename !== "src/file-33.ts")
          return await review(args);
        args.trace?.({
          stage: "proposed",
          step: "main/0",
          candidates: [
            {
              path: "src/file-33.ts",
              priority: "P1",
              confidence: 1,
              title: "",
            },
          ],
        });
        throw new ChatBillingError("Busy", "provider_attempt_in_progress");
      },
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    expect(await f.getAction()).toMatchObject({
      status: "completed",
      proposedChanges: { uncoveredFiles: 16, coverageComplete: false },
    });
  });
  it("observes a held push again when the post never runs", async () => {
    const f = await fixture();
    const actionId = (await f.observe())!;
    await f.t.mutation(internal.pullRequests.internalMutation.claimGeneration, {
      actionId,
    });
    // Approved as late as an action allows, and its post was lost.
    vi.advanceTimersByTime(10 * 60_000);
    await f.t.run((ctx) =>
      ctx.db.patch(actionId, { status: "approved", approvedAt: Date.now() }),
    );
    const next = { ...source, headSha: "c".repeat(40) };
    expect(await f.observe(next)).toBeNull();
    vi.advanceTimersByTime(5 * 60_000);
    expect(await f.observe(next)).toBeTruthy();
  });
  it("fails a review the busy account kept from starting", async () => {
    const { ChatBillingError } =
      await import("../../../convex/_ai/chatBilling");
    const f = await batchFixture(
      1,
      0,
      10_000_000,
      [],
      61,
      () => new ChatBillingError("Busy", "provider_attempt_in_progress"),
    );
    await f.generate();
    expect(await f.getAction()).toMatchObject({
      status: "failed",
      reviewFailureKind: "account_busy",
    });
  });
  it("keeps a group failed when its retry cannot run", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const { ChatBillingError } =
      await import("../../../convex/_ai/chatBilling");
    let calls = 0;
    const f = await batchFixture(3, 0, 10_000_000, [], 61, () =>
      calls++ === 0
        ? new ChatProviderRequestError("Unreadable output", "billed")
        : new ChatBillingError("Token limit reached", "limit_reached"),
    );
    for (const page of [undefined, 2, 3, 4]) await f.generate(page);
    await drainScheduledFunctions(f.t);
    const action = await f.getAction();
    // The group is reported as not reviewed and the review still publishes.
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { published: true },
    });
    expect(action?.proposedChanges?.excludedPaths).toContain("src/file-33.ts");
  });
  it("does not retry a group that failed late in its action", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(3, 0, 10_000_000, [], 61, () => {
      const late = Date.now() + 4 * 60_000;
      vi.spyOn(Date, "now").mockReturnValue(late);
      return new ChatProviderRequestError("Unreadable output", "billed");
    });
    for (const page of [undefined, 2, 3]) await f.generate(page);
    expect(f.batches.some((key) => key.endsWith("/retry"))).toBe(false);
  });
  it("builds on a review that could not list everything it missed", async () => {
    const f = await fixture();
    const first = (await f.observe())!;
    await f.t.run((ctx) =>
      ctx.db.patch(first, {
        status: "completed",
        executionResult: { published: true },
        proposedChanges: {
          source,
          mergeBaseSha: source.baseSha,
          findings: [],
          uncoveredFiles: 150,
          coverageLimited: true,
          excludedPaths: [],
        },
      }),
    );
    const next = (await f.request({ ...source, headSha: "e".repeat(40) }))!;
    expect((await f.t.run((ctx) => ctx.db.get(next)))?.reviewSince).toEqual({
      headSha: source.headSha,
      mergeBaseSha: source.baseSha,
    });
  });
  it("still stops the whole review on an ambiguous provider outcome", async () => {
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const f = await batchFixture(
      3,
      0,
      10_000_000,
      [],
      61,
      () => new ChatProviderRequestError("Lost response", "ambiguous"),
    );
    await f.generate();
    await f.generate(2);
    await f.generate(3);
    expect((await f.getAction())?.status).toBe("failed");
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("clears partial results and skips publication when a later batch fails", async () => {
    const f = await batchFixture(3);
    await f.generate();
    await f.generate(2);
    await f.generate(3);
    await f.generate(4);
    const action = await f.getAction();
    expect(action?.status).toBe("failed");
    expect(action?.reviewBatch).toBeUndefined();
    expect(action?.proposedChanges?.findings).toBeUndefined();
    expect(action?.reviewFailureDetails).toContain("review batch 3");
    expect(action).not.toHaveProperty("reviewQuotaHold");
    expect(await f.publish()).toMatchObject({ success: false });
    expect(f.fetch).not.toHaveBeenCalled();
  });
});
describe("continuation of files the passes left", () => {
  const request = {
    author: "maintainer",
    request: "Keep the requested key when the cache misses.",
  };
  // Every review leaves the files in `left` unread, as when its passes ran
  // out of time; `continued` is what the continuation group then reads.
  async function continuationFixture(
    continued: string[],
    left = ["src/file-3.ts", "src/file-4.ts"],
    fileCount = 4,
    // What the continuation's review throws instead.
    failure?: Error,
    // The category of a coverage pass of the first review the safety filter
    // declined, which left `left` to the continuation.
    declined?: string,
  ) {
    const files = Array.from({ length: fileCount }, (_, index) => ({
      filename: `src/file-${index + 1}.ts`,
      status: "modified",
      additions: 1,
      deletions: 1,
      patch:
        "@@ -2 +2 @@\n- return cache.get(key);\n+ return cache.get('constant');",
    }));
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const now = new Date(Date.now());
      await ctx.db.insert("subscriptions", {
        userId: f.userId,
        plan: "free",
        status: "active",
        includedTokens: getFreeIncludedTokens(Date.now()),
        purchasedTokens: 10_000_000,
        serviceFeeRate: PRICING.PLATFORM_FEE_FREE,
        periodStart: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        periodEnd: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
        createdAt: now.getTime(),
        updatedAt: now.getTime(),
      });
      await ctx.db.patch(f.repositoryId, {
        settings: { ...settings, requireApprovalForPullRequests: false },
      });
    });
    const repository = (await f.t.run((ctx) => ctx.db.get(f.repositoryId)))!;
    vi.spyOn(
      repositoryIdentity,
      "resolveVerifiedRepositoryAccess",
    ).mockResolvedValue({
      repository,
      installation: {} as never,
      owner: "owner",
      repo: "repo",
      githubRepo: "owner/repo",
      githubRepositoryId: 123,
      token: "fixture-token",
    });
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockImplementation(
      async (url) => {
        const { pathname } = new URL(url);
        if (pathname.includes("/compare/"))
          return { merge_base_commit: { sha: source.baseSha }, files } as never;
        if (pathname.endsWith("/pulls/12"))
          return {
            id: 1,
            number: 12,
            state: "open",
            draft: false,
            title: source.title,
            body: source.body,
            user: { login: "author" },
            head: { sha: source.headSha },
            base: { sha: source.baseSha, repo: { id: 123 } },
            changed_files: files.length,
          } as never;
        throw new Error(`Unexpected fixture request: ${pathname}`);
      },
    );
    vi.spyOn(pullRequestGitHub, "treePaths").mockResolvedValue(
      files.map((file) => file.filename),
    );
    const keys: string[] = [];
    const billing = await import("../../../convex/_ai/chatBilling");
    vi.spyOn(billing, "createMeteredProvider").mockImplementation(
      (_ctx, args) => {
        keys.push(args.generationKey);
        return args.provider;
      },
    );
    const workflow = await import("../../../convex/pullRequests/workflow");
    const review = vi
      .spyOn(workflow, "reviewWithContext")
      .mockImplementation(async (args) => {
        const paths = args.files.map((file) => file.filename);
        const continuing = paths.every((path) => left.includes(path));
        if (continuing && failure) throw failure;
        const read = paths.filter((path) =>
          continuing ? continued.includes(path) : !left.includes(path),
        );
        const unread = paths.filter((path) => !read.includes(path));
        return {
          findings: [],
          reads: read.map((path) => ({
            path,
            ref: "head" as const,
            content: "source",
          })),
          excludedPaths: unread,
          openRequests: args.batchGroup ? [] : [request],
          unreadablePaths: [],
          ...(declined && !continuing
            ? {
                leftoverPaths: [],
                declinedPaths: unread,
                refusalCategory: declined,
              }
            : { leftoverPaths: unread, declinedPaths: [] }),
        };
      });
    const actionId = (await f.observe())!;
    return {
      ...f,
      actionId,
      keys,
      review,
      generate: (page?: number, group?: number) =>
        f.t.action(internal.pullRequests.internalAction.generate, {
          actionId,
          page,
          group,
        }),
      getAction: () => f.t.run((ctx) => ctx.db.get(actionId)),
    };
  }

  it("reviews them in one held continuation group and posts once", async () => {
    const f = await continuationFixture(["src/file-3.ts", "src/file-4.ts"]);
    await f.generate();
    expect(await f.getAction()).toMatchObject({
      status: "pending",
      reviewQuotaHold: reviewBatchTokenEstimate(),
      reviewBatch: {
        page: 0,
        group: 0,
        claimed: false,
        result: {
          uncoveredFiles: 2,
          leftoverPaths: ["src/file-3.ts", "src/file-4.ts"],
          openRequests: [request],
        },
      },
    });

    await f.generate(0, 0);
    expect(f.review.mock.calls[1][0]).toMatchObject({ batchGroup: true });
    expect(f.review.mock.calls[1][0].files.map((x) => x.filename)).toEqual([
      "src/file-3.ts",
      "src/file-4.ts",
    ]);
    expect(f.keys).toEqual([
      `pr/${f.actionId}/${source.headSha}`,
      `pr/${f.actionId}/${source.headSha}/batch/0/1`,
    ]);
    const done = await f.getAction();
    expect(done?.status).toBe("approved");
    expect(done?.reviewBatch).toBeUndefined();
    expect(done).not.toHaveProperty("reviewQuotaHold");
    expect(done?.proposedChanges).toMatchObject({
      batchCount: 2,
      changedFiles: 4,
      uncoveredFiles: 0,
      coverageComplete: true,
      openRequests: [request],
      excludedPaths: [],
    });
    // A continuation never schedules another.
    expect(f.review).toHaveBeenCalledTimes(2);
  });

  it("keeps a file the continuation could not read reported as not reviewed", async () => {
    const f = await continuationFixture(["src/file-3.ts"]);
    await f.generate();
    await f.generate(0, 0);
    const done = await f.getAction();
    expect(done?.reviewBatch).toBeUndefined();
    expect(done?.proposedChanges).toMatchObject({
      changedFiles: 4,
      uncoveredFiles: 1,
      coverageComplete: false,
      excludedPaths: ["src/file-4.ts"],
    });
  });

  it("still posts the review when the continuation cannot run", async () => {
    const { ChatBillingError } =
      await import("../../../convex/_ai/chatBilling");
    const f = await continuationFixture(
      [],
      undefined,
      undefined,
      new ChatBillingError("Token limit reached", "limit_reached"),
    );
    await f.generate();
    await f.generate(0, 0);
    const done = await f.getAction();
    expect(done?.status).toBe("approved");
    expect(done?.proposedChanges).toMatchObject({
      uncoveredFiles: 2,
      coverageComplete: false,
      openRequests: [request],
    });
  });

  it("records a declined coverage pass and reviews its files in the continuation", async () => {
    const f = await continuationFixture(
      ["src/file-3.ts", "src/file-4.ts"],
      undefined,
      undefined,
      undefined,
      "cyber",
    );
    await f.generate();
    await f.generate(0, 0);
    const records = await f.t.run((ctx) =>
      ctx.db
        .query("reviewRecords")
        .withIndex("by_action", (q) => q.eq("actionId", f.actionId))
        .collect(),
    );
    expect(records).toMatchObject([
      { outcome: "proposed", refusalCategory: "cyber" },
      { outcome: "proposed", page: 0, inspectedFiles: 2 },
    ]);
    expect(records[1]).not.toHaveProperty("refusalCategory");
    // Only declined files: the continuation goes straight to the fallback.
    expect(f.keys.at(-1)).toBe(
      `pr/${f.actionId}/${source.headSha}/batch/0/1/openai`,
    );
    const proposal = (await f.getAction())?.proposedChanges;
    expect(proposal).toMatchObject({
      uncoveredFiles: 0,
      coverageComplete: true,
      fallbackFiles: 2,
    });
    expect(proposal).not.toHaveProperty("refusedPaths");
  });

  it("reports a declined coverage pass when no other model can review it", async () => {
    const resolution = await import("../../../convex/_ai/providerResolution");
    vi.spyOn(resolution, "declineFallback").mockReturnValue(undefined);
    const f = await continuationFixture(
      [],
      undefined,
      undefined,
      undefined,
      "cyber",
    );
    await f.generate();
    const done = await f.getAction();
    expect(done?.status).toBe("approved");
    expect(done?.proposedChanges).toMatchObject({
      uncoveredFiles: 2,
      coverageComplete: false,
      refusedPaths: ["src/file-3.ts", "src/file-4.ts"],
      refusalCategories: ["cyber"],
    });
    expect(done?.proposedChanges?.suggestedResponse).toContain(
      "safety filter declined to review 2 files (category: `cyber`)",
    );
    expect(f.review).toHaveBeenCalledTimes(1);
  });

  it("posts the finished review when the continuation cannot read GitHub", async () => {
    const f = await continuationFixture(["src/file-3.ts", "src/file-4.ts"]);
    await f.generate();
    const answer = vi
      .mocked(helpers.fetchGitHubAppJsonWithRetry)
      .getMockImplementation()!;
    vi.mocked(helpers.fetchGitHubAppJsonWithRetry).mockImplementation(
      async (url, ...rest) => {
        if (url.includes("/compare/"))
          throw new Error("Read pull request diff failed (HTTP 502)");
        return answer(url, ...rest);
      },
    );
    await f.generate(0, 0);
    const done = await f.getAction();
    expect(done?.status).toBe("approved");
    expect(done?.reviewBatch).toBeUndefined();
    expect(done?.proposedChanges).toMatchObject({
      uncoveredFiles: 2,
      coverageComplete: false,
      openRequests: [request],
      excludedPaths: ["src/file-3.ts", "src/file-4.ts"],
    });
  });

  it("still cancels the review when the pull request moves during the continuation", async () => {
    const f = await continuationFixture(["src/file-3.ts", "src/file-4.ts"]);
    await f.generate();
    await f.t.run(async (ctx) => {
      const action = (await ctx.db.get(f.actionId))!;
      await ctx.db.patch(action.ticketId, {
        pullRequestHeadSha: "d".repeat(40),
      });
    });
    await f.generate(0, 0);
    expect(await f.getAction()).toMatchObject({
      status: "failed",
      reviewCancelled: true,
    });
  });

  it("posts the finished review when the continuation expires", async () => {
    const f = await continuationFixture(["src/file-3.ts", "src/file-4.ts"]);
    await f.generate();
    await f.t.mutation(internal.pullRequests.internalMutation.expire, {
      actionId: f.actionId,
      page: 0,
      group: 0,
    });
    const done = await f.getAction();
    expect(done?.status).toBe("approved");
    expect(done?.proposedChanges).toMatchObject({
      uncoveredFiles: 2,
      coverageComplete: false,
    });
  });

  it("names the continuation when it expires on a pull request that moved on", async () => {
    const f = await continuationFixture(["src/file-3.ts", "src/file-4.ts"]);
    await f.generate();
    await f.t.run(async (ctx) => {
      const action = (await ctx.db.get(f.actionId))!;
      await ctx.db.patch(action.ticketId, {
        pullRequestHeadSha: "d".repeat(40),
      });
    });
    await f.t.mutation(internal.pullRequests.internalMutation.expire, {
      actionId: f.actionId,
      page: 0,
      group: 0,
    });
    expect(await f.getAction()).toMatchObject({
      status: "failed",
      reviewFailureDetails:
        "Stage · Review continuation\nReason · Review exceeded its processing deadline.",
    });
  });

  it("continues a batched review once, after its last page", async () => {
    const f = await continuationFixture(
      ["src/file-5.ts"],
      ["src/file-5.ts"],
      61,
    );
    await f.generate();
    for (const page of [2, 3, 4]) await f.generate(page, 0);
    expect((await f.getAction())?.reviewBatch).toMatchObject({
      page: 0,
      result: { uncoveredFiles: 1, leftoverPaths: ["src/file-5.ts"] },
    });
    expect((await f.getAction())?.reviewQuotaHold).toBe(
      reviewBatchTokenEstimate(),
    );
    await f.generate(0, 0);
    expect(f.keys.at(-1)).toBe(`pr/${f.actionId}/${source.headSha}/batch/0/1`);
    expect((await f.getAction())?.proposedChanges).toMatchObject({
      batchCount: 5,
      changedFiles: 61,
      uncoveredFiles: 0,
      coverageComplete: true,
    });
  });
});
