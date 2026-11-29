import type { VerifiedRepositoryAccess } from "../github/repositoryIdentity";
import {
  BATCH_REVIEW_THRESHOLD,
  changedSince,
  PullRequestDiffBudgetError,
  readReviewFile,
  REVIEW_DIFF_BUDGET,
  snapshot,
  splitReviewDiff,
  type PullRequest,
} from "./github";
import { runReviewRequest } from "./errors";
import { hasReviewablePatch, type ChangedFile } from "./review";

// What a review reads from a pull request: which part of its diff, and its
// source files at a commit.

export function readReviewSource(
  access: VerifiedRepositoryAccess,
  path: string,
  commit: string,
  changed?: ChangedFile,
  onWindowed?: () => void,
  windowFrom?: number,
) {
  return runReviewRequest(
    { operation: "Read GitHub source file", file: { path, commit } },
    () => readReviewFile(access, path, commit, changed, onWindowed, windowFrom),
  );
}

export type ReviewSnapshot = Awaited<ReturnType<typeof snapshot>>;

// A follow-up batched over only the files changed since the earlier review
// at `since`, chosen by its first batch so every batch reads the same set.
export type BatchScope = {
  since: string;
  paths: string[];
  // Files that left the PR diff since then, which nothing reviews.
  removedFiles: number;
};

// Whether any file keeps a diff to review once oversized diffs are dropped.
export const hasReviewableDiff = (files: ChangedFile[]) =>
  splitReviewDiff(files).flat().some(hasReviewablePatch);

// The files a review can cover: a removed file has nothing to review.
export const presentFiles = (files: ChangedFile[]) =>
  files.filter((f) => f.status !== "removed");

/**
 * A push after a finished review covers only the files it changed: in one
 * review when they fit, otherwise in batches of just those files. Undefined
 * when no valid scope exists and the whole pull request is reviewed.
 */
export async function scopeFollowUp(
  access: VerifiedRepositoryAccess,
  pr: PullRequest,
  since: { headSha: string; mergeBaseSha: string },
  verificationOnly: boolean,
): Promise<
  | {
      // Files that left the PR diff since the earlier review: a file the PR
      // added and then deleted, or one reverted to base.
      leftDiff: number;
      scoped?: ReviewSnapshot;
      batchScope?: BatchScope;
    }
  | undefined
> {
  const scope = await changedSince(access, since, pr);
  const candidate =
    scope &&
    (await snapshot(access, pr, verificationOnly, {
      findingPaths: scope.paths,
    }));
  // The scope is only valid against the merge base it was built on.
  if (!scope || !candidate || candidate.baseSha !== scope.mergeBaseSha)
    return undefined;
  const now = new Set(candidate.files.map((f) => f.filename));
  const leftDiff = scope.previous
    ? [...scope.paths].filter(
        (path) => scope.previous!.has(path) && !now.has(path),
      ).length
    : // Unknown earlier diff: treat it as changed.
      1;
  // Nothing reviewable needs no batches: it is reported at once.
  if (
    (candidate.files.length <= BATCH_REVIEW_THRESHOLD &&
      JSON.stringify(candidate.files).length <= REVIEW_DIFF_BUDGET) ||
    !hasReviewableDiff(candidate.files)
  )
    return { leftDiff, scoped: candidate };
  return {
    leftDiff,
    batchScope: {
      since: since.headSha,
      // Only the PR files in scope, so each batch rewrites a short list.
      paths: candidate.files.map((f) => f.filename),
      removedFiles: leftDiff,
    },
  };
}

/**
 * The diff this run reviews: a follow-up's scoped files, one page of a
 * batched review, or the whole pull request. A diff over the single-review
 * budget is reviewed in batches instead, which `batched` then reports.
 */
export async function readReviewDiff(
  access: VerifiedRepositoryAccess,
  pr: PullRequest,
  verificationOnly: boolean,
  run: {
    scoped: ReviewSnapshot | undefined;
    batched: boolean;
    page: number;
    batchScope: BatchScope | undefined;
  },
): Promise<{ data: ReviewSnapshot; batched: boolean }> {
  const { scoped, batched, page, batchScope } = run;
  if (scoped) return { data: scoped, batched };
  if (batched)
    return {
      data: await snapshot(access, pr, verificationOnly, {
        page,
        ...(batchScope ? { findingPaths: new Set(batchScope.paths) } : {}),
      }),
      batched,
    };
  try {
    return { data: await snapshot(access, pr, verificationOnly), batched };
  } catch (error) {
    if (!(error instanceof PullRequestDiffBudgetError)) throw error;
    const paged = await snapshot(access, pr, verificationOnly, { page });
    // Batches cannot help when no diff is left after the oversized ones are
    // dropped.
    if (
      paged.files.length === paged.changedFiles &&
      !hasReviewableDiff(paged.files)
    )
      throw error;
    return { data: paged, batched: true };
  }
}
