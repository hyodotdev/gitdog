import type { AiProvider } from "../_ai/model";
import { declineFallback } from "../_ai/providerResolution";
import { continuableFiles } from "./coverage";
import {
  isAccountBusy,
  isAmbiguousProviderOutcome,
  isLifecycleChange,
  isReviewGroupModelFailure,
  isReviewRefusal,
  providerFailure,
  reviewRefusalCategory,
} from "./errors";
import type { ChangedFile } from "./review";
import type { ReviewResult } from "./session";
import type { ReviewTally } from "./tally";
import type { ReviewTraceEvent } from "./workflow";

// One run's review of its files, and how a declined or unusable answer is
// recovered: a declined review runs once on the fallback model, a batch
// group's unusable answer runs once more, and a group that still fails is
// reported as uncovered while the batches already paid for are kept.

const MAX_FAILED_REVIEW_GROUPS = 2;
// A batch group whose model answer could not be used, or a review Claude
// declined, runs again once, only when it failed this early in the action.
const RETRY_START_MS = 3 * 60_000;
// More groups than this may be declined only while most groups are reviewed.
const MAX_REFUSED_REVIEW_GROUPS = 5;

// What a run tells its review record, which measures review quality.
export type RunRecord = {
  // Read when the record is written: a fallback provider reports the
  // provider that answered last.
  provider: AiProvider | undefined;
  outcome: "proposed" | "refused" | "group_failed";
  // The safety filter's category when this run was declined.
  refusal: string | undefined;
  readonly trace: ReviewTraceEvent[];
};

export type GroupReview = {
  // One attempt; a retry or fallback attempt has its own billing key.
  review: (
    attempt?: "retry" | "openai",
    route?: AiProvider,
  ) => Promise<ReviewResult>;
  // The route chosen for the review, whose fallback takes a declined one.
  provider: AiProvider;
  startedAt: number;
  batched: boolean;
  // The continuation group, which only adds to a finished review: a failure
  // that leaves no usage unknown leaves just its files unreviewed.
  continuation?: boolean;
  // Files Claude's safety filter already declined, reviewed straight on the
  // fallback model.
  declined?: boolean;
  files: ChangedFile[];
  tally: ReviewTally;
  record: RunRecord;
  ensureCurrent: () => Promise<void>;
};

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

/**
 * The group's review, asked again once when it was declined or its answer
 * could not be used. `recovered` says the fallback model answered.
 */
async function reviewWithRecovery(
  group: GroupReview,
): Promise<{ result: ReviewResult; recovered: boolean }> {
  const { review, record } = group;
  const fallback = declineFallback(group.provider);
  if (group.declined && fallback)
    return { result: await review("openai", fallback), recovered: true };
  const first = await settle(review());
  if (first.ok) return { result: first.value, recovered: false };
  const { error } = first;
  const early = Date.now() - group.startedAt <= RETRY_START_MS;
  if (isReviewRefusal(error)) {
    // Claude's safety filter also declines ordinary code, so a declined
    // review runs once on the OpenAI model when the account has one. If that
    // cannot finish it stays declined.
    if (!fallback || !early) throw error;
    record.refusal = reviewRefusalCategory(error);
    // A fallback that fails is recorded as Claude's decline.
    const declined = { provider: record.provider, trace: [...record.trace] };
    const answer = await settle(review("openai", fallback));
    if (answer.ok) return { result: answer.value, recovered: true };
    if (
      isLifecycleChange(answer.error) ||
      isAmbiguousProviderOutcome(answer.error)
    )
      throw answer.error;
    record.provider = declined.provider;
    record.trace.splice(0, record.trace.length, ...declined.trace, {
      stage: "failed",
      step: `openai failed: ${providerFailure(answer.error)}`,
    });
    throw error;
  }
  // A batch group's unusable model answer is asked again once, while there
  // is time and no earlier group has failed, so its files are not left
  // unreviewed. A recurring failure is not retried again.
  if (
    !group.batched ||
    group.tally.failedGroups > 0 ||
    !isReviewGroupModelFailure(error) ||
    !early
  )
    throw error;
  const retry = await settle(review("retry"));
  if (retry.ok) return { result: retry.value, recovered: false };
  // A retry that cannot run (limit, busy account, provider outage) leaves
  // the group failed as before; only a change to the review or an unclear
  // outcome stops it.
  if (
    isLifecycleChange(retry.error) ||
    isReviewGroupModelFailure(retry.error) ||
    isAmbiguousProviderOutcome(retry.error)
  )
    throw retry.error;
  throw error;
}

/**
 * Whether the review goes on without a group that failed. A failure that
 * keeps recurring is not one bad response; the review stops instead of paying
 * for every remaining batch.
 */
function continuesWithout(group: GroupReview, error: unknown): boolean {
  const { tally, batched } = group;
  if (isLifecycleChange(error) || isAmbiguousProviderOutcome(error))
    return false;
  if (group.continuation) return true;
  // Safety declines are about content, so they have their own, larger limit,
  // and a single review reports declined files instead of failing.
  if (isReviewRefusal(error))
    return (
      tally.refusedGroups < MAX_REFUSED_REVIEW_GROUPS ||
      tally.refusedGroups * 2 < (tally.previous?.batchCount ?? 0)
    );
  // An account that stayed busy costs this group, not the batches before it.
  return (
    batched &&
    tally.failedGroups < MAX_FAILED_REVIEW_GROUPS &&
    (isReviewGroupModelFailure(error) ||
      (isAccountBusy(error) && tally.inspectedFiles > 0))
  );
}

/**
 * Reviews the group, or reports it as not reviewed when its model output
 * could not be used, so the batches already paid for are kept.
 */
export async function reviewGroup(
  group: GroupReview,
): Promise<{ result: ReviewResult; recovered: boolean }> {
  const { tally, record, files } = group;
  try {
    return await reviewWithRecovery(group);
  } catch (error) {
    if (!continuesWithout(group, error)) throw error;
    const refused = isReviewRefusal(error);
    record.outcome = refused ? "refused" : "group_failed";
    if (refused) {
      tally.refusedGroups++;
      for (const file of files) tally.refusedPaths.add(file.filename);
      record.refusal = reviewRefusalCategory(error);
      if (record.refusal) tally.refusalCategories.add(record.refusal);
    } else tally.failedGroups++;
    // Keep the batches already paid for and report this group as not
    // reviewed, as when its files cannot be read.
    await group.ensureCurrent();
    return {
      result: {
        findings: [],
        reads: [],
        excludedPaths: files.map((file) => file.filename),
        openRequests: [],
        unreadablePaths: [],
        // The continuation may review what a busy account kept out, but not
        // once a finding was raised: its file must not later read as clean.
        leftoverPaths:
          isAccountBusy(error) &&
          !record.trace.some(
            (event) =>
              event.stage === "proposed" && event.candidates.length > 0,
          )
            ? continuableFiles(files)
            : [],
        declinedPaths: [],
      },
      recovered: false,
    };
  }
}
