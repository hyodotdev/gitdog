import { v } from "convex/values";
import {
  getConfiguredGitHubAppSlug,
  getGitdogMentionNames,
} from "../github/botIdentity";
import type { ReviewQuotaRefusal } from "./errors";

export type ReviewCommand = "review" | "full_review" | "resolve" | "help";

// Review bots whose commands another may follow on the same line. Any
// GitHub App account, named "...[bot]", counts too.
const REVIEW_BOTS = [
  "coderabbitai",
  "copilot",
  "gemini-code-assist",
  "sourcery-ai",
  "greptile-apps",
  "greptileai",
  "codeant-ai",
  "qodo-merge",
  "codiumai-agent",
  "cursor",
  "[\\w-]+\\[bot\\]",
].join("|");

// Commands one commenter may send to one repository before being paused.
export const COMMANDS_PER_HOUR = 10;
export const COMMANDS_PER_DAY = 40;
export const COMMAND_PAUSE_MS = 24 * 60 * 60_000;

// GitHub's association for repository owners, organization members and
// collaborators. Anyone else may be a stranger working from a fork.
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function isTrustedAssociation(association: unknown): boolean {
  return (
    typeof association === "string" && TRUSTED_ASSOCIATIONS.has(association)
  );
}

export type CommandAccess = "collaborator" | "author";

/**
 * Who may run commands: collaborators run all of them; the pull request
 * author, who may be a fork contributor, only those `canRunCommand` allows.
 */
export function commandAccess(
  association: unknown,
  commenterId: number,
  authorId: number | undefined,
): CommandAccess | null {
  if (isTrustedAssociation(association)) return "collaborator";
  return commenterId === authorId ? "author" : null;
}

/**
 * A full review spends the owner's tokens, and resolving Gitdog's threads
 * clears the way for an approval, so neither is left to an author the
 * repository does not trust.
 */
export function canRunCommand(
  command: ReviewCommand,
  access: CommandAccess,
): boolean {
  return (
    access === "collaborator" ||
    (command !== "full_review" && command !== "resolve")
  );
}

