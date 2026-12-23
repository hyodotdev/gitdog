import { ChatBillingError } from "../_ai/chatBilling";
import { chatRequestBytes } from "../_ai/requestSize";
import type {
  AiProvider,
  ChatMessage,
  ChatCompletionOptions,
  ToolDefinition,
} from "../_ai/model";
import {
  reviewFailureCause,
  runReviewRequest,
  type ModelFailure,
} from "./errors";
import type { DiscussionEntry, FindingReplies } from "./github";
import {
  COMPACT_CHANGE_DIFF_CHARS,
  COMPACT_CHANGE_FILES,
  COMPACT_CHANGE_LINES,
  COMPACT_DESCRIPTION_CHARS,
  CONVERSATION_BYTES,
  DESCRIPTION_CHARS,
  LATE_REQUEST_END_MS,
  MIN_SLOW_TIMEOUT_MS,
  OPTIONAL_PASS_CUTOFF_MS,
  REQUEST_END_MS,
  REVIEW_REQUEST_TIMEOUT_MS,
  SLOW_REQUEST_MIN_MS,
  SMALL_CHANGE_DIFF_CHARS,
  SMALL_CHANGE_FILES,
  SMALL_CHANGE_LINES,
} from "./limits";
import {
  FINDING_REPLIES_RULE,
  REPOSITORY_LESSONS_RULE,
  REVIEW_PROMPT,
  hasReviewablePatch,
  validOpenRequests,
  type ChangedFile,
  type Finding,
  type OpenRequest,
  type ReadEvidence,
} from "./review";
import { descriptionTool, tools } from "./tools";

export type ReviewTraceEvent =
  | {
      stage: "proposed";
      step: string;
      candidates: Array<{
        path: unknown;
        priority: unknown;
        confidence: unknown;
        title: unknown;
      }>;
    }
  | { stage: "verified"; step: string; kept: string[]; discarded: string[] }
  | { stage: "failed"; step: string };

export type ReviewArgs = {
  provider: AiProvider;
  allowSuggestions?: boolean;
  // One group of a batched review: preload a bounded share of its files, and
  // report the group as uncovered instead of failing when nothing in it was
  // inspected, so the other groups can still publish.
  batchGroup?: boolean;
  repository: string;
  title: string;
  body: string;
  files: ChangedFile[];
  paths: string[];
  basePaths: string[];
  read: (path: string, ref: "head" | "base") => Promise<string>;
  guard: () => Promise<void>;
  // Receives what each step proposed and kept, for review-quality checks.
  trace?: (event: ReviewTraceEvent) => void;
  // When the enclosing action started, for its deadline; defaults to now.
  startedAt?: number;
  // What people and other reviewers said on the pull request.
  discussion?: DiscussionEntry[];
  // Maintainers' replies to Gitdog's earlier findings on the changed files.
  findingReplies?: FindingReplies[];
  // Their decisions on Gitdog's findings in earlier pull requests that match
  // this change.
  repositoryLessons?: string[];
  // Run SECOND_LOOKS after the main review of a single review.
  secondLooks?: boolean;
  // Sources already read for this review, shared by a retry so it reads
  // and checks nothing twice.
  sourceCache?: Map<string, string>;
};

export type ReviewResult = {
  findings: Finding[];
  reads: ReadEvidence[];
  excludedPaths: string[];
  openRequests: OpenRequest[];
  // Files whose source could not be read at all, such as binary ones.
  unreadablePaths: string[];
  // Readable changed files the coverage passes ran out of time or passes for.
  leftoverPaths: string[];
  // Files of a coverage pass the safety filter declined, and its category.
  declinedPaths: string[];
  refusalCategory?: string;
};

