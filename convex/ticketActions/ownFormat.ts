import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalQuery,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { buildFormattedGitdogBody } from "../_utils/gitdogFormat";
import {
  attachExecutionMarker,
  extractExecutionMarkerKey,
} from "./executionRecovery";

// Approving Gitdog's formatting rewrites the ticket that an answer was, or is
// being, written for. The words are still the author's, so that answer stays
// valid. Only text that is exactly what the approved formatting writes counts;
// any other edit makes the answer stale.

type TicketContent = { title: string; body: string };

function ticketContent(ticket: Doc<"tickets">): TicketContent {
  return { title: ticket.githubTitle, body: ticket.githubBody ?? "" };
}

function isSameContent(left: TicketContent, right: TicketContent): boolean {
  return left.title === right.title && left.body === right.body;
}

/** The ticket before and after an approved formatting action. */
function readFormatEdit(
  action: Doc<"ticketActions">,
): { before: TicketContent; after: TicketContent } | null {
  if (
    action.actionType !== "format" ||
    (action.status !== "approved" && action.status !== "completed") ||
    !action.executionIdempotencyKey
  ) {
    return null;
  }
  const changes = action.proposedChanges;
  const formattedBody = buildFormattedGitdogBody(
    changes?.suggestedBody,
    changes?.changesSummary || "Formatting improvements",
  );
  if (
    !formattedBody ||
    typeof changes?.suggestedTitle !== "string" ||
    typeof changes.originalTitle !== "string" ||
    typeof changes.originalBody !== "string"
  ) {
    return null;
  }
  return {
    before: { title: changes.originalTitle, body: changes.originalBody },
    after: {
      title: changes.suggestedTitle,
      body: attachExecutionMarker(
        formattedBody,
        action.executionIdempotencyKey,
      ),
    },
  };
}

/** The formatting action that wrote exactly this content on the ticket. */
export async function findOwnFormat(
  ctx: Pick<QueryCtx, "db">,
  ticketId: Id<"tickets">,
  content: TicketContent,
): Promise<{ action: Doc<"ticketActions">; before: TicketContent } | null> {
  const executionKey = extractExecutionMarkerKey(content.body);
  if (!executionKey) return null;
  const action = await ctx.db
    .query("ticketActions")
    .withIndex("by_execution_idempotency_key", (q) =>
      q.eq("executionIdempotencyKey", executionKey),
    )
    .unique();
  const edit = action?.ticketId === ticketId ? readFormatEdit(action) : null;
  return action && edit && isSameContent(edit.after, content)
    ? { action, before: edit.before }
    : null;
}

/**
 * An answer's proposal, moved to the ticket's current content when only
 * Gitdog's own formatting separates the two.
 */
export async function moveProposalToOwnFormat(
  ctx: MutationCtx,
  ticket: Doc<"tickets">,
  actionType: Doc<"ticketActions">["actionType"],
  proposedChanges: Doc<"ticketActions">["proposedChanges"],
): Promise<Doc<"ticketActions">["proposedChanges"]> {
  if (actionType !== "answer" && actionType !== "follow_up")
    return proposedChanges;
  const written = {
    title: proposedChanges?.originalTitle,
    body: proposedChanges?.originalBody,
  };
  const current = ticketContent(ticket);
  if (isSameContent(written, current)) return proposedChanges;
  const format = await findOwnFormat(ctx, ticket._id, current);
  return format && isSameContent(written, format.before)
    ? {
        ...proposedChanges,
        originalTitle: current.title,
        originalBody: current.body,
      }
    : proposedChanges;
}

/**
 * Store what an applied formatting action wrote, and move the answers waiting
 * on the ticket to it. Does nothing once the ticket holds any other content.
 */
export async function applyOwnFormat(
  ctx: MutationCtx,
  action: Doc<"ticketActions">,
): Promise<void> {
  const edit = readFormatEdit(action);
  const ticket = edit ? await ctx.db.get(action.ticketId) : null;
  if (!edit || !ticket || !isSameContent(ticketContent(ticket), edit.before))
    return;
  const formatted = {
    ...ticket,
    githubTitle: edit.after.title,
    githubBody: edit.after.body,
  };
  await ctx.db.patch(ticket._id, {
    githubTitle: formatted.githubTitle,
    githubBody: formatted.githubBody,
  });
  for (const status of ["pending_approval", "approved"] as const) {
    const waiting = await ctx.db
      .query("ticketActions")
      .withIndex("by_ticket_and_status", (q) =>
        q.eq("ticketId", ticket._id).eq("status", status),
      )
      .take(100);
    for (const proposal of waiting) {
      const proposedChanges = await moveProposalToOwnFormat(
        ctx,
        formatted,
        proposal.actionType,
        proposal.proposedChanges,
      );
      if (proposedChanges !== proposal.proposedChanges)
        await ctx.db.patch(proposal._id, { proposedChanges });
    }
  }
}

export const isOwnFormatOf = internalQuery({
  args: { ticketId: v.id("tickets"), title: v.string(), body: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const ticket = await ctx.db.get(args.ticketId);
    const format =
      ticket &&
      (await findOwnFormat(ctx, args.ticketId, ticketContent(ticket)));
    return Boolean(format && isSameContent(format.before, args));
  },
});

/** Whether someone other than Gitdog changed the ticket since the snapshot. */
export async function hasTicketContentChanged(
  ctx: ActionCtx,
  ticket: Doc<"tickets">,
  snapshot: TicketContent,
): Promise<boolean> {
  if (isSameContent(ticketContent(ticket), snapshot)) return false;
  return !(await ctx.runQuery(internal.ticketActions.ownFormat.isOwnFormatOf, {
    ticketId: ticket._id,
    ...snapshot,
  }));
}
