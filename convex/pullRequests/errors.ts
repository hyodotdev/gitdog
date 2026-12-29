import { GitHubAppRateLimitError } from "../github/helpers";
import { ChatProviderRequestError } from "../_ai/providerErrors";
import { UserApiKeyError } from "../_ai/providerResolution";
import { AiLegalAttestationRequiredError } from "../_ai/legalAttestation";
import { ChatBillingError } from "../_ai/chatBilling";
import { QUOTA_FAILURE_KINDS, type ReviewFailureKind } from "./commands";
import { PullRequestSizeLimitError } from "./github";

type ReviewRequest = {
  operation: string;
  file?: { path: string; commit: string };
};

class ReviewRequestError extends Error {
  constructor(
    readonly request: ReviewRequest,
    cause: unknown,
  ) {
    super("Review request failed", { cause });
  }
}

export async function runReviewRequest<T>(
  request: ReviewRequest,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ReviewRequestError) throw error;
    throw new ReviewRequestError(request, error);
  }
}

export function reviewFailureCause(error: unknown): unknown {
  return error instanceof ReviewRequestError ? error.cause : error;
}

// Messages a plain Error is classified by. Each throw site checks its literal
// with `satisfies` against these types, so rewording a message on one side
// fails to compile instead of silently changing how the failure is handled.

// The pull request or its review moved on mid-run: the review was cancelled,
// not failed.
const lifecycleChanges = [
  "Review source, settings or lifecycle changed",
  "Pull request changed before review",
  "Pull request changed while reading its diff",
  "Pull request changed during review",
  "Pull request changed after the review was generated",
  "Pull request changed before publication",
] as const;
export type LifecycleChange = (typeof lifecycleChanges)[number];
const LIFECYCLE_CHANGES = new Set<string>(lifecycleChanges);

// Failures of the model's own output or of a review limit inside one group.
const modelFailures = [
  "Commit suggestions are disabled",
  "Duplicate review finding",
  "Finding contains unsupported evidence or mentions",
  "Finding evidence was not present in commit-pinned reads",
  "Finding must anchor to an added line in the reviewed diff",
  "Finding target was not read at the head commit",
  "Invalid or low-confidence review finding",
  "Invalid review result",
  "Overlapping commit suggestions",
  "Review conversation exceeds the context budget",
  "Review did not finish completely",
  "Review file-read budget exhausted",
  "Review final synthesis did not complete",
  "Review requested an unsupported tool",
  "Review source budget exhausted",
  "Review verification did not finish",
  "Suggestion original must match the reviewed commit exactly",
  "Suggestion range must contain only added lines",
  "Suggestions must use the validated suggestion field",
  "Unsafe suggestion range or replacement",
  "Verification introduced an unreviewed finding",
] as const;
export type ModelFailure = (typeof modelFailures)[number];
const MODEL_FAILURES = new Set<string>(modelFailures);

export function isLifecycleChange(error: unknown): boolean {
  const cause = reviewFailureCause(error);
  return cause instanceof Error && LIFECYCLE_CHANGES.has(cause.message);
}