// Everything one review remembers between its steps. Each step takes the
// session and names the fields it uses. A readonly field is never replaced,
// though its set, map or array is filled as the review runs; the other fields
// are reassigned, so they are always read through the session.
export type ReviewSession = {
  readonly args: ReviewArgs;

  // When the action started, and when every request must have ended.
  readonly actionStarted: number;
  readonly endBy: number;

  // Every source fetched, by `${ref}:${path}`. It holds more than the
  // reviewer was shown: guide tails and nonmatching search candidates too.
  readonly sourceCache: Map<string, string>;
  // The commit's file inventory at head and at base.
  readonly headPaths: Set<string>;
  readonly basePaths: Set<string>;
  // A review's own changed files are bounded by its file count and the source
  // budget, so they do not use up the reads that guides and tools share.
  readonly groupSources: Set<string>;
  // Fetches counted against MAX_FILE_READS.
  cappedReads: number;
  // The files of a batched group, which its findings must stay within.
  readonly groupPaths: Set<string> | undefined;

  // Evidence: exactly the source shown to the reviewer.
  readonly reads: ReadEvidence[];
  // Characters of source the main conversation shows, up to
  // SOURCE_BUDGET_CHARS.
  readBudget: number;
  // Paths the reviewer could not be shown.
  readonly unavailablePaths: Set<string>;
  // Paths whose source cannot be read at all, unlike ones the main
  // conversation had no room left to show.
  readonly unreadablePaths: Set<string>;
  // Files a coverage pass gave up on: too large alone, an unusable answer or
  // a candidate that could not be validated.
  readonly coverageSkipped: Set<string>;
  // Files of a coverage pass the safety filter declined, which only another
  // model may review, and the category the provider gave first.
  readonly coverageDeclined: Set<string>;
  coverageRefusal: string | undefined;
  // Guides shown only in part, or not at all.
  readonly incompleteGuides: Set<string>;
  // Files a dropped finding pointed at: they count as not reviewed,
  // so a review that lost a finding there can never approve.
  readonly doubtfulPaths: Set<string>;
  // Changed files without a reviewable patch, and later the doubtful ones.
  readonly excludedPaths: string[];

  // The change's size class, which sets how much the first request shows.
  readonly smallChange: boolean;
  readonly compactChange: boolean;
  // The guide excerpts every request shows, read at base.
  readonly guideContext: Array<ReadEvidence & { truncated: boolean }>;
  // The description excerpt; read_pr_description replaces it with a longer
  // one, and is offered only when the first excerpt was cut short.
  description: string;
  readonly descriptionTruncated: boolean;
  readonly reviewTools: ToolDefinition[];
  // Every request that returns findings carries the repository's setting.
  readonly findingsPrompt: string;

  // The main conversation. Each turn is rebuilt from the fields below, not
  // appended to; messages and task are set once preloading is done.
  messages: ChatMessage[];
  // What the first request said about the change.
  task: Record<string, unknown>;
  // Recent tool results, and how many older ones were dropped.
  readonly observations: Array<Record<string, unknown>>;
  omittedObservations: number;
  turnsLeft: number | undefined;
  // What the next turn is asked to correct or reconsider.
  validationFeedback: Record<string, unknown> | undefined;
  formatCorrections: number;
  // Whether the one-time pass that shows unread changed files has been tried.
  sourceRetried: boolean;

  // The latest answer's unaddressed reviewer requests.
  openRequests: OpenRequest[];
  // Set once the account cannot afford another request in this review.
  accountLimited: boolean;
};

export function createSession(args: ReviewArgs): ReviewSession {
  const actionStarted = args.startedAt ?? Date.now();
  const smallChange =
    args.files.length <= SMALL_CHANGE_FILES &&
    args.files.reduce((sum, f) => sum + f.additions + f.deletions, 0) <=
      SMALL_CHANGE_LINES &&
    JSON.stringify(args.files).length <= SMALL_CHANGE_DIFF_CHARS;
  const compactChange =
    args.files.length <= COMPACT_CHANGE_FILES &&
    args.files.reduce((sum, f) => sum + f.additions + f.deletions, 0) <=
      COMPACT_CHANGE_LINES &&
    JSON.stringify(args.files).length <= COMPACT_CHANGE_DIFF_CHARS;
  const description = args.body.slice(
    0,
    compactChange ? COMPACT_DESCRIPTION_CHARS : DESCRIPTION_CHARS,
  );
  const descriptionTruncated = description.length < args.body.length;
  return {
    args,
    actionStarted,
    endBy: actionStarted + REQUEST_END_MS,
    sourceCache: args.sourceCache ?? new Map<string, string>(),
    headPaths: new Set([
      ...args.paths,
      ...args.files
        .filter((f) => f.status !== "removed")
        .map((f) => f.filename),
    ]),
    basePaths: new Set(args.basePaths),
    groupSources: new Set(args.files.map((f) => `head:${f.filename}`)),
    groupPaths: args.batchGroup
      ? new Set(args.files.map((f) => f.filename))
      : undefined,
    cappedReads: 0,
    reads: [],
    readBudget: 0,
    unavailablePaths: new Set<string>(),
    unreadablePaths: new Set<string>(),
    coverageSkipped: new Set<string>(),
    coverageDeclined: new Set<string>(),
    coverageRefusal: undefined,
    incompleteGuides: new Set<string>(),
    doubtfulPaths: new Set<string>(),
    excludedPaths: args.files
      .filter((f) => !hasReviewablePatch(f))
      .map((f) => f.filename),
    smallChange,
    compactChange,
    guideContext: [],
    description,
    descriptionTruncated,
    reviewTools: descriptionTruncated ? [...tools, descriptionTool] : tools,
    findingsPrompt:
      REVIEW_PROMPT +
      (args.allowSuggestions === false
        ? "\nCommit suggestions are disabled for this repository. Set suggestion to null."
        : ""),
    messages: [],
    task: {},
    observations: [],
    omittedObservations: 0,
    turnsLeft: undefined,
    validationFeedback: undefined,
    formatCorrections: 0,
    sourceRetried: false,
    openRequests: [],
    accountLimited: false,
  };
}

