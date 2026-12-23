import { v } from "convex/values";
import { ChatProviderRequestError } from "./providerErrors";

export type ChatRecoveryTarget =
  | {
      kind: "initial_ticket";
      stage: "start" | "answer";
      expectedAiInputVersion: number;
      expectedIndexVersion: number;
    }
  | {
      kind: "regenerate";
      expectedAiInputVersion: number;
      expectedIndexVersion: number;
    }
  | {
      kind: "follow_up";
      forceApproval?: boolean;
      expectedAiInputVersion: number;
      expectedIndexVersion: number;
    };

export const chatRecoveryTargetValidator = v.union(
  v.object({
    kind: v.literal("initial_ticket"),
    stage: v.union(v.literal("start"), v.literal("answer")),
    expectedAiInputVersion: v.number(),
    expectedIndexVersion: v.number(),
  }),
  v.object({
    kind: v.literal("regenerate"),
    expectedAiInputVersion: v.number(),
    expectedIndexVersion: v.number(),
  }),
  v.object({
    kind: v.literal("follow_up"),
    forceApproval: v.optional(v.boolean()),
    expectedAiInputVersion: v.number(),
    expectedIndexVersion: v.number(),
  }),
);

export const PENDING_GENERATION_WATCHDOG_DELAY_MS = 10 * 60 * 1_000;
export const PENDING_GENERATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const PENDING_GENERATION_LEASE_MS = 20 * 60 * 1_000;
export const PROVIDER_START_RETRY_TIMEOUT_MS = 60 * 60 * 1_000;

export function getProviderStartRetryWindow(
  previousStartedAt: number | undefined,
  now: number = Date.now(),
): { startedAt: number; timeoutReason?: string } {
  const startedAt = previousStartedAt ?? now;
  return now - startedAt >= PROVIDER_START_RETRY_TIMEOUT_MS
    ? {
        startedAt,
        timeoutReason: "AI provider could not start durably within one hour",
      }
    : { startedAt };
}

// A replay sends the paid request again, so after an update that changed the
// prompts it can no longer match.
export const REPLAY_MISMATCH_MESSAGE =
  "Gitdog changed while this answer was being written. Ask again to get a new one.";

/** The reason to show for a generation that failed for good. */
export function generationFailureMessage(
  error: unknown,
  fallback: string,
): string {
  if (isReservationIdentityMismatch(error)) return REPLAY_MISMATCH_MESSAGE;
  return error instanceof Error ? error.message : fallback;
}

export function isReservationIdentityMismatch(error: unknown): boolean {
  // Convex appends a stack trace to the message of an error that crosses from
  // a mutation to its action, so the message is never exactly this text.
  return (
    error instanceof Error &&
    error.message.includes("AI chat reservation identity mismatch")
  );
}

/**
 * Whether sending the same request again would end the same way: the provider
 * declined it or refused the request itself, or a replay no longer matches the
 * request that was paid for. A busy, unreachable or unfunded provider is not
 * one of these.
 */
export function isPermanentGenerationFailure(
  error: unknown,
  replayReservationKey: string | undefined,
): boolean {
  if (replayReservationKey && isReservationIdentityMismatch(error)) return true;
  if (!(error instanceof ChatProviderRequestError)) return false;
  if (error.refusal !== undefined) return true;
  return (
    error.billingOutcome === "not_billed" &&
    !error.canFallback &&
    [400, 404, 413, 422].includes(error.httpStatus ?? 0)
  );
}