/** Whether GitHub was unavailable or rate limited, so asking later may work. */
export function isTransientGitHubFailure(error: unknown): boolean {
  const cause = reviewFailureCause(error);
  return (
    cause instanceof GitHubAppRateLimitError ||
    // How a request helper reports that its retryable attempts ran out.
    (cause instanceof Error &&
      / failed after \d+ attempts \(/.test(cause.message))
  );
}

export class ReviewResponseFormatError extends Error {
  constructor() {
    super("Review response did not match the required JSON format");
    this.name = "ReviewResponseFormatError";
  }
}

export type ReviewQuotaRefusal = "insufficient" | "unverified" | "busy";

export class ReviewQuotaError extends Error {
  constructor(
    message: string,
    readonly reason: ReviewQuotaRefusal,
  ) {
    super(message);
    this.name = "ReviewQuotaError";
  }
}

// User-facing failure for each quota refusal, shared with generation.
export const REVIEW_QUOTA_FAILURES: Record<ReviewQuotaRefusal, string> = {
  insufficient:
    "Not enough tokens remain for this pull request review. No review was published.",
  unverified:
    "The token balance could not be verified for this pull request review. No review was published.",
  busy: "Too many batched reviews are in progress for this account. No review was published.",
};

export class ReviewContextLimitError extends Error {
  constructor() {
    super("Review context exceeds the file size limit");
    this.name = "ReviewContextLimitError";
  }
}

/** A safety-classifier decline: specific to the content of one group. */
export function isReviewRefusal(error: unknown): boolean {
  return reviewRefusalCategory(error) !== undefined;
}

/** Whether a provider request may have been billed without a usable answer. */
export function isAmbiguousProviderOutcome(error: unknown): boolean {
  const cause = reviewFailureCause(error);
  return (
    cause instanceof ChatProviderRequestError &&
    cause.billingOutcome === "ambiguous"
  );
}

/** Whether other AI work on the account kept a request from starting. */
export function isAccountBusy(error: unknown): boolean {
  const cause = reviewFailureCause(error);
  return (
    cause instanceof ChatBillingError &&
    cause.reason === "provider_attempt_in_progress"
  );
}

/** Why a provider refused a request, safe to record. */
export function providerFailure(error: unknown): string {
  const cause = reviewFailureCause(error);
  if (!(cause instanceof ChatProviderRequestError)) return "not completed";
  if (cause.options.creditExhausted) return "out of credit";
  return cause.httpStatus === undefined
    ? cause.billingOutcome
    : `HTTP ${cause.httpStatus}`;
}

/** The safety filter's category for a declined review request. */
export function reviewRefusalCategory(error: unknown): string | undefined {
  const cause = reviewFailureCause(error);
  return cause instanceof ChatProviderRequestError ? cause.refusal : undefined;
}

/**
 * Whether one batch group's failure is about the model's own output, so it can
 * be reported as uncovered files instead of discarding every batch already
 * paid for. Provider, billing, quota, credential and lifecycle failures, which
 * would recur in every later batch, still stop the whole review.
 */
export function isReviewGroupModelFailure(error: unknown): boolean {
  const cause = reviewFailureCause(error);
  if (cause instanceof ChatProviderRequestError)
    // A safety decline, or a response billed but not processable.
    return (
      cause.refusal !== undefined ||
      (cause.billingOutcome === "billed" && cause.httpStatus === undefined)
    );
  return (
    cause instanceof ReviewEvidenceError ||
    cause instanceof ReviewResponseFormatError ||
    (cause instanceof Error && MODEL_FAILURES.has(cause.message))
  );
}

export class ReviewEvidenceError extends Error {
  constructor(
    message: string,
    readonly source: { path: string; ref: "head" | "base" },
  ) {
    super(message);
    this.name = "ReviewEvidenceError";
  }
}

export const UNINSPECTED_REVIEW =
  "Reviewer did not inspect the changed implementation";

/**
 * A review that read none of the changed files. `unreadable` when none of
 * them could be read at all, so asking again cannot help; otherwise the
 * reviewer skipped a file it could read, and asking again may.
 */
export class UninspectedReviewError extends Error {
  constructor(readonly unreadable: boolean) {
    super(UNINSPECTED_REVIEW);
    this.name = "UninspectedReviewError";
  }
}

const fixedFailureReasons = new Map([
  [
    "Review source snapshot is missing",
    "The saved review source snapshot is missing or invalid.",
  ],
  [
    "Pull request identity is invalid",
    "The pull request response did not match the expected repository and pull request.",
  ],
  [
    "Pull request diff is incomplete",
    "GitHub's diff did not match the expected changed files and line counts.",
  ],
  [
    "Pull request merge base is unavailable",
    "GitHub did not return a valid merge-base commit.",
  ],
  ["Repository is not connected", "The repository is no longer connected."],
  [
    "Repository installation access is not active",
    "The GitHub App installation is inactive or unverified.",
  ],
  [
    "Repository installation access changed during request",
    "The GitHub App installation changed during the request.",
  ],
  [
    "GitHub App credentials not configured",
    "GitHub App authentication is unavailable.",
  ],
  [
    "GitHub repository identity no longer matches",
    "GitHub returned a different repository identity.",
  ],
  [
    "Pull request changed after the review was generated",
    "The pull request changed after this review was generated.",
  ],
  [
    "Pull request changed before publication",
    "The pull request changed before GitHub publication.",
  ],
  [
    "Review history is unavailable",
    "GitHub returned an invalid review history response.",
  ],
  [
    "Review threads could not be read",
    "GitHub returned an error while reading the review threads.",
  ],
  [
    "Review findings are invalid",
    "The saved review did not contain a valid set of findings.",
  ],
  [
    "Invalid commit-pinned file request",
    "A review file request used an unsafe path or an invalid commit.",
  ],
  [
    "Review history exceeded the reconciliation limit",
    "The review history exceeded the publication verification limit.",
  ],
  [
    "Invalid review result",
    "The AI review result did not match the required review schema.",
  ],
  [
    "Invalid or low-confidence review finding",
    "A finding in the AI review result did not match the required review schema.",
  ],
  [
    "Verification introduced an unreviewed finding",
    "The AI verification response was not a valid selection of the reviewed findings.",
  ],
  [
    "Open pull requests are invalid",
    "GitHub returned an unexpected list of open pull requests.",
  ],
  [
    "Finding must anchor to an added line in the reviewed diff",
    "A finding did not point to a line added by the pull request.",
  ],
  [
    "Finding contains unsupported evidence or mentions",
    "A finding did not quote its target line, or referenced an agent instruction file.",
  ],
  [
    "Suggestions must use the validated suggestion field",
    "A finding embedded a suggestion block in its text instead of the suggestion field.",
  ],
  [
    "Unsafe suggestion range or replacement",
    "A commit suggestion had an invalid shape, line range or replacement.",
  ],
  [
    "Suggestion original must match the reviewed commit exactly",
    "A commit suggestion did not match the reviewed lines, or did not change them.",
  ],
  [
    "Suggestion range must contain only added lines",
    "A commit suggestion covered lines the pull request did not add.",
  ],
  [
    "Overlapping commit suggestions",
    "Two commit suggestions overlapped in the same file.",
  ],
  [
    "Duplicate review finding",
    "The AI review returned the same finding more than once.",
  ],
  [
    "Commit suggestions are disabled",
    "A finding carried a commit suggestion although suggestions are disabled for this repository.",
  ],
  [
    "Review did not finish completely",
    "The AI review response did not finish normally.",
  ],
  [
    "Review verification did not finish",
    "The AI verification response did not finish normally.",
  ],
  [
    "Review final synthesis did not complete",
    "The final AI review response did not finish normally.",
  ],
  [
    UNINSPECTED_REVIEW,
    "The review finished without inspecting a changed file at the reviewed commit. Binary files, files too large to show around their diff and diffs without reviewable lines cannot be inspected.",
  ],
  [
    "Review requested an unsupported tool",
    "The AI review requested an unsupported tool.",
  ],
]);

// Fixed internal messages, safe to record so a failure names its limit.
const REVIEW_LIMIT_MESSAGES = [
  "Review context is unavailable, binary or too large",
  "Review context is binary or too large",
  "Review source budget exhausted",
  "Review file-read budget exhausted",
  "Review conversation exceeds the context budget",
  "Repository tree exceeds the review context limit",
  "Pull request diff exceeds the review budget; split this PR",
  "Review requires at least one changed file",
  "Review covers fewer than 300 changed files; split this PR for complete coverage",
];

function providerFailureReason(error: ChatProviderRequestError): string {
  if (error.options.creditExhausted)
    return "The model provider account is out of credit or has reached its spending limit.";
  const status = error.httpStatus;
  if (
    status !== undefined &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
  )
    return `The model provider returned HTTP ${status}.`;
  if (error.refusal !== undefined)
    return `The model's safety filter declined this content (${error.refusal}).`;
  switch (error.billingOutcome) {
    case "ambiguous":
      return "The model provider's response and usage could not be verified.";
    case "billed":
      return "The model provider response could not be processed after usage was recorded.";
    default:
      return "The model request could not be prepared.";
  }
}

function reviewFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const knownReason = fixedFailureReasons.get(message);
  if (knownReason) return knownReason;
  switch (true) {
    case message === "Bot-authored pull requests are not reviewed":
      return "Bot-authored pull requests are excluded from AI reviews.";
    case error instanceof ReviewResponseFormatError:
      return "The AI review response was not valid JSON after one format correction.";
    case error instanceof GitHubAppRateLimitError:
      return "GitHub rate limited review source reads. Wait for the rate limit to reset.";
    case error instanceof ReviewContextLimitError:
      return "A required source file was too large to review.";
    case error instanceof ReviewEvidenceError ||
      [
        "Finding target was not read at the head commit",
        "Finding evidence was not present in commit-pinned reads",
      ].includes(message):
      return "A finding could not be verified against the source read during the review.";
    case message === "Review source is not valid UTF-8":
      return "GitHub returned a source file that could not be decoded as UTF-8.";
    case message === "GitHub review result could not be verified":
      return "GitHub returned a review result that could not be matched to this commit and request.";
    case error instanceof AiLegalAttestationRequiredError:
      return "The account needs to accept the current AI usage terms.";
    case error instanceof UserApiKeyError:
      return error.message;
    case error instanceof ChatProviderRequestError:
      return providerFailureReason(error);
    case REVIEW_LIMIT_MESSAGES.includes(message):
      return "Review exceeded a source or context limit, or encountered an unsupported file. Files too large to show around their diff are not reviewed; use smaller changes where possible.";
    case /^(Read pull request|Read pull request diff(?: \(page \d+\))?|Read merge base|Read review context|Read review source paths) failed \(HTTP (401|403)\)$/.test(
      message,
    ):
      return "GitHub denied access to review source. Check the GitHub App installation and its granted permissions.";
    case [
      "Pull request changed before review",
      "Pull request changed during review",
      "Pull request changed while reading its diff",
      "Review source, settings or lifecycle changed",
    ].includes(message):
      return "The pull request, repository settings or review lifecycle changed before verification finished.";
    default:
      return "Review could not establish complete, current code evidence.";
  }
}

