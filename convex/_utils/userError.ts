import { ConvexError } from "convex/values";

/**
 * Production Convex replaces plain `Error` messages with "Server Error", so a
 * refusal the user can act on is thrown as `ConvexError` data instead. The web
 * app translates `code`; the CLI and tests read `message`.
 */
export type UserErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "LEGAL_POLICY_VERSION_MISMATCH"
  | "REPOSITORY_ALREADY_CONNECTED"
  | "REPOSITORY_CLEANUP_PENDING"
  | "REPOSITORY_ACCESS_REMOVED"
  | "REPOSITORY_UNAVAILABLE"
  | "REPOSITORY_VERIFICATION_FAILED"
  | "REPOSITORY_WRITE_REQUIRED"
  | "REPOSITORY_ACCESS_UNCONFIRMED"
  | "INSTALLATION_NOT_READY"
  | "RESPONSE_STYLE_TOO_LONG"
  | "PRO_REQUIRED"
  | "OWNER_PRO_REQUIRED"
  | "GITHUB_USER_UNVERIFIED"
  | "USER_NOT_FOUND"
  | "ALREADY_MEMBER"
  | "INVITATION_ALREADY_PENDING"
  | "INVITATION_NOT_PENDING"
  | "INVITATION_EXPIRED"
  | "OWNER_CANNOT_LEAVE"
  | "ACTION_NOT_PENDING"
  | "ACTION_STALE"
  | "ASSISTANT_DISABLED"
  | "TICKET_STATE_PENDING"
  | "REVIEW_CHANGES_UNSUPPORTED"
  | "REVIEW_NOT_FAILED"
  | "BOT_PULL_REQUEST"
  | "DRAFT_PULL_REQUEST"
  | "USAGE_UNVERIFIED";

export type UserErrorData = { code: UserErrorCode; message: string };

export function userError(code: UserErrorCode, message: string): never {
  throw new ConvexError<UserErrorData>({ code, message });
}

/** GitHub did not say whether the installer may use a repository. */
export function repositoryAccessUnconfirmed(): never {
  userError(
    "REPOSITORY_ACCESS_UNCONFIRMED",
    "GitHub did not confirm your repository access. Try again shortly.",
  );
}
