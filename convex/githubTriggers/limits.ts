import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  COMMAND_PAUSE_MS,
  COMMANDS_PER_DAY,
  COMMANDS_PER_HOUR,
  isTrustedAssociation,
} from "../pullRequests/commands";
import { readLinkedGitHubAccountId } from "../users/githubAccount";

export const ASSISTANT_TRIGGER_RETENTION_MS = 2 * COMMAND_PAUSE_MS;

export const ASSISTANT_TRIGGER_PAUSED_MESSAGE =
  "Skipped: this GitHub user asked Gitdog for too much work on this repository. Requests are accepted again within 24 hours.";

export type AssistantTriggerSource =
  "issue" | "discussion" | "follow_up" | "restart";

export type TriggerLimitOutcome = "accepted" | "pause_now" | "paused";

/**
 * Apply the per-user limit shared by pull request commands and assistant
 * work: "paused" while an earlier request paused the user within the pause
 * window, "pause_now" for the request that crosses the hourly or daily limit,
 * and "accepted" otherwise. The caller records the request with the outcome.
 */
export async function readTriggerLimit(
  ctx: MutationCtx,
  table: "assistantTriggers" | "pullRequestCommands",
  repositoryId: Id<"repositories">,
  githubUserId: number,
  now: number,
): Promise<TriggerLimitOutcome> {
  const recent: Array<{ createdAt: number; outcome: "accepted" | "paused" }> =
    await ctx.db
      .query(table)
      .withIndex("by_repository_user", (q) =>
        q
          .eq("repositoryId", repositoryId)
          .eq("githubUserId", githubUserId)
          .gt("createdAt", now - COMMAND_PAUSE_MS),
      )
      .take(COMMANDS_PER_DAY + 1);
  if (recent.some((row) => row.outcome === "paused")) return "paused";
  const lastHour = recent.filter((row) => row.createdAt > now - 60 * 60_000);
  return lastHour.length >= COMMANDS_PER_HOUR ||
    recent.length >= COMMANDS_PER_DAY
    ? "pause_now"
    : "accepted";
}

/**
 * Count one piece of assistant work a GitHub user started on a repository.
 * Returns false once the user is paused; the request that pauses them is
 * refused too. The repository owner and GitHub users the repository trusts
 * (owner, member, collaborator) are not limited.
 */
export async function claimAssistantTrigger(
  ctx: MutationCtx,
  args: {
    repository: Doc<"repositories">;
    githubUserId: number;
    authorAssociation?: string;
    source: AssistantTriggerSource;
  },
): Promise<boolean> {
  if (isTrustedAssociation(args.authorAssociation)) return true;
  if (
    (await readLinkedGitHubAccountId(ctx, args.repository.userId)) ===
    String(args.githubUserId)
  ) {
    return true;
  }
  const now = Date.now();
  const limit = await readTriggerLimit(
    ctx,
    "assistantTriggers",
    args.repository._id,
    args.githubUserId,
    now,
  );
  if (limit === "paused") return false;
  await ctx.db.insert("assistantTriggers", {
    repositoryId: args.repository._id,
    githubUserId: args.githubUserId,
    source: args.source,
    outcome: limit === "pause_now" ? "paused" : "accepted",
    createdAt: now,
  });
  return limit === "accepted";
}
