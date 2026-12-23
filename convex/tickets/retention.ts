import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { reviewedCommit, settleStatus } from "../pullRequests/internalMutation";

// The privacy policy promises action history for 12 months.
const HISTORY_RETENTION_MONTHS = 12;
// Rows hold prompts and proposals, so a page stays far below the read limit.
const HISTORY_PAGE_SIZE = 10;

function getHistoryCutoff(now: number): number {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - HISTORY_RETENTION_MONTHS);
  return cutoff.getTime();
}

/** When an action last ran, was approved or was talked to. */
function lastUsedAt(action: Doc<"ticketActions">): number {
  return Math.max(
    action.createdAt,
    action.approvedAt ?? 0,
    action.completedAt ?? 0,
    action.chatHistory.at(-1)?.timestamp ?? 0,
  );
}

/** Delete an action unless it is still in use; returns whether it did. */
async function expireAction(
  ctx: MutationCtx,
  action: Doc<"ticketActions">,
  cutoff: number,
): Promise<boolean> {
  if (lastUsedAt(action) >= cutoff) return false;
  switch (action.status) {
    // Work that is running again can carry only old times.
    case "pending":
    case "approved":
      return false;
    // End it first, so its comment on GitHub stops offering an approval. It
    // keeps its old times, and the next daily run deletes it.
    case "pending_approval":
      await ctx.db.patch(action._id, {
        status: "failed",
        errorMessage: "Not approved within 12 months",
      });
      if (action.statusCommentId !== undefined)
        await settleStatus(ctx, action._id);
      return false;
    default: {
      const reviewed = reviewedCommit(action);
      if (reviewed && (await ctx.db.get(action.ticketId)))
        await ctx.db.patch(action.ticketId, { pullRequestReviewed: reviewed });
      await ctx.db.delete(action._id);
      return true;
    }
  }
}

/** Delete a disconnected repository's ticket once its actions are gone. */
async function expireUnlinkedTicket(
  ctx: MutationCtx,
  ticket: Doc<"tickets">,
  cutoff: number,
): Promise<boolean> {
  if ((ticket.closedAt ?? 0) >= cutoff) return false;
  const action = await ctx.db
    .query("ticketActions")
    .withIndex("by_ticket", (q) => q.eq("ticketId", ticket._id))
    .first();
  if (action) return false;
  await ctx.db.delete(ticket._id);
  return true;
}

// Actions go before the tickets they belong to.
const STEPS = ["logs", "actions", "unlinked_tickets"] as const;

/**
 * Delete assistant history older than the retention period, one page per run.
 * Tickets stay while their repository is connected: they mirror what is on
 * GitHub, and later comments and edits there need them.
 */
export const deleteExpiredHistory = internalMutation({
  args: {
    step: v.optional(v.union(...STEPS.map((step) => v.literal(step)))),
    cursor: v.optional(v.string()),
    // Set by the first run: a cursor only continues the exact same range.
    cutoff: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<number> => {
    const step = args.step ?? STEPS[0];
    const cutoff = args.cutoff ?? getHistoryCutoff(Date.now());
    const options = {
      numItems: HISTORY_PAGE_SIZE,
      cursor: args.cursor ?? null,
    };

    const expirePage = async () => {
      let deleted = 0;
      switch (step) {
        case "logs": {
          const logs = await ctx.db
            .query("aiLogs")
            .withIndex("by_created", (q) => q.lt("createdAt", cutoff))
            .paginate(options);
          for (const log of logs.page) await ctx.db.delete(log._id);
          return { ...logs, deleted: logs.page.length };
        }
        case "actions": {
          const actions = await ctx.db
            .query("ticketActions")
            .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
            .paginate(options);
          for (const action of actions.page)
            if (await expireAction(ctx, action, cutoff)) deleted += 1;
          return { ...actions, deleted };
        }
        case "unlinked_tickets": {
          const tickets = await ctx.db
            .query("tickets")
            .withIndex("by_repository", (q) =>
              q.eq("repositoryId", undefined).lt("_creationTime", cutoff),
            )
            .paginate(options);
          for (const ticket of tickets.page)
            if (await expireUnlinkedTicket(ctx, ticket, cutoff)) deleted += 1;
          return { ...tickets, deleted };
        }
      }
    };

    const { deleted, isDone, continueCursor } = await expirePage();
    const nextStep = isDone ? STEPS[STEPS.indexOf(step) + 1] : step;
    if (nextStep)
      await ctx.scheduler.runAfter(
        0,
        internal.tickets.retention.deleteExpiredHistory,
        {
          step: nextStep,
          cursor: isDone ? undefined : continueCursor,
          cutoff,
        },
      );
    return deleted;
  },
});
