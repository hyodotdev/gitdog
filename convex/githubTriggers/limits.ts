import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  COMMAND_PAUSE_MS,
  COMMANDS_PER_DAY,
  COMMANDS_PER_HOUR,
} from "../pullRequests/commands";

export const ASSISTANT_TRIGGER_RETENTION_MS = 2 * COMMAND_PAUSE_MS;

export const ASSISTANT_TRIGGER_PAUSED_MESSAGE =
  "Skipped: this GitHub user asked Gitdog for too much work on this repository. Requests are accepted again within 24 hours.";

export type AssistantTriggerSource = "issue" | "discussion" | "follow_up";

/**
 * Count one piece of assistant work a GitHub user started on a repository,
 * with the same limits and pause as pull request commands. Returns false
 * once the user is paused; the request that pauses them is refused too.
 */
export async function claimAssistantTrigger(
  ctx: MutationCtx,
  args: {
    repositoryId: Id<"repositories">;
    githubUserId: number;
    source: AssistantTriggerSource;
  },
): Promise<boolean> {
  const now = Date.now();
  const recent = await ctx.db
    .query("assistantTriggers")
    .withIndex("by_repository_user", (q) =>
      q
        .eq("repositoryId", args.repositoryId)
        .eq("githubUserId", args.githubUserId)
        .gt("createdAt", now - COMMAND_PAUSE_MS),
    )
    .take(COMMANDS_PER_DAY + 1);
  if (recent.some((row) => row.outcome === "paused")) return false;
  const lastHour = recent.filter((row) => row.createdAt > now - 60 * 60_000);
  const pause =
    lastHour.length >= COMMANDS_PER_HOUR || recent.length >= COMMANDS_PER_DAY;
  await ctx.db.insert("assistantTriggers", {
    ...args,
    outcome: pause ? "paused" : "accepted",
    createdAt: now,
  });
  return !pause;
}