// Whether an optional pass may still start.
export function beforeOptionalCutoff(session: ReviewSession): boolean {
  return Date.now() - session.actionStarted <= OPTIONAL_PASS_CUTOFF_MS;
}

// Timing for a slow request that should end by endMs after the start.
export function slowRequest(
  session: ReviewSession,
  endMs: number,
  maxMs: number,
) {
  return {
    timeoutMs: Math.min(
      maxMs,
      Math.max(MIN_SLOW_TIMEOUT_MS, session.actionStarted + endMs - Date.now()),
    ),
    minTimeMs: SLOW_REQUEST_MIN_MS,
  };
}

// Timing for a slow request after the main review.
export function lateRequest(session: ReviewSession) {
  return slowRequest(session, LATE_REQUEST_END_MS, REVIEW_REQUEST_TIMEOUT_MS);
}

// Whether a request failed because the account cannot afford it.
export function accountLimitReached(error: unknown): boolean {
  const cause = reviewFailureCause(error);
  return cause instanceof ChatBillingError && cause.reason === "limit_reached";
}

// What maintainers decided earlier, as one request shows it.
export type EarlierDecisions = Pick<
  ReviewArgs,
  "findingReplies" | "repositoryLessons"
>;

// The earlier decisions a request shows: only those present, so a review
// without any sends exactly what it did before.
export function decisionContext(decisions: EarlierDecisions) {
  const { findingReplies, repositoryLessons } = decisions;
  return {
    ...(findingReplies?.length ? { findingReplies } : {}),
    ...(repositoryLessons?.length ? { repositoryLessons } : {}),
  };
}

// The findings prompt of a request, with the rule for each kind of earlier
// decision only when the request shows it.
export function promptFor(
  session: ReviewSession,
  decisions: EarlierDecisions,
): string {
  return (
    session.findingsPrompt +
    (decisions.findingReplies?.length ? `\n${FINDING_REPLIES_RULE}` : "") +
    (decisions.repositoryLessons?.length ? `\n${REPOSITORY_LESSONS_RULE}` : "")
  );
}

// Keeps the open requests an answer reports, and passes the answer on.
export function recordOpenRequests(
  session: ReviewSession,
  answer: unknown,
): unknown {
  session.openRequests = validOpenRequests(
    answer,
    session.args.discussion ?? [],
  );
  return answer;
}

// Reports the raw candidates of one step before any filtering.
export function proposed(
  session: ReviewSession,
  step: string,
  value: unknown,
): unknown {
  const { args } = session;
  if (
    args.trace &&
    value !== null &&
    typeof value === "object" &&
    "findings" in value &&
    Array.isArray(value.findings)
  )
    args.trace({
      stage: "proposed",
      step,
      candidates: value.findings.map((item: Record<string, unknown>) => ({
        path: item?.path,
        priority: item?.priority,
        confidence: item?.confidence,
        title: item?.title,
      })),
    });
  return value;
}

// Sends one request of the review, within its size and time limits.
export async function chat(
  session: ReviewSession,
  messages: ChatMessage[],
  options: ChatCompletionOptions,
) {
  if (chatRequestBytes(messages, options) > CONVERSATION_BYTES)
    throw new Error(
      "Review conversation exceeds the context budget" satisfies ModelFailure,
    );
  const send = (billingLabel?: string) =>
    runReviewRequest(
      { operation: `Request AI review (${billingLabel ?? "generation"})` },
      () =>
        session.args.provider.chat(messages, {
          endBy: session.endBy,
          timeoutMs: REVIEW_REQUEST_TIMEOUT_MS,
          ...options,
          billingLabel,
        }),
    );
  const response = await send(options.billingLabel);
  if (response.finishReason !== "schema_failed") return response;
  // The failed answer is paid for, so the one resend is billed on its own.
  await session.args.guard();
  return await send(`${options.billingLabel ?? "generation"}/resend`);
}
