import type { Doc } from "../_generated/dataModel";
import {
  hasReviewablePatch,
  REVIEW_COVERAGE_PREVIEW,
  type ChangedFile,
  type Finding,
} from "./review";
import { joinReviewGroup } from "./github";
import { CONTINUATION_FILES } from "./limits";
import { presentFiles, type BatchScope } from "./scope";
import type { ReviewResult } from "./session";

type BatchResult = NonNullable<Doc<"ticketActions">["reviewBatch"]>["result"];

// What a review covered so far: the groups this run reviewed added to what
// the earlier batches of the same review recorded.
export type ReviewTally = {
  readonly previous: BatchResult | undefined;
  readonly findings: Finding[];
  findingCount: number;
  // Changed files read at head, and changed files left without that review.
  inspectedFiles: number;
  uncoveredFiles: number;
  // Uncovered files whose source could be read.
  skippedFiles: number;
  // Groups whose model output could not be used, and groups a safety filter
  // declined, with the files and categories it declined.
  failedGroups: number;
  refusedGroups: number;
  readonly refusedPaths: Set<string>;
  readonly refusalCategories: Set<string>;
  // Declined files the fallback model reviewed instead.
  fallbackFiles: number;
  readonly filesRead: Set<string>;
  readonly excludedPaths: Set<string>;
  // Digests of every changed file the batches have listed.
  readonly fileKeys: Set<string>;
  // Uncovered files left for the continuation group, the most important
  // first, and the size of their diffs as one review group.
  readonly leftoverPaths: Set<string>;
  leftoverChars: number;
};

export async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export function createTally(previous: BatchResult | undefined): ReviewTally {
  return {
    previous,
    findings: [...(previous?.findings ?? [])],
    findingCount: previous?.findingCount ?? 0,
    inspectedFiles: previous?.inspectedFiles ?? 0,
    uncoveredFiles: previous?.uncoveredFiles ?? 0,
    skippedFiles: previous?.skippedFiles ?? 0,
    failedGroups: previous?.failedGroups ?? 0,
    refusedGroups: previous?.refusedGroups ?? 0,
    refusedPaths: new Set(previous?.refusedPaths),
    refusalCategories: new Set(previous?.refusalCategories),
    fallbackFiles: previous?.fallbackFiles ?? 0,
    filesRead: new Set(previous?.filesRead),
    excludedPaths: new Set(previous?.excludedPaths),
    fileKeys: new Set(previous?.fileKeys),
    leftoverPaths: new Set(previous?.leftoverPaths),
    leftoverChars: previous?.leftoverChars ?? 0,
  };
}

/**
 * The continuation group reviews files the earlier groups counted as
 * uncovered but readable; they are counted again from its result.
 */
export function reopenLeftovers(tally: ReviewTally, files: ChangedFile[]) {
  for (const file of files) {
    if (!tally.leftoverPaths.has(file.filename)) continue;
    tally.uncoveredFiles--;
    tally.skippedFiles--;
    tally.excludedPaths.delete(file.filename);
  }
}

/** A group no model reviews: none of its files has a diff to review. */
export function addUnreviewable(tally: ReviewTally, files: ChangedFile[]) {
  for (const file of files) tally.excludedPaths.add(file.filename);
  // A removed file has no added code to review.
  tally.uncoveredFiles += presentFiles(files).length;
}

/**
 * Adds one reviewed group's findings and coverage, and returns how many of
 * its changed files the review inspected and left uncovered.
 */
