import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { ASSISTANT_TRIGGER_PAUSED_MESSAGE } from "../githubTriggers/limits";

export const SUPERSEDED_BY_EDIT_MESSAGE = "Superseded by newer ticket content";

const RESTART_WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_RESTARTS = 3;
// Longer than a webhook normally takes to arrive.
const OUTDATED_TICKET_CHECK_DELAY_MS = 60 * 1_000;

/**
 * Whether paid work may start over although nobody's request limit counts it,
 * such as after a refused edit or a quick close and reopen. Each restart
 * leaves failed actions behind, and those that ended together are one restart.
 * Work ended by an accepted edit was counted with that edit.
 */
export async function canRestartWork(
  ctx: MutationCtx,
  ticketId: Id<"tickets">,
): Promise<boolean> {
  const recent = await ctx.db
    .query("ticketActions")
    .withIndex("by_ticket", (q) =>
      q
        .eq("ticketId", ticketId)
        .gt("_creationTime", Date.now() - RESTART_WINDOW_MS),
    )
    .take(100);
  const failed = recent.filter(
    (action) =>
      action.status === "failed" &&
      action.errorMessage !== SUPERSEDED_BY_EDIT_MESSAGE &&
      action.errorMessage !== ASSISTANT_TRIGGER_PAUSED_MESSAGE,
  );
  const restarts = new Set(failed.map((action) => action.completedAt)).size;
  return recent.length < 100 && restarts < MAX_RESTARTS;
}

// Every way an action ends because its ticket was closed or deleted.
const CUT_SHORT_MESSAGES = [
  "Ticket is no longer open",
  "Ticket was deleted",
  "Ticket closed before AI generation completed",
  "Ticket closed before AI result publication",
  "Ticket changed or closed during AI analysis",
];

/** Whether closing or deleting the ticket ended this action. */
export function wasCutShort(action: Doc<"ticketActions">): boolean {
  return (
    action.status === "failed" &&
    CUT_SHORT_MESSAGES.includes(action.errorMessage ?? "")
  );
}

/**
 * Repair a ticket whose stored text differs from GitHub's. The edit's webhook
 * may only be late, so the check waits for it first.
 */
export async function scheduleOutdatedTicketCheck(
  ctx: ActionCtx,
  ticket: Doc<"tickets">,
  live: { state: string; title: string; body?: string | null },
): Promise<void> {
  if (
    live.state !== "open" ||
    (live.title === ticket.githubTitle &&
      (live.body || "") === (ticket.githubBody ?? ""))
  )
    return;
  await ctx.scheduler.runAfter(
    OUTDATED_TICKET_CHECK_DELAY_MS,
    internal.ticketActions.internalMutation.checkOutdatedTicket,
    {
      ticketId: ticket._id,
      expectedAiInputVersion: ticket.aiInputVersion,
    },
  );
}