export function reviewGenerationError(error: unknown, stage: string): string {
  return `${stage}: ${reviewFailureReason(reviewFailureCause(error))} No review was published.`;
}

function billingFailureMessage(reason: ChatBillingError["reason"]): string {
  switch (reason) {
    case "limit_reached":
      return "Token limit reached before review could complete. No review was published.";
    case "provider_attempt_in_progress":
      return "Other AI work for this account did not finish in time. No review was published.";
    default:
      return "Review billing could not proceed safely; inspect pending provider usage before retrying.";
  }
}

function generationFailureMessage(error: unknown, stage: string): string {
  const cause = reviewFailureCause(error);
  switch (true) {
    case cause instanceof ReviewQuotaError:
      return REVIEW_QUOTA_FAILURES[cause.reason];
    case cause instanceof ChatBillingError:
      return billingFailureMessage(cause.reason);
    case cause instanceof PullRequestSizeLimitError ||
      cause instanceof UserApiKeyError:
      return cause.message;
    default:
      return reviewGenerationError(error, stage);
  }
}

function generationFailureKind(error: unknown): ReviewFailureKind | undefined {
  const cause = reviewFailureCause(error);
  // A size limit asks for a smaller pull request, except the one for a pull
  // request without any changed file.
  if (cause instanceof PullRequestSizeLimitError)
    return /split this PR/.test(cause.message) ? "too_large" : "unreadable";
  return reviewFailureKind(error);
}

