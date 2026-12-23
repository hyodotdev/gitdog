import { internalAction } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { v } from "convex/values";
import {
  resolveVerifiedRepositoryAccess,
  type VerifiedRepositoryAccess,
} from "../github/repositoryIdentity";
import { requireCurrentAiLegalAttestation } from "../_ai/legalAttestation";
import { createMeteredProvider } from "../_ai/chatBilling";
import {
  declineFallback,
  resolveGenerationProvider,
  UserApiKeyError,
  usesUserKey,
} from "../_ai/providerResolution";
import {
  exceedsReviewFiles,
  getPullRequest,
  listOpenPullRequests,
  canPush,
  readDiscussion,
  readAnsweredFindings,
  readFindingRepliesWithin,
  hasUnresolvedThreads,
  resolveOwnThreads,
  isBotPullRequestAuthor,
  minimumReviewBatches,
  root,
  readReviewJson,
  splitReviewDiff,
  treePaths,
  type PullRequest,
} from "./github";
import { reviewWithContext } from "./workflow";
import { reviewGroup, type RunRecord } from "./group";
import { findingPatches, parseReviewProposal } from "./proposal";
import {
  isNoChangeFollowUp,
  postReview,
  revalidateEvidence,
  type Review,
} from "./publication";
import { summarizeReviewTrace } from "./records";
import { CONTINUATION, readContinuationDiff } from "./continuation";
import {
  hasReviewableDiff,
  presentFiles,
  readReviewDiff,
  scopeFollowUp,
} from "./scope";
import { readReviewSource } from "./sources";
import {
  addGroup,
  addUnreviewable,
  batchProgress,
  createTally,
  reopenLeftovers,
} from "./tally";
import {
  generationFailure,
  isAmbiguousProviderOutcome,
  isLifecycleChange,
  isTransientGitHubFailure,
  type LifecycleChange,
  reviewRefusalCategory,
  ReviewQuotaError,
  reviewFailureDetails,
  runReviewRequest,
  UninspectedReviewError,
} from "./errors";
import {
  byPriority,
  canApproveReview,
  hasReviewablePatch,
  MAX_REVIEW_FINDINGS,
  REVIEW_COVERAGE_PREVIEW,
  type OpenRequest,
} from "./review";
import {
  addIssueComment,
  updateIssueComment,
  deleteIssueComment,
  fetchGitHubAppJsonWithRetry,
} from "../github/helpers";
import {
  COMMAND_PAUSE_MS,
  helpText,
  isCancelledReview,
  isTrustedAssociation,
  reviewStatusBody,
} from "./commands";
import { getConfiguredGitHubAppSlug } from "../github/botIdentity";
import { GITHUB_RETRIES, githubRetryDelayMs } from "./limits";
import { lessonContent, lessonKey, lessonSource } from "./lessons";

type Source = { headSha: string; baseSha: string; title: string; body: string };

/**
 * Whether a review may still run or be posted on its pinned commit. A newer
 * push does not stop it: pushes during a review are dropped, and the review
 * finishes on the commit it started on.
 */
function sameSource(pr: PullRequest, verificationOnly = false): boolean {
  return (
    (verificationOnly || pr.state === "open") &&
    !isBotPullRequestAuthor(pr.user) &&
    !pr.draft
  );
}

/** The reviewed commit pair, independent of the live PR head. */
function pinned(pr: PullRequest, source: Source): PullRequest {
  return {
    ...pr,
    head: { sha: source.headSha },
    base: { ...pr.base, sha: source.baseSha },
  };
}
function sourceOf(value: unknown): Source {
  const s = value as Source | undefined;
  if (
    !s ||
    !/^[a-f0-9]{40}$/.test(s.headSha) ||
    !/^[a-f0-9]{40}$/.test(s.baseSha) ||
    typeof s.title !== "string" ||
    typeof s.body !== "string"
  )
    throw new Error("Review source snapshot is missing");
  return s;
}
async function guard(
  ctx: ActionCtx,
  actionId: Id<"ticketActions">,
  source: Source,
  stage: "generation" | "publication",
  manual = false,
) {
  const state = await ctx.runQuery(internal.pullRequests.internalQuery.get, {
    actionId,
  });
  if (
    !state ||
    state.action.status !== (stage === "generation" ? "pending" : "approved") ||
    (state.ticket.status !== "open" &&
      !(
        stage === "generation" && state.action.reviewVerificationOnly === true
      )) ||
    (stage === "publication" && state.action.reviewVerificationOnly === true) ||
    state.repository.settings.pullRequestReviewsEnabled !== true ||
    isBotPullRequestAuthor({ login: state.ticket.githubAuthor ?? "" }) ||
    state.ticket.pullRequestHeadSha !== source.headSha ||
    state.ticket.pullRequestBaseSha !== source.baseSha ||
    (!manual &&
      stage === "publication" &&
      state.repository.settings.requireApprovalForPullRequests === true &&
      state.action.proposedChanges?.findings?.length !== 0)
  )
    throw new Error(
      "Review source, settings or lifecycle changed" satisfies LifecycleChange,
    );
  await requireCurrentAiLegalAttestation(ctx, state.repository.userId);
  const access = await runReviewRequest(
    { operation: "Verify GitHub App repository access" },
    () => resolveVerifiedRepositoryAccess(ctx, state.repository._id),
  );
  return { state, access };
}

