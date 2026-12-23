import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { claimAssistantTrigger } from "../githubTriggers/limits";
import { isConversation } from "./internalQuery";

export const RESTART_LIMIT_MESSAGE =
  "Skipped: too many changes in a short time. Gitdog starts over again within 24 hours.";

const RESTART_WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_RESTARTS = 3;
// Nobody knows who caused a restart, so a repository's restarts share the
// request limit of one GitHub user. GitHub gives no account this id.
const UNKNOWN_GITHUB_USER_ID = 0;
// Longer than a webhook normally takes to arrive.
const OUTDATED_TICKET_CHECK_DELAY_MS = 60 * 1_000;

/**
 * Take one of the ticket's daily restarts. Call it once wherever paid work
 * starts over although no user's request limit counted it, such as after an
 * edit that only a check of GitHub's state found, and start nothing when it
 * returns false. The repository has a limit too, or many tickets would add up.
 */
export async function claimRestart(
  ctx: MutationCtx,
  ticketId: Id<"tickets">,
): Promise<boolean> {
  const ticket = await ctx.db.get(ticketId);
  const now = Date.now();
  const recent = (ticket?.uncountedRestarts ?? []).filter(
    (startedAt) => startedAt > now - RESTART_WINDOW_MS,
  );
  if (!ticket || recent.length >= MAX_RESTARTS) return false;
  const repository =
    ticket.repositoryId && (await ctx.db.get(ticket.repositoryId));
  if (
    !repository ||
    !(await claimAssistantTrigger(ctx, {
      repository,
      githubUserId: UNKNOWN_GITHUB_USER_ID,
      source: "restart",
    }))
  )
    return false;
  await ctx.db.patch(ticket._id, { uncountedRestarts: [...recent, now] });
  return true;
}

/** Closed for certain: during a check of GitHub's state the stored one may be wrong. */
export function isTicketClosed(ticket: Doc<"tickets">): boolean {
  return (
    ticket.status !== "open" && ticket.githubStateAttestationPending !== true
  );
}

/**
 * Remember on the ticket that closing or deleting it ended its first run, so
 * reopening it starts that run over. Call it wherever an action fails. A
 * claimed action may be on GitHub already, so it only counts when the caller
 * knows that it is not and that the ticket is closed. A format can fail while
 * the run still writes its answer; that run goes on.
 */
export async function rememberCutShortRun(
  ctx: MutationCtx,
  action: Doc<"ticketActions">,
  unpostedOnClosedTicket = false,
): Promise<void> {
  if (isConversation(action)) return;
  const ticket = await ctx.db.get(action.ticketId);
  if (!ticket || ticket.ticketType === "pull_request") return;
  const wasCutShort =
    unpostedOnClosedTicket ||
    (action.executionClaimedAt === undefined &&
      (isTicketClosed(ticket) || ticket.deletedAt !== undefined));
  if (!wasCutShort) return;
  const pending = await ctx.db
    .query("ticketActions")
    .withIndex("by_ticket_and_status", (q) =>
      q.eq("ticketId", ticket._id).eq("status", "pending"),
    )
    .take(20);
  if (pending.every(isConversation))
    await ctx.db.patch(ticket._id, { firstRunCutShort: true });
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
