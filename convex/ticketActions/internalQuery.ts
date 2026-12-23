import { internalQuery, type QueryCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { v } from "convex/values";
import { paginatedCollect } from "../_utils/pagination";

/**
 * Work that answers someone's own words: a question in a comment, or the
 * owner's feedback on a proposal. The ticket alone cannot start it again.
 */
export function isConversation(action: Doc<"ticketActions">): boolean {
  return action.actionType === "follow_up" || action.userFeedback !== undefined;
}

/**
 * Whether a format suggestion is waiting or being redone with the owner's
 * feedback. An edit ends every older one, so the ticket needs no second one.
 */
export const hasOpenFormat = internalQuery({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args): Promise<boolean> => {
    for (const status of ["pending", "pending_approval", "approved"] as const) {
      const actions = await ctx.db
        .query("ticketActions")
        .withIndex("by_ticket_and_status", (q) =>
          q.eq("ticketId", args.ticketId).eq("status", status),
        )
        .order("desc")
        .take(20);
      if (
        actions.some(
          (action) =>
            action.actionType === "format" &&
            (status !== "pending" || action.userFeedback !== undefined),
        )
      )
        return true;
    }
    return false;
  },
});

/**
 * Whether the ticket already has an answer, posted or awaiting approval,
 * written for its current title and body. Answers for older content are
 * superseded when the content changes, so another answer is not needed. An
 * answer being redone with the owner's feedback counts as well.
 */
export async function hasAnswerForCurrentContent(
  ctx: QueryCtx,
  ticket: Doc<"tickets">,
): Promise<boolean> {
  for (const status of [
    "pending",
    "completed",
    "approved",
    "pending_approval",
  ] as const) {
    // Only an edit starts an answer over with feedback beside this run.
    if (status === "pending" && ticket.aiInputVersion === 1) continue;
    const actions = await ctx.db
      .query("ticketActions")
      .withIndex("by_ticket_and_status", (q) =>
        q.eq("ticketId", ticket._id).eq("status", status),
      )
      .order("desc")
      .take(20);
    if (
      actions.some(
        (action) =>
          action.actionType === "answer" &&
          (status === "pending"
            ? action.userFeedback !== undefined
            : action.proposedChanges?.originalTitle === ticket.githubTitle &&
              action.proposedChanges?.originalBody ===
                (ticket.githubBody ?? "")),
      )
    ) {
      return true;
    }
  }
  return false;
}

export const hasAnswerForTicketContent = internalQuery({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    return ticket ? await hasAnswerForCurrentContent(ctx, ticket) : false;
  },
});

/**
 * Get action by ID (internal)
 */
export const getById = internalQuery({
  args: {
    actionId: v.id("ticketActions"),
  },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.actionId);
  },
});

/**
 * Get all actions for a ticket
 */
export const listByTicket = internalQuery({
  args: {
    ticketId: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    return await paginatedCollect(
      ctx.db
        .query("ticketActions")
        .withIndex("by_ticket", (q) => q.eq("ticketId", args.ticketId))
        .order("asc"),
    );
  },
});

/**
 * Find a completed action by its posted GitHub comment ID.
 * Used for detecting when a bot comment gets deleted on GitHub.
 */
export const findByGithubCommentId = internalQuery({
  args: {
    ticketId: v.id("tickets"),
    commentId: v.union(v.number(), v.string()),
  },
  handler: async (ctx, args) => {
    // Search through completed actions for this ticket to find one with matching commentId
    const actions = await paginatedCollect(
      ctx.db
        .query("ticketActions")
        .withIndex("by_ticket_and_status", (q) =>
          q.eq("ticketId", args.ticketId).eq("status", "completed"),
        ),
    );

    return (
      actions.find((action) => {
        const result = action.executionResult as
          { commentId?: number | string } | undefined;
        return result?.commentId === args.commentId;
      }) ?? null
    );
  },
});
