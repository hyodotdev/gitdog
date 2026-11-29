import { ConvexError } from "convex/values";
import { TFunction } from "i18next";

const UNEXPECTED_ERROR_KEY = "errors.generic.unexpected";

/** The `code` of a `ConvexError` the backend threw on purpose. */
export function getServerErrorCode(error: unknown): string | null {
  if (!(error instanceof ConvexError)) return null;
  const data: unknown = error.data;
  if (typeof data !== "object" || data === null) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * The `reason` a `ConvexError` carries next to its code. Callers that offer
 * their own text per reason (checkout refusals, provider key checks) read it
 * first and fall back to `getErrorMessage`.
 */
export function getServerErrorReason(error: unknown): string | null {
  if (!(error instanceof ConvexError)) return null;
  const data: unknown = error.data;
  if (typeof data !== "object" || data === null) return null;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : null;
}

/**
 * The text to show for a failed Convex call. Production Convex redacts plain
 * `Error` messages to "Server Error", so only `ConvexError` data is trusted:
 * a known code is translated, an unknown one shows its server message, and
 * anything else shows the caller's fallback.
 */
export function getErrorMessage(
  error: unknown,
  t: TFunction,
  fallbackKey: string = UNEXPECTED_ERROR_KEY,
): string {
  const code = getServerErrorCode(error);
  if (code === null) return t(fallbackKey);
  const { message } = (error as ConvexError<{ message?: string }>).data;
  return t(`errors.codes.${code}`, {
    defaultValue: typeof message === "string" ? message : t(fallbackKey),
  });
}

/**
 * Translate a ticket failure. Stored failure text is shown as written when no
 * pattern matches; a thrown error never shows its raw message.
 */
export function translateErrorMessage(
  error: unknown,
  t: TFunction,
  fallbackKey: string = UNEXPECTED_ERROR_KEY,
): string {
  if (getServerErrorCode(error) !== null) {
    return getErrorMessage(error, t, fallbackKey);
  }
  if (typeof error !== "string" && !(error instanceof Error)) {
    return t(fallbackKey);
  }
  const message = typeof error === "string" ? error : error.message;
  const lowerMessage = message.toLowerCase();

  const keyFailure = getProviderKeyFailure(message);
  if (keyFailure) {
    return t(`errors.providerKey.${keyFailure.kind}`, {
      provider: keyFailure.provider ?? t("errors.providerKey.yourProvider"),
    });
  }

  // Discussion errors
  if (lowerMessage.includes("failed to find discussion")) {
    return t("errors.discussion.notFound");
  }
  if (lowerMessage.includes("failed to update discussion")) {
    return t("errors.discussion.updateFailed");
  }
  if (lowerMessage.includes("failed to add comment to discussion")) {
    return t("errors.discussion.commentFailed");
  }
  if (lowerMessage.includes("unable to access discussion")) {
    return t("errors.discussion.accessDenied");
  }
  if (
    lowerMessage.includes("discussion") &&
    lowerMessage.includes("not found")
  ) {
    return t("errors.discussion.notFound");
  }

  // Issue errors
  if (lowerMessage.includes("failed to update issue")) {
    return t("errors.issue.updateFailed");
  }
  if (lowerMessage.includes("failed to add issue comment")) {
    return t("errors.issue.commentFailed");
  }

  // Token limit errors
  if (
    lowerMessage.includes("token limit") ||
    lowerMessage.includes("limit reached")
  ) {
    return t("errors.tokenLimit.limitReached");
  }

  // Generic errors
  if (
    lowerMessage.includes("permission denied") ||
    lowerMessage.includes("insufficient permissions") ||
    lowerMessage.includes("resource not accessible by integration") ||
    lowerMessage.includes("github denied access to review source")
  ) {
    return t("errors.generic.permissionDenied");
  }
  if (lowerMessage.includes("not found")) {
    return t("errors.generic.notFound");
  }
  if (lowerMessage.includes("network") || lowerMessage.includes("fetch")) {
    return t("errors.generic.networkError");
  }

  return typeof error === "string" ? message : t(fallbackKey);
}

export type ProviderKeyFailure =
  | "invalid"
  | "outOfCredit"
  | "rateLimited"
  | "unavailable"
  | "unreadable"
  | "removed"
  | "serviceUnavailable";

const PROVIDER_KEY_FAILURES: Array<[RegExp, ProviderKeyFailure]> = [
  [/^Your (Anthropic|OpenAI) API key was rejected/, "invalid"],
  [/^Your (Anthropic|OpenAI) API key is out of credit/, "outOfCredit"],
  [/^Your (Anthropic|OpenAI) API key hit its rate limit/, "rateLimited"],
  [/^Your (Anthropic|OpenAI) API key can no longer be read/, "unreadable"],
  [/^Your (Anthropic|OpenAI) API key is no longer available/, "unavailable"],
  [/^Your AI provider API key is no longer available/, "unavailable"],
  [/^This request started on your own API key/, "removed"],
  [/^Gitdog can't use saved API keys right now/, "serviceUnavailable"],
];

/**
 * Recognize a failure caused by the user's own provider key, using the
 * fixed messages the backend writes for those failures.
 */
export function getProviderKeyFailure(
  message: string,
): { kind: ProviderKeyFailure; provider?: string } | null {
  for (const [pattern, kind] of PROVIDER_KEY_FAILURES) {
    const match = pattern.exec(message);
    if (match) return { kind, provider: match[1] };
  }
  return null;
}

/** The text to show when inviting a team member fails. */
export function getInviteErrorMessage(error: unknown, t: TFunction): string {
  switch (getServerErrorCode(error)) {
    case "PRO_REQUIRED":
      return t("team.proRequired");
    case "BAD_REQUEST":
      return t("team.inviteModal.invalidUsername");
    case "USER_NOT_FOUND":
      return t("team.inviteModal.userNotFound");
    case "ALREADY_MEMBER":
      return t("team.inviteModal.alreadyMember");
    case "INVITATION_ALREADY_PENDING":
      return t("team.inviteModal.alreadyInvited");
    case "FORBIDDEN":
      return t("team.ownerOnly");
    case "REPOSITORY_UNAVAILABLE":
    case "INSTALLATION_NOT_READY":
      return t("team.inviteModal.repositoryUnavailable");
    default:
      return getErrorMessage(error, t, "team.inviteModal.inviteFailed");
  }
}