/**
 * What a failed generation stores: the owner's message, what its status
 * comment can say, and details safe to record. Provider bodies, source
 * snippets and credentials never reach any of them.
 */
export function generationFailure(error: unknown, stage: string) {
  const cause = reviewFailureCause(error);
  const billingReason =
    cause instanceof ChatBillingError
      ? cause.reason === "limit_reached"
        ? "The account token limit cannot cover this review."
        : `Usage accounting stopped the model request (${cause.reason}).`
      : undefined;
  return {
    error: generationFailureMessage(error, stage),
    reviewFailureKind: generationFailureKind(error),
    reviewFailureDetails: reviewFailureDetails(
      error,
      stage,
      billingReason ??
        (cause instanceof PullRequestSizeLimitError ||
        cause instanceof ReviewQuotaError
          ? cause.message
          : undefined),
    ),
  };
}

function reviewRequestReason(cause: unknown): string {
  if (cause instanceof GitHubAppRateLimitError)
    return `GitHub rate limited this request (HTTP ${cause.status}).`;
  if (!(cause instanceof Error)) return reviewFailureReason(cause);

  const failure =
    / failed(?: after \d+ attempts)? \((HTTP [1-5]\d{2}|TimeoutError|AbortError|TypeError|SyntaxError)\)$/.exec(
      cause.message,
    )?.[1] ?? cause.name;
  switch (failure) {
    case "HTTP 404":
      return "GitHub could not find the requested resource (HTTP 404).";
    case "HTTP 401":
    case "HTTP 403":
      return `GitHub denied access to this resource (${failure}).`;
    case "TimeoutError":
    case "AbortError":
      return "The request timed out or was interrupted.";
    case "TypeError":
      return "The request could not be sent or its response could not be read.";
    case "SyntaxError":
      return "The service returned an invalid JSON response.";
    default:
      if (/^HTTP [1-5]\d{2}$/.test(failure))
        return `The request returned ${failure}.`;
      return reviewFailureReason(cause);
  }
}