export async function addGroup(
  tally: ReviewTally,
  files: ChangedFile[],
  result: ReviewResult,
  windowedPaths: ReadonlySet<string>,
  // Whether a fallback model can review files Claude declined.
  continueDeclined = false,
): Promise<{ inspected: number; uncovered: number }> {
  // Each review group decides windowing for its own reads, so the way each
  // quoted file was seen travels with the evidence itself.
  tally.findings.push(
    ...result.findings.map((finding) => ({
      ...finding,
      evidence: finding.evidence.map((e) =>
        e.ref === "head" ? { ...e, windowed: windowedPaths.has(e.path) } : e,
      ),
    })),
  );
  tally.findingCount += result.findings.length;
  const inspected = new Set(
    result.reads.filter((r) => r.ref === "head").map((r) => r.path),
  );
  // Only its own group decides whether a changed file is covered; another
  // group may just have failed to load it as context.
  for (const path of result.excludedPaths)
    if (
      files.some((f) => f.filename === path) ||
      !tally.fileKeys.has(await sha256Base64(path))
    )
      tally.excludedPaths.add(path);
  const counts = { inspected: 0, uncovered: 0 };
  for (const file of files) {
    if (file.status === "removed") continue;
    // A diff dropped for size was not reviewed even if its source was read.
    if (hasReviewablePatch(file) && inspected.has(file.filename)) {
      tally.inspectedFiles++;
      counts.inspected++;
      // A file declined or left out earlier is covered once it is reviewed.
      tally.refusedPaths.delete(file.filename);
      tally.excludedPaths.delete(file.filename);
    } else {
      tally.uncoveredFiles++;
      counts.uncovered++;
      if (
        hasReviewablePatch(file) &&
        !result.unreadablePaths.includes(file.filename)
      )
        tally.skippedFiles++;
    }
  }
  // A declined coverage pass is reported like a declined group until the
  // continuation reviews its files.
  for (const path of result.declinedPaths) tally.refusedPaths.add(path);
  if (result.declinedPaths.length && result.refusalCategory)
    tally.refusalCategories.add(result.refusalCategory);
  // The continuation reviews what fits one review group.
  for (const path of [
    ...result.leftoverPaths,
    ...(continueDeclined ? result.declinedPaths : []),
  ]) {
    const file = files.find((f) => f.filename === path);
    const size = file && joinReviewGroup(tally.leftoverChars, file);
    if (size === undefined || tally.leftoverPaths.size >= CONTINUATION_FILES)
      continue;
    tally.leftoverPaths.add(path);
    tally.leftoverChars = size;
  }
  for (const read of result.reads)
    tally.filesRead.add(`${read.ref}:${read.path}`);
  return counts;
}

/** What the next batch builds on, saved with this one's proposal. */
export function batchProgress(
  tally: ReviewTally,
  batch: {
    changedFiles: number;
    mergeBaseSha: string;
    remainingBatches: number;
    pageLayout: string | undefined;
    scope: BatchScope | undefined;
  },
) {
  const { previous, filesRead, excludedPaths, refusalCategories } = tally;
  return {
    changedFiles: batch.changedFiles,
    batchCount: (previous?.batchCount ?? 0) + 1,
    mergeBaseSha: batch.mergeBaseSha,
    fileKeys: [...tally.fileKeys],
    findingCount: tally.findingCount,
    inspectedFiles: tally.inspectedFiles,
    uncoveredFiles: tally.uncoveredFiles,
    ...(tally.skippedFiles ? { skippedFiles: tally.skippedFiles } : {}),
    failedGroups: tally.failedGroups,
    refusedGroups: tally.refusedGroups,
    ...(refusalCategories.size
      ? { refusalCategories: [...refusalCategories] }
      : {}),
    remainingBatches: batch.remainingBatches,
    pageLayout: batch.pageLayout,
    coverageLimited:
      previous?.coverageLimited === true ||
      filesRead.size > REVIEW_COVERAGE_PREVIEW ||
      excludedPaths.size > REVIEW_COVERAGE_PREVIEW,
    ...(batch.scope ? { scope: batch.scope } : {}),
    ...(tally.leftoverPaths.size
      ? {
          leftoverPaths: [...tally.leftoverPaths],
          leftoverChars: tally.leftoverChars,
        }
      : {}),
  };
}