// CommonMark code fences: three or more backticks or tildes, indented at most
// three spaces. A backtick fence's info string holds no backtick, and a
// closing fence is followed by nothing.
const FENCE_OPEN = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// An inline code span: a run of backticks up to the next run of the same
// length in its paragraph.
const CODE_SPAN = /(?<![`\\])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/g;

/**
 * A comment without its quoted replies, code blocks and code spans. Each
 * dropped line stays as an empty one, so a code span never reaches across it.
 */
export function withoutQuotesAndCode(body: string): string {
  // The open fence. Only a fence of the same character and at least the
  // same length closes it, so a longer fence can show a shorter one.
  let fence: string | undefined;
  return body
    .split(/\r?\n/)
    .map((line) => {
      if (line.trimStart().startsWith(">")) return "";
      if (fence) {
        const close = FENCE_CLOSE.exec(line)?.[1];
        if (close?.[0] === fence[0] && close.length >= fence.length)
          fence = undefined;
        return "";
      }
      const open = FENCE_OPEN.exec(line);
      fence = open?.[1] ?? open?.[2];
      return fence || /^( {4}|\t)/.test(line) ? "" : line;
    })
    .join("\n")
    .replace(CODE_SPAN, "`");
}

/**
 * The command a comment gives Gitdog, or null when it gives none. Quoted
 * replies and code never run a command.
 */
export function parseReviewCommand(
  body: string,
  configuredSlug?: string,
): ReviewCommand | "unknown" | null {
  const slug = getConfiguredGitHubAppSlug(configuredSlug);
  if (!slug) return null;
  const text = withoutQuotesAndCode(body.replace(/<!--[\s\S]*?(-->|$)/g, ""));
  // A command starts a line, or follows another review bot's command on it,
  // as in "@coderabbitai review @gitdogai review". The extra names reach the
  // production app only, so a development app never answers them.
  const names = getGitdogMentionNames(slug).join("|");
  const match = new RegExp(
    `^[ \\t]*((?:@(?:${REVIEW_BOTS})(?:[ \\t]+[a-z-]+){0,2}[ \\t]+){0,3})@(?:${names})(?=\\s|[:,]|$)[:,]?[ \\t]*([^@\\n]*)`,
    "im",
  ).exec(text);
  if (!match) return null;
  const chained = match[1].length > 0;
  const words = match[2]
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  switch (true) {
    // A chained mention without a command is a thank-you, not a request.
    case chained &&
      !(
        ["help", "review", "resolve"].includes(words[0] ?? "") ||
        (words[0] === "full" && words[1] === "review")
      ):
      return null;
    case words.length === 0 || words[0] === "help":
      return "help";
    case words[0] === "full" && words[1] === "review":
      return "full_review";
    case words[0] === "review":
      return "review";
    case words[0] === "resolve":
      return "resolve";
    default:
      return "unknown";
  }
}

export function helpText(slug: string): string {
  const mention = `@${slug}`;
  const others = getGitdogMentionNames(slug)
    .slice(1)
    .map((name) => `\`@${name}\``);
  return [
    "**Gitdog commands**",
    "Gitdog reviews a pull request once when it is opened or marked ready for review. After that, comment:",
    `- \`${mention} review\`: review the commits pushed since the last review`,
    `- \`${mention} full review\`: review the whole pull request again`,
    `- \`${mention} resolve\`: resolve every Gitdog review thread`,
    `- \`${mention} help\`: show this list`,
    "Collaborators can run every command; the pull request author can run `review` and `help`.",
    ...(others.length
      ? [
          `${others.slice(0, -1).join(", ")}${others.length > 1 ? " and " : ""}${others.at(-1)} work too.`,
        ]
      : []),
  ].join("\n");
}

/**
 * Why a review failed, stored with it when the status comment can say more
 * than that it failed: what the owner can do, and whether asking again helps.
 */
export const reviewFailureKindValidator = v.union(
  v.literal("token_limit"),
  v.literal("balance_unverified"),
  v.literal("too_many_reviews"),
  // Other work of the account held its one provider slot.
  v.literal("account_busy"),
  // The account is blocked while an earlier request's usage is unknown.
  v.literal("usage_pending"),
  v.literal("provider_settings"),
  v.literal("too_large"),
  // No changed file could be read, such as binary or very large files.
  v.literal("unreadable"),
  v.literal("github_rate_limit"),
  v.literal("publication_unconfirmed"),
);
export type ReviewFailureKind = typeof reviewFailureKindValidator.type;

export const QUOTA_FAILURE_KINDS: Record<
  ReviewQuotaRefusal,
  ReviewFailureKind
> = {
  insufficient: "token_limit",
  unverified: "balance_unverified",
  busy: "too_many_reviews",
};

// How long an account stays blocked over usage that is still unknown; the
// same time as AMBIGUOUS_USAGE_BLOCK_MS in the billing module.
const USAGE_CONFIRMATION_MINUTES = 30;

type StatusAction = {
  status: string;
  errorMessage?: string;
  reviewFailureKind?: ReviewFailureKind;
  reviewCancelled?: boolean;
  reviewRequested?: boolean;
  executionResult?: {
    published?: boolean;
    reason?: string;
    reviewUrl?: string;
  };
  proposedChanges?: {
    source?: { headSha?: string };
    changedFiles?: number;
    reviewedSince?: string;
  };
};

// A review cancelled because the pull request moved on, not a failure.
export function isCancelledReview(action: {
  errorMessage?: string;
  reviewCancelled?: boolean;
}): boolean {
  return (
    action.reviewCancelled === true ||
    action.errorMessage?.includes("superseded") === true
  );
}

// Reviews written before the failure kind was stored say it only in their
// message.
function legacyFailureKind(
  message: string | undefined,
): ReviewFailureKind | undefined {
  switch (true) {
    case !message:
      return undefined;
    case message!.startsWith("Not enough tokens remain") ||
      message!.startsWith("Token limit reached"):
      return "token_limit";
    case message!.startsWith("Your "):
      return "provider_settings";
    case message!.startsWith("GitHub publication outcome requires inspection"):
      return "publication_unconfirmed";
    case /split this PR/.test(message!):
      return "too_large";
    default:
      return undefined;
  }
}

// Failures safe to show on a public pull request, in the owner's words. The
// second value says whether asking again can help, and when.
function failureReason(
  action: StatusAction,
): [string, boolean | "later" | "in a few minutes"] {
  switch (action.reviewFailureKind ?? legacyFailureKind(action.errorMessage)) {
    case "token_limit":
      return [
        "The token limit of the account that connected this repository has been reached.",
        true,
      ];
    case "balance_unverified":
      return [
        "Gitdog could not verify the token balance of the account that connected this repository.",
        "later",
      ];
    case "too_many_reviews":
      return [
        "Too many large reviews are in progress for the account that connected this repository.",
        "later",
      ];
    case "account_busy":
      return [
        "Another Gitdog task for the account that connected this repository was still running.",
        "in a few minutes",
      ];
    // Asking again before then is refused again, so no retry is offered.
    case "usage_pending":
      return [
        `Gitdog is still confirming the usage of an earlier request for the account that connected this repository. Reviews resume within ${USAGE_CONFIRMATION_MINUTES} minutes.`,
        false,
      ];
    // A user's own provider key is the owner's business, not the public's.
    case "provider_settings":
      return [
        "The AI provider settings of the account that connected this repository need attention.",
        true,
      ];
    case "too_large":
      return [
        "This pull request is too large to review completely. Split it into smaller pull requests.",
        false,
      ];
    case "unreadable":
      return [
        "Gitdog could not read the changes in this pull request. Binary files and files too large to show around their diff cannot be reviewed.",
        false,
      ];
    case "github_rate_limit":
      return [
        "GitHub rate limited Gitdog's requests for this repository. Limits usually reset within an hour.",
        "later",
      ];
    case "publication_unconfirmed":
      return [
        "Gitdog could not confirm that the review was posted. Check the reviews above before asking again.",
        false,
      ];
    default:
      return ["Gitdog could not complete the review.", true];
  }
}

/**
 * The status comment for a review in its current state, or null when the
 * state needs no comment (a successful review is the review itself, but an
 * existing status comment is still updated to point at it).
 */
export function reviewStatusBody(
  action: StatusAction,
  slug: string,
): string | null {
  const sha = action.proposedChanges?.source?.headSha ?? "this pull request";
  const files = action.proposedChanges?.changedFiles;
  switch (action.status) {
    case "pending":
      return `**Reviewing** ${sha}${
        typeof files === "number"
          ? ` · ${files} changed ${files === 1 ? "file" : "files"}`
          : ""
      }\n\nThe review will be posted here when it is done.`;
    case "pending_approval":
      return `**Review ready for approval** for ${sha}\n\nThe repository owner can post it from Gitdog.`;
    case "approved":
      return `**Posting the review** for ${sha}`;
    case "rejected":
      return `**Review not posted** for ${sha}\n\nThe repository owner chose not to post this review.`;
    case "completed":
      if (action.executionResult?.published)
        return `**Reviewed** ${sha}${
          action.executionResult.reviewUrl
            ? ` · [see the review](${action.executionResult.reviewUrl})`
            : ""
        }`;
      if (action.executionResult?.reason === "no_new_changes")
        return action.proposedChanges?.reviewedSince
          ? `**No new changes to review** in ${sha} since ${action.proposedChanges.reviewedSince}\n\nNothing in the pull request diff changed, so no review was posted. A collaborator can comment \`@${slug} full review\` to review the whole pull request again.`
          : `**Nothing to review** in ${sha}\n\nThe pull request has no changes Gitdog can review, such as only deleted files.`;
      return null;
    case "failed": {
      if (isCancelledReview(action))
        return `**Review cancelled** for ${sha}\n\nThe pull request changed or was closed before the review finished.${
          // A request is answered either way; an automatic review is not.
          action.reviewRequested
            ? ` Comment \`@${slug} review\` to review the latest commit.`
            : ""
        }`;
      const [reason, retry] = failureReason(action);
      return `**Review not completed** for ${sha}\n\n${reason}${
        retry
          ? ` Comment \`@${slug} review\` to try again${retry === true ? "" : ` ${retry}`}.`
          : ""
      }`;
    }
    default:
      return null;
  }
}