export function reviewFailureDetails(
  error: unknown,
  stage: string,
  reasonOverride?: string,
): string {
  const request =
    error instanceof ReviewRequestError ? error.request : undefined;
  const cause = reviewFailureCause(error);
  const reason =
    reasonOverride ??
    (request ? reviewRequestReason(cause) : reviewFailureReason(cause));
  const file = request?.file;
  return [
    `Stage · ${stage}`,
    request && `Request · ${request.operation}`,
    file &&
      file.path.length <= 500 &&
      /^[\p{L}\p{N}._@ /()[\]+-]+$/u.test(file.path) &&
      /^[a-f0-9]{40}$/.test(file.commit) &&
      `File · ${file.path} @ ${file.commit.slice(0, 12)}`,
    `Reason · ${reason}`,
    cause instanceof Error &&
      REVIEW_LIMIT_MESSAGES.includes(cause.message) &&
      cause.message !== reason &&
      `Limit · ${cause.message}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function billingFailureKind(
  reason: ChatBillingError["reason"],
): ReviewFailureKind | undefined {
  switch (reason) {
    case "limit_reached":
      return "token_limit";
    case "attempt_in_progress":
    case "provider_attempt_in_progress":
      return "account_busy";
    // The second is this review's own request; both block the account.
    case "unresolved_provider_usage":
    case "provider_attempt_ambiguous":
      return "usage_pending";
    case "invalid_subscription_balance":
    case "terminal_settlement_pending":
    case "usage_history_too_large":
      return "balance_unverified";
    case "user_key_required":
    case "user_key_unavailable":
      return "provider_settings";
    default:
      return undefined;
  }
}

/**
 * What a failed review's status comment can say beyond that it failed, or
 * undefined for a failure with nothing the owner can act on.
 */
export function reviewFailureKind(
  error: unknown,
): ReviewFailureKind | undefined {
  const cause = reviewFailureCause(error);
  switch (true) {
    case cause instanceof ReviewQuotaError:
      return QUOTA_FAILURE_KINDS[cause.reason];
    case cause instanceof ChatBillingError:
      return billingFailureKind(cause.reason);
    // Gitdog's own trouble reading saved keys is not the owner's to fix.
    case cause instanceof UserApiKeyError:
      return cause.code === "service_unavailable"
        ? undefined
        : "provider_settings";
    case isAmbiguousProviderOutcome(error):
      return "usage_pending";
    case cause instanceof GitHubAppRateLimitError:
      return "github_rate_limit";
    case cause instanceof UninspectedReviewError:
      return cause.unreadable ? "unreadable" : undefined;
    case cause instanceof ReviewContextLimitError:
      return "unreadable";
    default:
      return undefined;
  }
}