export const observe = internalAction({
  args: {
    repositoryId: v.id("repositories"),
    number: v.number(),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<void> => {
    const observedAt = Date.now();
    const repo = await ctx.runQuery(
      internal.repositories.internalQuery.getById,
      { repositoryId: args.repositoryId },
    );
    if (!repo) return;
    if (
      repo.settings.pullRequestReviewsEnabled !== true ||
      repo.isActive !== true
    ) {
      await ctx.runMutation(
        internal.pullRequests.internalMutation.withdrawApproval,
        { repositoryId: args.repositoryId, number: args.number },
      );
      return;
    }
    try {
      const access = await resolveVerifiedRepositoryAccess(
        ctx,
        args.repositoryId,
      );
      const pr = await getPullRequest(access, args.number);
      if (isBotPullRequestAuthor(pr.user)) return;
      await ctx.runMutation(internal.pullRequests.internalMutation.observe, {
        repositoryId: args.repositoryId,
        number: args.number,
        observedAt,
        author: pr.user.login,
        open: pr.state === "open" && !pr.draft,
        closed: pr.state === "closed",
        oversized: exceedsReviewFiles(pr),
        snapshot: {
          headSha: pr.head.sha,
          baseSha: pr.base.sha,
          title: pr.title,
          body: pr.body ?? "",
        },
      });
    } catch {
      const attempt = args.attempt ?? 0;
      if (attempt < GITHUB_RETRIES) {
        await ctx.scheduler.runAfter(
          githubRetryDelayMs(attempt),
          internal.pullRequests.internalAction.observe,
          {
            repositoryId: args.repositoryId,
            number: args.number,
            attempt: attempt + 1,
          },
        );
        return;
      }
      throw new Error(
        "PR observation failed after bounded retries. Check GitHub App permissions and installation access.",
      );
    }
  },
});

/**
 * Stores what maintainers decided about Gitdog's findings on a closed pull
 * request, read in full: the newest answer to each finding becomes a lesson
 * for later reviews of the same file.
 */
export const recordLessons = internalAction({
  args: { repositoryId: v.id("repositories"), number: v.number() },
  handler: async (ctx, args): Promise<void> => {
    const access = await resolveVerifiedRepositoryAccess(
      ctx,
      args.repositoryId,
    );
    // Every file's threads, failing rather than leaving out an answer whose
    // author's push access could not be checked.
    const answered = await readAnsweredFindings(
      access,
      args.number,
      isGitdogLogin,
      undefined,
      true,
    );
    // Threads come newest first, so the newest decision on a file and
    // finding is the one kept.
    const lessons = new Map<
      string,
      { path: string; content: string; answeredAt: number }
    >();
    for (const { at, thread } of answered) {
      const key = lessonKey(thread.path, thread.finding);
      const answeredAt = Date.parse(at);
      if (!lessons.has(key) && Number.isFinite(answeredAt))
        lessons.set(key, {
          path: thread.path,
          content: lessonContent(thread),
          answeredAt,
        });
    }
    if (!lessons.size) return;
    await ctx.runMutation(internal.pullRequests.internalMutation.saveLessons, {
      repositoryId: args.repositoryId,
      source: lessonSource(access.githubRepo, args.number),
      lessons: [...lessons].map(([key, lesson]) => ({ key, ...lesson })),
    });
  },
});

// Reviews start on pull request events, so pull requests opened before reviews
// were on never get one. When reviews turn on, a few recently updated ones that
// were never reviewed get their first review, spaced further apart than one
// review action can run, because an account runs one review at a time.
const CATCH_UP_PULL_REQUESTS = 5;
const CATCH_UP_WINDOW_MS = 30 * 24 * 60 * 60_000;
const CATCH_UP_SPACING_MS = 12 * 60_000;

export const reviewOpenPullRequests = internalAction({
  args: {
    repositoryId: v.id("repositories"),
    stampedAt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<void> => {
    // A catch-up that schedules nothing frees the hourly allowance, so
    // turning reviews on again after adding tokens works at once.
    const release = async (): Promise<void> => {
      if (args.stampedAt !== undefined)
        await ctx.runMutation(
          internal.pullRequests.internalMutation.releaseCatchUp,
          { repositoryId: args.repositoryId, stampedAt: args.stampedAt },
        );
    };
    const repo = await ctx.runQuery(
      internal.repositories.internalQuery.getById,
      { repositoryId: args.repositoryId },
    );
    if (
      !repo ||
      repo.isActive !== true ||
      repo.settings.pullRequestReviewsEnabled !== true
    )
      return;
    // Reviews the account cannot pay for would only post failure comments on
    // old pull requests; the owner can still ask for one with a command.
    const provider = await resolveGenerationProvider(ctx, {
      userId: repo.userId,
    }).catch(() => null);
    if (!provider) return await release();
    if (!usesUserKey(provider)) {
      // A new Free account has no balance until its trial is granted.
      try {
        await ctx.runMutation(
          internal.subscriptions.internalMutation.grantTrialCredit,
          { userId: repo.userId },
        );
      } catch {
        console.warn("Trial credit grant was skipped");
      }
      if (
        !(await ctx.runQuery(
          internal.pullRequests.internalQuery.hasReviewAllowance,
          { userId: repo.userId },
        ))
      )
        return await release();
    }
    const access = await resolveVerifiedRepositoryAccess(
      ctx,
      args.repositoryId,
    ).catch(() => null);
    if (!access) return await release();
    const open = await listOpenPullRequests(access).catch(() => null);
    if (!open) return await release();
    const now = Date.now();
    const candidates = open.filter(
      (pr) =>
        pr !== null &&
        typeof pr === "object" &&
        Number.isSafeInteger(pr.number) &&
        pr.draft !== true &&
        typeof pr.user?.login === "string" &&
        !isBotPullRequestAuthor(pr.user) &&
        now - Date.parse(pr.updated_at) <= CATCH_UP_WINDOW_MS,
    );
    const reviewed = new Set(
      await ctx.runQuery(internal.pullRequests.internalQuery.reviewedNumbers, {
        repositoryId: args.repositoryId,
        numbers: candidates.map((pr) => pr.number),
      }),
    );
    const recent = candidates
      .filter((pr) => !reviewed.has(pr.number))
      .slice(0, CATCH_UP_PULL_REQUESTS);
    if (recent.length === 0) return await release();
    // observe reviews a pull request only until it has one finished review.
    for (const [index, pr] of recent.entries())
      await ctx.scheduler.runAfter(
        index * CATCH_UP_SPACING_MS,
        internal.pullRequests.internalAction.observe,
        { repositoryId: args.repositoryId, number: pr.number },
      );
  },
});

// Reviews of one account share a single provider slot. Wait this long per
// attempt for other work to release it before failing the review.
const REVIEW_ACTIVE_PROVIDER_WAIT_MS = 90_000;
// How long a review waits for replies to Gitdog's earlier findings.
const FINDING_REPLIES_WAIT_MS = 15_000;

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}
export const generate = internalAction({
  args: {
    actionId: v.id("ticketActions"),
    page: v.optional(v.number()),
    group: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<void> => {
    const startedAt = Date.now();
    const token = await ctx.runMutation(
      internal.pullRequests.internalMutation.claimGeneration,
      args,
    );
    if (!token) return;
    const page = args.page ?? 1;
    const group = args.group ?? 0;
    const continuation = args.page === CONTINUATION.page;
    let stage = "Source preflight";
    let batched = args.page !== undefined;
    // What this run did, recorded once a model was chosen to measure review
    // quality. A record that cannot be written never fails the review.
    const record: RunRecord = {
      provider: undefined,
      outcome: "proposed",
      refusal: undefined,
      trace: [],
    };
    let run:
      | {
          repositoryId: Id<"repositories">;
          kind: "full" | "scoped" | "verification";
          keySource: "gitdog" | "user";
          changedFiles: number;
          inspectedFiles: number;
          uncoveredFiles: number;
          discussionEntries: number;
          findings: number;
          openRequests: number;
        }
      | undefined;
    const recordRun = async (error?: unknown) => {
      const { provider } = record;
      if (!run || !provider) return;
      // A decline earlier in a run that then failed still names its category.
      const refusalCategory =
        (error !== undefined ? reviewRefusalCategory(error) : undefined) ??
        record.refusal;
      await ctx
        .runMutation(internal.pullRequests.internalMutation.recordReview, {
          actionId: args.actionId,
          ...(batched ? { page, group } : {}),
          ...(error === undefined
            ? { outcome: record.outcome }
            : {
                outcome: isLifecycleChange(error) ? "cancelled" : "failed",
                failedStage: stage,
              }),
          ...(refusalCategory ? { refusalCategory } : {}),
          ...run,
          providerId: provider.providerId,
          modelId: provider.modelId,
          ...summarizeReviewTrace(record.trace),
          durationMs: Date.now() - startedAt,
        })
        .catch(() => console.warn("Review record was not written"));
    };
    try {
      const initial = await ctx.runQuery(
        internal.pullRequests.internalQuery.get,
        { actionId: args.actionId },
      );
      if (!initial || initial.action.status !== "pending") return;
      const source = sourceOf(initial.action.proposedChanges?.source);
      const verificationOnly = initial.action.reviewVerificationOnly === true;
      const { access } = await guard(ctx, args.actionId, source, "generation");
      const live = await getPullRequest(access, initial.ticket.githubNumber);
      if (isBotPullRequestAuthor(live.user))
        throw new Error("Bot-authored pull requests are not reviewed");
      if (!sameSource(live, verificationOnly))
        throw new Error(
          "Pull request changed before review" satisfies LifecycleChange,
        );
      const pr = pinned(live, source);
      const previous = initial.action.reviewBatch?.result;
      const since = initial.action.reviewSince;
      const followUp =
        since && !batched && !verificationOnly
          ? await scopeFollowUp(access, pr, since)
          : undefined;
      const scoped = followUp?.scoped;
      const leftDiff = followUp?.leftDiff ?? 0;
      // Later batches of a batched follow-up keep the scope the first chose.
      const batchScope = followUp?.batchScope ?? previous?.scope;
      // Set before the diff is read, so a failed read names its batch.
      if (followUp?.batchScope) batched = true;
      const diff = continuation
        ? {
            data: await readContinuationDiff(access, pr, previous ?? {}),
            batched,
          }
        : await readReviewDiff(access, pr, {
            scoped,
            batched,
            page,
            batchScope,
          });
      batched = diff.batched;
      const { data } = diff;
      // What this run reviews: a single review, one group of a batched one,
      // or the continuation after either.
      const kind: "single" | "batch" | "continuation" = continuation
        ? "continuation"
        : batched
          ? "batch"
          : "single";
      // The continuation reads only its own files, outside the pages.
      if (
        previous &&
        (previous.mergeBaseSha !== data.baseSha ||
          (kind !== "continuation" &&
            previous.changedFiles !== data.changedFiles))
      )
        throw new Error(
          "Pull request changed while reading its diff" satisfies LifecycleChange,
        );
      if (scoped && !hasReviewableDiff(data.files)) {
        // Nothing reviewable changed in this PR's diff, such as a merge of the
        // base branch or a deletion, so no model call is made. A binary or
        // oversized file this push changed is reported as not reviewed.
        const unreviewable = presentFiles(data.files);
        await ctx.runMutation(internal.pullRequests.internalMutation.propose, {
          actionId: args.actionId,
          source,
          findings: [],
          excludedPaths: unreviewable.map((f) => f.filename),
          filesRead: [],
          mergeBaseSha: data.baseSha,
          coverage: {
            changedFiles: unreviewable.length,
            uncoveredFiles: unreviewable.length,
            since: since?.headSha,
            // A deletion has no added line a finding could point at.
            removedFiles: data.files.length - unreviewable.length + leftDiff,
          },
        });
        return;
      }
      // Show on the pull request that a review is running, once per review.
      if (
        !previous &&
        !verificationOnly &&
        initial.action.statusCommentId === undefined &&
        // After a recent automatic failure, a retry on the next push stays
        // quiet until it has something to show.
        (initial.action.reviewRequested === true ||
          initial.ticket.pullRequestLimitNoticeAt === undefined ||
          initial.ticket.pullRequestLimitNoticeAt <
            Date.now() - COMMAND_PAUSE_MS)
      )
        await postReviewingStatus(ctx, access, initial, data);
      const tally = createTally(previous);
      const { fileKeys } = tally;
      if (kind === "batch") {
        // Keep the complete file inventory bounded even when paths are long.
        const keys = await Promise.all(
          data.files.map(({ filename }) => sha256Base64(filename)),
        );
        for (const key of keys) {
          // Later groups of a page revisit files the first group recorded.
          if (fileKeys.has(key) !== group > 0)
            throw new Error("Pull request diff is incomplete");
          fileKeys.add(key);
        }
      }
      // Reviewer requests the change does not make yet; a single review only.
      let openRequests: OpenRequest[] = [];
      // Head files this group saw around their diff.
      const windowedPaths = new Set<string>();
      // A page splits into groups. A single review is one group, and so is the
      // continuation, whose files were chosen to fit one.
      const groups =
        kind === "batch" ? splitReviewDiff(data.files) : [data.files];
      // Later groups of a page must see the same ordered split as the first.
      const pageLayout =
        kind === "batch"
          ? await sha256Base64(
              JSON.stringify(
                groups.map((files) => files.map((f) => f.filename)),
              ),
            )
          : undefined;
      if (
        !Number.isSafeInteger(group) ||
        group < 0 ||
        group >= groups.length ||
        (group > 0 && previous?.pageLayout !== pageLayout)
      )
        throw new Error("Pull request diff is incomplete");
      // One action reviews one group so a page of large diffs cannot outlive
      // the action deadline and strand a started provider request.
      const selected = groups[group];
      stage = "Model provider selection";
      const rawAiProvider = await resolveGenerationProvider(ctx, {
        userId: initial.repository.userId,
        ticketActionId: args.actionId,
      });
      record.provider = rawAiProvider;
      run = {
        repositoryId: initial.repository._id,
        kind: verificationOnly
          ? "verification"
          : scoped || batchScope
            ? "scoped"
            : "full",
        keySource: usesUserKey(rawAiProvider) ? "user" : "gitdog",
        changedFiles: presentFiles(selected).length,
        inspectedFiles: 0,
        uncoveredFiles: 0,
        discussionEntries: 0,
        findings: 0,
        openRequests: 0,
      };
      if (batched && !previous && group === 0) {
        // Refuse up front instead of spending tokens on early batches and
        // stopping at the account limit with nothing published.
        stage = "Token quota check";
        const quota = await ctx
          .runMutation(
            internal.pullRequests.internalMutation.reserveBatchedReviewQuota,
            {
              actionId: args.actionId,
              userKey: usesUserKey(rawAiProvider),
              // The first page is already split; later pages count one each.
              batches:
                groups.length +
                minimumReviewBatches(data.changedFiles - data.files.length),
            },
          )
          .catch(() => {
            // Convex records the mutation's own failure. Only a fixed reason
            // is stored with the review.
            throw new ReviewQuotaError(
              "The token quota check did not complete, so the review did not start.",
              "unverified",
            );
          });
        if (!quota.reserved && quota.userKeyUnavailable)
          throw new UserApiKeyError(
            "unavailable",
            rawAiProvider.providerId === "openai" ? "openai" : "anthropic",
          );
        if (!quota.reserved)
          throw new ReviewQuotaError(quota.message, quota.reason);
      }
      const ensureCurrent = async () => {
        await guard(ctx, args.actionId, source, "generation");
      };
      stage = "Commit context retrieval";
      const hasReviewableFiles = !batched || selected.some(hasReviewablePatch);
      // A single review also reads what people asked for on the pull request,
      // and every review what maintainers replied to Gitdog's findings on its
      // files. Both reads are best effort and run beside the tree reads; the
      // review runs without them.
      const conversation =
        hasReviewableFiles && !verificationOnly
          ? Promise.all([
              batched
                ? undefined
                : readDiscussion(
                    access,
                    pr.number,
                    isGitdogLogin,
                    pr.comments,
                  ).catch(() => undefined),
              readFindingRepliesWithin(
                FINDING_REPLIES_WAIT_MS,
                access,
                pr.number,
                isGitdogLogin,
                new Set(selected.map((f) => f.filename)),
              ),
              ctx
                .runQuery(internal.pullRequests.internalQuery.lessonsFor, {
                  repositoryId: initial.repository._id,
                  paths: selected.map((f) => f.filename),
                  ownSource: lessonSource(access.githubRepo, pr.number),
                })
                .then(
                  (lessons) => (lessons.length ? lessons : undefined),
                  () => undefined,
                ),
            ])
          : Promise.resolve([undefined, undefined, undefined] as const);
      const paths = hasReviewableFiles
        ? await treePaths(access, data.headSha)
        : [];
      const basePaths = hasReviewableFiles
        ? await treePaths(access, data.baseSha)
        : [];
      stage = "AI generation and evidence validation";
      if (kind === "continuation") reopenLeftovers(tally, selected);
      if (batched && !hasReviewableFiles) {
        // No model is called for this group, so there is no run to record.
        run = undefined;
        addUnreviewable(tally, selected);
      } else {
        const generationKey = `pr/${args.actionId}/${source.headSha}`;
        const [discussion, findingReplies, repositoryLessons] =
          await conversation;
        // A retry or fallback run gets its own billing key, so it never
        // replays the failed attempt's checkpoint, and reuses the sources
        // already read.
        const sourceCache = new Map<string, string>();
        const runKey = batched
          ? `${generationKey}/batch/${page}/${group + 1}`
          : generationKey;
        const review = (
          attempt?: "retry" | "openai",
          route = rawAiProvider,
        ) => {
          // Each attempt records only its own trace.
          record.trace.length = 0;
          const provider = createMeteredProvider(ctx, {
            userId: initial.repository.userId,
            repositoryId: initial.repository._id,
            ticketActionId: args.actionId,
            generationKey: attempt ? `${runKey}/${attempt}` : runKey,
            operation: "pull-request-review",
            provider: route,
            requirePendingTicketAction: true,
            beforeProviderStart: ensureCurrent,
            activeProviderWaitMs: REVIEW_ACTIVE_PROVIDER_WAIT_MS,
          });
          // The metered route is the one that switches to the fallback provider.
          record.provider = provider;
          return reviewWithContext({
            startedAt,
            discussion,
            findingReplies,
            repositoryLessons,
            trace: (event) => record.trace.push(event),
            secondLooks: !verificationOnly,
            provider,
            batchGroup: batched,
            allowSuggestions:
              initial.repository.settings.pullRequestSuggestionsEnabled !==
              false,
            repository: access.githubRepo,
            title: source.title,
            body: source.body,
            files: selected,
            paths,
            basePaths,
            guard: ensureCurrent,
            sourceCache,
            read: (path, ref) =>
              ref === "head"
                ? readReviewSource(
                    access,
                    path,
                    data.headSha,
                    data.files.find((file) => file.filename === path),
                    () => windowedPaths.add(path),
                  )
                : readReviewSource(access, path, data.baseSha),
          });
        };
        if (discussion) run.discussionEntries = discussion.length;
        const { result, recovered } = await reviewGroup({
          review,
          provider: rawAiProvider,
          startedAt,
          batched,
          continuation: kind === "continuation",
          // Files Claude declined in a coverage pass are its only files.
          declined:
            kind === "continuation" &&
            selected.every((file) => tally.refusedPaths.has(file.filename)),
          files: selected,
          tally,
          record,
          ensureCurrent,
        });
        // A batch group reads no discussion; a single review's requests wait
        // in the batch state for the post after its continuation.
        openRequests =
          kind === "continuation"
            ? (previous?.openRequests ?? [])
            : result.openRequests;
        // A declined coverage pass is recorded like a declined group.
        record.refusal ??= result.refusalCategory;
        run.findings = result.findings.length;
        run.openRequests = result.openRequests.length;
        const counts = addGroup(
          tally,
          selected,
          result,
          windowedPaths,
          // Declined files go to the continuation only when another model
          // can review them.
          declineFallback(rawAiProvider) !== undefined,
        );
        run.inspectedFiles = counts.inspected;
        run.uncoveredFiles = counts.uncovered;
        if (recovered) tally.fallbackFiles += run.inspectedFiles;
      }
      const nextBatch =
        kind !== "batch"
          ? undefined
          : group + 1 < groups.length
            ? { page, group: group + 1 }
            : fileKeys.size < data.changedFiles
              ? { page: page + 1, group: 0 }
              : undefined;
      // A batched review's hold already covers the continuation; a single
      // review holds one batch for it, and goes without when it cannot.
      const holdContinuation = async () =>
        kind === "batch" ||
        (
          await ctx
            .runMutation(
              internal.pullRequests.internalMutation.reserveBatchedReviewQuota,
              {
                actionId: args.actionId,
                userKey: usesUserKey(rawAiProvider),
                batches: 1,
              },
            )
            .catch(() => undefined)
        )?.reserved === true;
      // Files the passes left get one continuation once nothing else is left.
      const next =
        nextBatch ??
        (kind !== "continuation" &&
        !verificationOnly &&
        tally.leftoverPaths.size > 0 &&
        (await holdContinuation())
          ? CONTINUATION
          : undefined);
      // What the next run builds on. A single review followed by the
      // continuation is saved as a first batch with its own file count and
      // follow-up scope.
      const progress = () => {
        switch (kind) {
          case "single":
            return {
              changedFiles: presentFiles(data.files).length,
              remainingBatches: 1,
              scope:
                scoped && since
                  ? {
                      since: since.headSha,
                      paths: data.files.map((f) => f.filename),
                      removedFiles: leftDiff,
                    }
                  : undefined,
            };
          case "continuation":
            return {
              changedFiles: previous?.changedFiles ?? data.changedFiles,
              remainingBatches: 0,
              scope: batchScope,
            };
          case "batch":
            return {
              changedFiles: data.changedFiles,
              remainingBatches:
                next === CONTINUATION
                  ? 1
                  : next
                    ? groups.length -
                      group -
                      1 +
                      minimumReviewBatches(data.changedFiles - fileKeys.size)
                    : 0,
              scope: batchScope,
            };
        }
      };
      // Base guide reads do not count: some changed file must be inspected.
      if (batched && !next && tally.inspectedFiles === 0)
        throw new UninspectedReviewError(tally.skippedFiles === 0);
      if (batched) tally.findings.sort(byPriority);
      stage = "Final source validation";
      await ensureCurrent();
      if (
        !sameSource(await getPullRequest(access, pr.number), verificationOnly)
      )
        throw new Error(
          "Pull request changed during review" satisfies LifecycleChange,
        );
      const {
        findings,
        refusedPaths,
        fallbackFiles,
        excludedPaths,
        filesRead,
      } = tally;
      await ctx.runMutation(internal.pullRequests.internalMutation.propose, {
        actionId: args.actionId,
        source,
        page: args.page,
        group: args.group,
        next,
        findings: findings.slice(0, MAX_REVIEW_FINDINGS),
        ...(openRequests.length ? { openRequests } : {}),
        refusedPaths: [...refusedPaths].slice(0, REVIEW_COVERAGE_PREVIEW),
        ...(fallbackFiles ? { fallbackFiles } : {}),
        excludedPaths: [...excludedPaths].slice(
          0,
          batched ? REVIEW_COVERAGE_PREVIEW : undefined,
        ),
        filesRead: [...filesRead].slice(
          0,
          batched ? REVIEW_COVERAGE_PREVIEW : undefined,
        ),
        recoveredPatches: findingPatches(
          findings.slice(0, MAX_REVIEW_FINDINGS),
          new Map([
            ...(previous?.recoveredPatches ?? []).map(
              ({ path, patch }) => [path, patch] as const,
            ),
            ...data.recoveredPatches,
          ]),
        ),
        ...(batched || next
          ? {
              batchProgress: batchProgress(tally, {
                ...progress(),
                mergeBaseSha: data.baseSha,
                pageLayout,
              }),
            }
          : {
              // Findings past the cap never become threads.
              ...(findings.length > MAX_REVIEW_FINDINGS
                ? { findingCount: findings.length }
                : {}),
              mergeBaseSha: data.baseSha,
              ...(tally.refusalCategories.size
                ? { refusalCategories: [...tally.refusalCategories] }
                : {}),
              coverage: {
                changedFiles: presentFiles(data.files).length,
                uncoveredFiles: tally.uncoveredFiles,
                ...(scoped
                  ? {
                      since: since?.headSha,
                      ...(leftDiff ? { removedFiles: leftDiff } : {}),
                    }
                  : {}),
              },
            }),
      });
      await recordRun();
    } catch (error) {
      await recordRun(error);
      // The review before the continuation is finished, so a continuation
      // that fails posts it with its own files reported as not reviewed. A
      // push or close still cancels the review, and an unclear provider
      // outcome still fails it.
      if (
        continuation &&
        !isLifecycleChange(error) &&
        !isAmbiguousProviderOutcome(error) &&
        (await ctx.runMutation(
          internal.pullRequests.internalMutation.endContinuation,
          { actionId: args.actionId },
        ))
      )
        return;
      // Do not persist provider bodies, source snippets or credentials in errors.
      if (continuation) stage = `${stage} (review continuation)`;
      else if (batched)
        stage = `${stage} (review batch ${page}${group ? `, part ${group + 1}` : ""})`;
      await ctx.runMutation(internal.pullRequests.internalMutation.finish, {
        actionId: args.actionId,
        stage: "generation",
        cancelled: isLifecycleChange(error),
        page: args.page,
        group: args.group,
        ...generationFailure(error, stage),
      });
    }
  },
});

function botLogin() {
  return `${getConfiguredGitHubAppSlug() ?? ""}[bot]`;
}
function isGitdogLogin(login: string) {
  return (
    login.toLowerCase().replace(/\[bot\]$/, "") ===
    botLogin().replace(/\[bot\]$/, "")
  );
}
/** This review if it was already posted, and Gitdog's standing approvals. */
async function ownReviews(
  access: VerifiedRepositoryAccess,
  number: number,
  marker: string | null,
  sha: string,
): Promise<{
  prior: Review | null;
  approvals: Review[];
  changesRequested: boolean;
}> {
  let prior: Review | null = null;
  const approvals: Review[] = [];
  // Each other reviewer's latest decision; a comment alone does not change it.
  const decisions = new Map<string, string>();
  const result = () => ({
    prior,
    approvals,
    changesRequested: [...decisions.values()].includes("CHANGES_REQUESTED"),
  });
  for (let page = 1; page <= 5; page++) {
    const reviews = await readReviewJson<Review[]>(
      access,
      `/pulls/${number}/reviews?per_page=100&page=${page}`,
      "Reconcile pull request review",
    );
    if (!Array.isArray(reviews))
      throw new Error("Review history is unavailable");
    for (const r of reviews) {
      if (r.user?.type !== "Bot" || r.user.login.toLowerCase() !== botLogin()) {
        if (
          r.user?.login &&
          r.state &&
          ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)
        )
          decisions.set(r.user.login.toLowerCase(), r.state);
        continue;
      }
      if (marker && r.body?.includes(marker) && r.commit_id === sha)
        prior ??= r;
      if (r.state === "APPROVED") approvals.push(r);
    }
    if (reviews.length < 100) return result();
  }
  throw new Error("Review history exceeded the reconciliation limit");
}
/**
 * An earlier approval no longer holds once a review of newer changes does not
 * approve. Dismissing is best effort: the new review is already posted.
 */
async function dismissApprovals(
  access: VerifiedRepositoryAccess,
  number: number,
  approvals: Review[],
  message: string,
  // Only approvals posted before this review id; a newer one stands.
  before = Number.MAX_SAFE_INTEGER,
): Promise<number[]> {
  const kept: number[] = [];
  // Bounded, so a degraded GitHub cannot hold a posted review past expiry.
  for (const approval of approvals.filter((a) => a.id < before).slice(0, 5))
    await fetchGitHubAppJsonWithRetry(
      `${root(access)}/pulls/${number}/reviews/${approval.id}/dismissals`,
      access.token,
      "Dismiss earlier approval",
      {
        method: "PUT",
        jsonBody: { message },
      },
    ).catch((error) => {
      kept.push(approval.id);
      console.warn(
        "Earlier Gitdog approval could not be dismissed:",
        error instanceof Error ? error.message : "unknown error",
      );
    });
  return kept;
}
/**
 * Whether the repository trusts the pull request's author. A stranger writes
 * the title, description, diff and comments a review reads, and can ask for
 * reviews, so a clean review of their pull request never approves it.
 */
function hasTrustedAuthor(pr: PullRequest): boolean {
  // GitHub sends the association with the pull request itself.
  return isTrustedAssociation(pr.author_association);
}
export const publish = internalAction({
  args: {
    actionId: v.id("ticketActions"),
    manual: v.boolean(),
    attempt: v.optional(v.number()),
  },
  handler: async (
    ctx,
    { attempt = 0, ...args },
  ): Promise<{ success: boolean; reason?: string }> => {
    let claimed: number | false = false;
    const delivery = { mayHavePosted: false };
    try {
      const initial = await ctx.runQuery(
        internal.pullRequests.internalQuery.get,
        { actionId: args.actionId },
      );
      if (
        !initial ||
        initial.action.reviewVerificationOnly === true ||
        initial.action.status !==
          (args.manual ? "pending_approval" : "approved")
      ) {
        await ctx.runMutation(
          internal.pullRequests.internalMutation
            .observeAfterUnclaimedPublication,
          args,
        );
        return {
          success: false,
          reason: "Review is not ready for publication",
        };
      }
      const source = sourceOf(initial.action.proposedChanges?.source);
      const access = await runReviewRequest(
        { operation: "Verify GitHub App repository access" },
        () => resolveVerifiedRepositoryAccess(ctx, initial.repository._id),
      );
      const live = await getPullRequest(access, initial.ticket.githubNumber);
      if (!sameSource(live))
        throw new Error(
          "Pull request changed after the review was generated" satisfies LifecycleChange,
        );
      // A dropped push is fine, but a force push that removed the reviewed
      // commit would make GitHub refuse the review after it is claimed.
      if (live.head.sha !== source.headSha) {
        const { status } = await readReviewJson<{ status: string }>(
          access,
          `/compare/${source.headSha}...${live.head.sha}?per_page=1`,
          "Read pull request history",
        );
        if (status !== "ahead" && status !== "identical")
          throw new Error(
            "Pull request changed after the review was generated" satisfies LifecycleChange,
          );
      }
      const proposal = parseReviewProposal(initial.action.proposedChanges);
      const { findings, findingCount, openRequests } = proposal;
      await revalidateEvidence(
        access,
        pinned(live, source),
        findings,
        proposal.recoveredPatches,
      );
      const marker = `<!-- gitdog-pr-review:${args.actionId} -->`;
      const { prior, approvals, changesRequested } = await ownReviews(
        access,
        live.number,
        marker,
        source.headSha,
      );
      // Read before claiming, so a slow read never delays a claimed post.
      // A failed read is no reason to fail a review that is ready.
      // Another reviewer's open thread or standing request for changes also
      // keeps a clean review from approving. A review that cannot approve
      // anyway skips the reads.
      const mayApprove =
        hasTrustedAuthor(live) &&
        findings.length === 0 &&
        openRequests.length === 0 &&
        canApproveReview(0, proposal.coverageComplete);
      const threadsOpen = mayApprove
        ? changesRequested ||
          (await hasUnresolvedThreads(access, live.number).catch(() => true))
        : true;
      const authorMayPush =
        !threadsOpen &&
        live.head.sha === source.headSha &&
        initial.ticket.pullRequestDroppedAt === undefined &&
        // A trusted author may still be unable to push; asked before the
        // review is claimed.
        (await canPush(access, live.user.login, live.author_association));
      if (
        isNoChangeFollowUp(proposal, findings.length) &&
        (threadsOpen ||
          live.head.sha !== source.headSha ||
          initial.ticket.pullRequestDroppedAt !== undefined)
      ) {
        await ctx.runMutation(
          internal.pullRequests.internalMutation.completeUnposted,
          { actionId: args.actionId },
        );
        return { success: true };
      }
      claimed = await ctx.runMutation(
        internal.pullRequests.internalMutation.claim,
        args,
      );
      if (!claimed) {
        await ctx.runMutation(
          internal.pullRequests.internalMutation
            .observeAfterUnclaimedPublication,
          args,
        );
        return {
          success: false,
          reason: "Review approval or repository settings changed",
        };
      }
      // An approval no longer holds once a review finds issues. The review
      // is already on GitHub, so a dismissal that fails is recorded, never
      // turned into a failed review.
      const finishPublished = async (
        review: Pick<Review, "id" | "html_url">,
        reviewAccess: VerifiedRepositoryAccess,
        inlineFindings: boolean | undefined,
      ) => {
        const kept =
          findingCount > 0 || openRequests.length > 0
            ? await dismissApprovals(
                reviewAccess,
                live.number,
                approvals,
                `A newer Gitdog review found issues: ${review.html_url}`,
                review.id,
              )
            : [];
        await ctx.runMutation(internal.pullRequests.internalMutation.finish, {
          actionId: args.actionId,
          stage: "publication",
          claimedAt: claimed || undefined,
          reviewId: review.id,
          reviewUrl: review.html_url,
          inlineFindings,
          ...(kept.length ? { keptApprovals: kept } : {}),
        });
        return { success: true };
      };
      if (prior) {
        if (prior.state === "APPROVED")
          await ctx.runMutation(
            internal.pullRequests.internalMutation.markApproval,
            { actionId: args.actionId },
          );
        return await finishPublished(prior, access, undefined);
      }
      const current = await guard(
        ctx,
        args.actionId,
        source,
        "publication",
        args.manual,
      );
      const latest = await getPullRequest(current.access, live.number);
      if (!sameSource(latest))
        throw new Error(
          "Pull request changed before publication" satisfies LifecycleChange,
        );
      const posted = await runReviewRequest(
        { operation: "Publish GitHub review" },
        async () => {
          // Approve only a trusted author's fully covered changes with no
          // finding left open, including one an earlier Gitdog review
          // raised, and only while the reviewed commit is still the PR head.
          const approve =
            hasTrustedAuthor(latest) &&
            canApproveReview(findingCount, proposal.coverageComplete) &&
            !threadsOpen &&
            // A reviewer's request the change does not make yet is open too.
            openRequests.length === 0 &&
            latest.head.sha === source.headSha &&
            current.state.ticket.pullRequestDroppedAt === undefined &&
            authorMayPush;
          // Recorded before posting, so an approval whose outcome is unclear
          // is still withdrawn after a later push.
          if (approve)
            await ctx.runMutation(
              internal.pullRequests.internalMutation.markApproval,
              { actionId: args.actionId },
            );
          const noChange = isNoChangeFollowUp(proposal, findingCount);
          if (noChange && !approve) return null;
          return await postReview(
            current.access,
            {
              number: live.number,
              headSha: source.headSha,
              marker,
              proposal,
              suggestions:
                current.state.repository.settings
                  .pullRequestSuggestionsEnabled !== false,
              approve,
              noChange,
            },
            delivery,
          );
        },
      );
      if (!posted) {
        await ctx.runMutation(
          internal.pullRequests.internalMutation.completeUnposted,
          { actionId: args.actionId, claimedAt: claimed || undefined },
        );
        return { success: true };
      }
      return await finishPublished(
        posted,
        current.access,
        posted.inlineFindings,
      );
    } catch (error) {
      // Nothing was posted yet, so the finished review is kept for another try.
      if (!claimed && isTransientGitHubFailure(error)) {
        if (args.manual)
          return {
            success: false,
            reason:
              "GitHub could not be read, so nothing was posted. The review still waits for your approval; try again in a few minutes.",
          };
        if (attempt < GITHUB_RETRIES) {
          await ctx.runMutation(
            internal.pullRequests.internalMutation.retryPublication,
            { actionId: args.actionId, attempt },
          );
          return {
            success: false,
            reason: "GitHub could not be read; the post is tried again",
          };
        }
      }
      await ctx.runMutation(internal.pullRequests.internalMutation.finish, {
        actionId: args.actionId,
        stage: claimed ? "publication" : "preflight",
        // A pull request that moved on before anything could be posted was
        // cancelled.
        cancelled: !delivery.mayHavePosted && isLifecycleChange(error),
        claimedAt: claimed || undefined,
        error: !claimed
          ? "Review is stale or GitHub access is unavailable; no review was published"
          : delivery.mayHavePosted
            ? "GitHub publication outcome requires inspection; no automatic retry was performed"
            : "GitHub did not accept the review; no review was published",
        ...(claimed && delivery.mayHavePosted
          ? { reviewFailureKind: "publication_unconfirmed" as const }
          : {}),
        reviewFailureDetails: reviewFailureDetails(
          error,
          claimed ? "Review publication" : "Publication preflight",
        ),
      });
      return {
        success: false,
        reason:
          "Review could not be safely published. Inspect the PR and its current commit.",
      };
    }
  },
});

/**
 * Withdraw Gitdog's approvals of commits older than the PR head after a push.
 * The ticket forgets the approval only once this ran, so a failure left after
 * the retries is tried again on the next push.
 */
export const dismissStaleApproval = internalAction({
  args: {
    repositoryId: v.id("repositories"),
    number: v.number(),
    ticketId: v.id("tickets"),
    staleSha: v.string(),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, { attempt = 0, ...args }): Promise<void> => {
    try {
      // Its own approval is the one thing Gitdog still takes back on a paused
      // repository.
      const access = await resolveVerifiedRepositoryAccess(
        ctx,
        args.repositoryId,
        { allowPaused: true },
      );
      const pr = await getPullRequest(access, args.number);
      const { approvals } = await ownReviews(access, args.number, null, "");
      // An approval of the current head is a newer review's; keep it.
      const stale = approvals.filter(
        (approval) => approval.commit_id !== pr.head.sha,
      );
      const ticket = await ctx.runQuery(
        internal.tickets.internalQuery.getById,
        { ticketId: args.ticketId },
      );
      const { isActive, settings } = access.repository;
      const takesCommands =
        isActive &&
        settings.pullRequestReviewsEnabled === true &&
        ticket?.deletedAt === undefined;
      const kept = await dismissApprovals(
        access,
        args.number,
        stale,
        `New commits were pushed after the commit Gitdog approved.${
          takesCommands
            ? ` Comment @${getConfiguredGitHubAppSlug() ?? "gitdogai"} review to review them.`
            : ""
        }`,
      );
      // Remembered until GitHub accepts every dismissal, including any past
      // the per-run cap, and while GitHub still names the approved commit as
      // the head: it can lag behind a push.
      if (!kept.length && stale.length <= 5 && pr.head.sha !== args.staleSha) {
        await ctx.runMutation(
          internal.pullRequests.internalMutation.forgetApproval,
          { ticketId: args.ticketId, staleSha: args.staleSha },
        );
        return;
      }
    } catch (error) {
      if (attempt >= GITHUB_RETRIES) throw error;
    }
    if (attempt < GITHUB_RETRIES)
      await ctx.scheduler.runAfter(
        githubRetryDelayMs(attempt),
        internal.pullRequests.internalAction.dismissStaleApproval,
        { ...args, attempt: attempt + 1 },
      );
  },
});

/** Best effort: the review runs whether or not GitHub takes the comment. */
async function postReviewingStatus(
  ctx: ActionCtx,
  access: VerifiedRepositoryAccess,
  state: {
    action: Doc<"ticketActions">;
    ticket: Doc<"tickets">;
  },
  data: { changedFiles: number },
) {
  const slug = getConfiguredGitHubAppSlug();
  if (!slug) return;
  const body = reviewStatusBody(
    {
      ...state.action,
      proposedChanges: {
        ...state.action.proposedChanges,
        changedFiles: data.changedFiles,
      },
    },
    slug,
  );
  if (!body) return;
  try {
    const commentId = await addIssueComment(
      access.owner,
      access.repo,
      state.ticket.githubNumber,
      body,
      access.token,
    );
    await ctx.runMutation(
      internal.pullRequests.internalMutation.recordStatusComment,
      { actionId: state.action._id, commentId, reviewing: true },
    );
  } catch (error) {
    console.warn(
      "Review status comment could not be posted:",
      error instanceof Error ? error.message : "unknown error",
    );
  }
}

async function reply(
  access: VerifiedRepositoryAccess,
  number: number,
  body: string,
) {
  await addIssueComment(access.owner, access.repo, number, body, access.token);
}

export type PullRequestCommandResult =
  | {
      command: "review" | "full_review";
      status:
        | "started"
        | "running"
        | "up_to_date"
        | "unavailable"
        | "closed"
        | "bot_author"
        | "awaiting_approval"
        | "stale"
        | "not_allowed";
      headSha?: string;
      // The review a "started" request queued.
      actionId?: Id<"ticketActions"> | null;
    }
  | { command: "resolve"; resolved: number; open: number };

/**
 * Run a review, full review or resolve command on a pull request. Comment
 * commands and the CLI share this, so both behave the same.
 */
export async function runPullRequestCommand(
  ctx: ActionCtx,
  access: VerifiedRepositoryAccess,
  repositoryId: Id<"repositories">,
  number: number,
  command: "review" | "full_review" | "resolve",
): Promise<PullRequestCommandResult> {
  if (command === "resolve")
    return {
      command,
      ...(await resolveOwnThreads(access, number, botLogin())),
    };
  // Stamped before the read, so a push observed meanwhile wins.
  const observedAt = Date.now();
  const pr = await getPullRequest(access, number);
  if (isBotPullRequestAuthor(pr.user))
    return { command, status: "bot_author", headSha: pr.head.sha };
  if (pr.state !== "open" || pr.draft)
    return { command, status: "closed", headSha: pr.head.sha };
  const result = await ctx.runMutation(
    internal.pullRequests.internalMutation.requestReview,
    {
      repositoryId,
      number,
      observedAt,
      author: pr.user.login,
      open: true,
      snapshot: {
        headSha: pr.head.sha,
        baseSha: pr.base.sha,
        title: pr.title,
        body: pr.body ?? "",
      },
      full: command === "full_review",
    },
  );
  return {
    command,
    status: result.status,
    headSha: pr.head.sha,
    actionId: result.actionId,
  };
}

/** The reply a command comment gets on the pull request. */
export function commandReply(
  result: PullRequestCommandResult,
  slug: string,
): string {
  const mention = `@${slug}`;
  if (result.command === "resolve")
    return result.open === 0
      ? "**No open Gitdog review threads to resolve.**"
      : result.resolved === result.open
        ? `**Resolved ${result.resolved} Gitdog review ${result.resolved === 1 ? "thread" : "threads"}.**`
        : `**Resolved ${result.resolved} of ${result.open} Gitdog review threads.** GitHub refused the rest; try again or resolve them on GitHub.`;
  switch (result.status) {
    case "started":
      return `**${result.command === "full_review" ? "Full review" : "Review"} started** for ${result.headSha}`;
    case "running":
      return `**A review is already running.** Comment \`${mention} review\` again once it is posted.`;
    case "up_to_date":
      return `**Already reviewed** ${result.headSha}\n\nA collaborator can comment \`${mention} full review\` to review the whole pull request again.`;
    case "closed":
      return "**Review not started**\n\nGitdog reviews open pull requests that are ready for review.";
    case "bot_author":
      return "**Review not started**\n\nGitdog does not review pull requests opened by bots, such as Dependabot.";
    case "awaiting_approval":
      return "**A review of this commit is waiting for approval.** The repository owner can post it from Gitdog.";
    case "stale":
      return `**Review not started**\n\nGitdog is processing a newer update to this pull request. Comment \`${mention} review\` again in a moment.`;
    case "not_allowed":
      return (
        "**Full review not started**\n\nOnly repository collaborators can request a full review. The pull request author can comment `" +
        mention +
        " review`."
      );
    default:
      return "**Review not started**\n\nPull request reviews are not available for this repository right now.";
  }
}

/** Run one "@gitdogai <command>" comment on a pull request and answer it. */
export const runCommand = internalAction({
  args: {
    repositoryId: v.id("repositories"),
    number: v.number(),
    command: v.union(
      v.literal("review"),
      v.literal("full_review"),
      v.literal("resolve"),
      v.literal("help"),
      v.literal("pause_now"),
      // A refused full review, and a refused resolve.
      v.literal("not_allowed"),
      v.literal("resolve_not_allowed"),
    ),
    login: v.string(),
  },
  handler: async (ctx, args): Promise<void> => {
    const slug = getConfiguredGitHubAppSlug();
    if (!slug) return;
    const access = await resolveVerifiedRepositoryAccess(
      ctx,
      args.repositoryId,
    );
    switch (args.command) {
      case "pause_now":
        return reply(
          access,
          args.number,
          `**Commands paused**\n\n@${args.login} sent too many Gitdog commands, so commands from this account are paused on this repository for 24 hours.`,
        );
      case "help":
        return reply(access, args.number, helpText(slug));
      case "not_allowed":
        return reply(
          access,
          args.number,
          commandReply({ command: "full_review", status: "not_allowed" }, slug),
        );
      case "resolve_not_allowed":
        return reply(
          access,
          args.number,
          "**Review threads not resolved**\n\nOnly repository collaborators can ask Gitdog to resolve its review threads.",
        );
      default: {
        const result = await runPullRequestCommand(
          ctx,
          access,
          args.repositoryId,
          args.number,
          args.command,
        ).catch(async (error) => {
          // A command that could not run says so instead of going silent.
          await reply(
            access,
            args.number,
            "**Command not completed**\n\nGitdog could not reach GitHub or the review queue. Try again in a few minutes.",
          ).catch(() => undefined);
          throw error;
        });
        // A started review announces itself in its status comment.
        if (result.command !== "resolve" && result.status === "started") return;
        return reply(access, args.number, commandReply(result, slug));
      }
    }
  },
});

// GitHub answers 404 for a comment that someone deleted.
const isMissingComment = (error: unknown) =>
  error instanceof Error && error.message.endsWith("(HTTP 404)");

/**
 * Bring a review's status comment up to date once its outcome is known: post
 * one for a failure or a no-change follow-up that has none yet, and
 * otherwise edit it in place. A running review is left alone; its comment
 * already says so.
 */
export const settleStatusComment = internalAction({
  args: {
    actionId: v.id("ticketActions"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<void> => {
    const slug = getConfiguredGitHubAppSlug();
    if (!slug) return;
    const read = () =>
      ctx.runQuery(internal.pullRequests.internalQuery.get, {
        actionId: args.actionId,
      });
    // Whether this state changes the pull request at all, decided before
    // any GitHub token is fetched.
    type Plan =
      | { remove: true; commentId: number }
      | { remove?: undefined; body: string; commentId: number | undefined };
    const plan = (
      state: NonNullable<Awaited<ReturnType<typeof read>>>,
    ): Plan | null => {
      const { action } = state;
      if (
        action.reviewVerificationOnly === true ||
        action.status === "pending" ||
        action.status === "approved"
      )
        return null;
      // A posted review is the result itself, so its status comment goes
      // away instead of repeating it.
      if (
        action.status === "completed" &&
        action.executionResult?.published === true
      )
        return action.statusCommentId !== undefined
          ? { remove: true, commentId: action.statusCommentId }
          : null;
      const body = reviewStatusBody(action, slug);
      if (!body) return null;
      if (action.statusCommentId !== undefined)
        return { body, commentId: action.statusCommentId };
      // Only something a reader is waiting on gets a new comment: a failure
      // worth retrying or a requested no-change result, while reviews stay on.
      const wanted =
        action.status === "failed"
          ? !isCancelledReview(action)
          : action.executionResult?.reason === "no_new_changes" &&
            action.reviewRequested === true;
      return wanted &&
        state.ticket.status === "open" &&
        state.repository.settings.pullRequestReviewsEnabled === true
        ? { body, commentId: undefined }
        : null;
    };
    let posting = false;
    try {
      const first = await read();
      if (!first || !plan(first)) return;
      const access = await resolveVerifiedRepositoryAccess(
        ctx,
        first.repository._id,
      );
      // Re-read right before writing, so a late settle never overwrites a
      // newer outcome with an older one.
      const state = await read();
      let next = state && plan(state);
      if (!state || !next) return;
      const { action } = state;
      // An automatic review that failed counts toward the daily allowance
      // whether it edits its comment or needs a new one.
      const automaticFailure =
        action.reviewRequested !== true &&
        action.status === "failed" &&
        !isCancelledReview(action);
      if (next.remove) {
        await deleteIssueComment(
          access.owner,
          access.repo,
          next.commentId,
          access.token,
        );
        await ctx.runMutation(
          internal.pullRequests.internalMutation.forgetStatusComment,
          { actionId: args.actionId, commentId: next.commentId },
        );
        return;
      }
      if (next.commentId !== undefined) {
        const commentId = next.commentId;
        const deleted = await updateIssueComment(
          access.owner,
          access.repo,
          commentId,
          next.body,
          access.token,
        ).then(
          () => false,
          (error: unknown) => {
            if (!isMissingComment(error)) throw error;
            return true;
          },
        );
        if (!deleted) {
          if (automaticFailure)
            await ctx.runMutation(
              internal.pullRequests.internalMutation.stampAutomaticNotice,
              { ticketId: state.ticket._id },
            );
          return;
        }
        // Someone deleted the comment: forget it, and post the outcome
        // again only when it is one a reader still waits on.
        await ctx.runMutation(
          internal.pullRequests.internalMutation.forgetStatusComment,
          { actionId: args.actionId, commentId },
        );
        next = plan({
          ...state,
          action: { ...action, statusCommentId: undefined },
        });
        if (!next || next.remove) return;
      }
      if (
        automaticFailure &&
        !(await ctx.runMutation(
          internal.pullRequests.internalMutation.claimAutomaticNotice,
          { ticketId: state.ticket._id, actionId: args.actionId },
        ))
      )
        return;
      posting = true;
      const commentId = await addIssueComment(
        access.owner,
        access.repo,
        state.ticket.githubNumber,
        next.body,
        access.token,
      );
      const recorded = await ctx.runMutation(
        internal.pullRequests.internalMutation.recordStatusComment,
        { actionId: args.actionId, commentId },
      );
      // A concurrent settle posted first, so this comment is a duplicate.
      if (!recorded)
        await deleteIssueComment(
          access.owner,
          access.repo,
          commentId,
          access.token,
        );
    } catch (error) {
      // GitHub or the installation may be briefly unavailable. Settle again
      // later, as observe does, so the comment is not left saying
      // "Reviewing" for good. A post is never repeated: GitHub may have
      // created the comment before the request failed.
      const attempt = args.attempt ?? 0;
      if (posting || attempt >= GITHUB_RETRIES) throw error;
      await ctx.scheduler.runAfter(
        githubRetryDelayMs(attempt),
        internal.pullRequests.internalAction.settleStatusComment,
        { actionId: args.actionId, attempt: attempt + 1 },
      );
    }
  },
});
