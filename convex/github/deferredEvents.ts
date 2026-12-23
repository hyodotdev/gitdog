import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, type ActionCtx } from "../_generated/server";
import {
  handleDiscussionCommentEvent,
  handleDiscussionEvent,
  handleIssueCommentEvent,
  handleIssuesEvent,
  readTicketEventTarget,
} from "./webhook";

const MINUTE_MS = 60 * 1_000;

// An access reconciliation takes seconds, or about half an hour when GitHub
// keeps failing. An event that outlasts these waits is dropped.
export const TICKET_EVENT_RETRY_DELAYS_MS = [
  15_000,
  30_000,
  MINUTE_MS,
  2 * MINUTE_MS,
  5 * MINUTE_MS,
  10 * MINUTE_MS,
  20 * MINUTE_MS,
];

// The actions the handlers act on; the rest need no look at the installation.
const TICKET_EVENT_ACTIONS = new Set<unknown>([
  "opened",
  "created",
  "edited",
  "closed",
  "reopened",
  "deleted",
  "transferred",
]);

type TicketEvent = {
  event: string;
  payload: Record<string, unknown>;
  deliveryId: string | null;
};

async function handleTicketEvent(
  ctx: ActionCtx,
  { event, payload, deliveryId }: TicketEvent,
): Promise<void> {
  switch (event) {
    case "issues":
      return await handleIssuesEvent(ctx, payload, deliveryId);
    case "issue_comment":
      return await handleIssueCommentEvent(ctx, payload);
    case "discussion":
      return await handleDiscussionEvent(ctx, payload, deliveryId);
    case "discussion_comment":
      return await handleDiscussionCommentEvent(ctx, payload);
  }
}

/**
 * Handle an issue or discussion event, or hold it while the installation's
 * access is being reconciled. Every repository is closed to webhooks then, and
 * GitHub sends an event only once.
 */
export async function handleOrDeferTicketEvent(
  ctx: ActionCtx,
  ticketEvent: TicketEvent,
  attempt = 0,
): Promise<void> {
  const target = TICKET_EVENT_ACTIONS.has(ticketEvent.payload.action)
    ? readTicketEventTarget(ticketEvent.payload)
    : null;
  const reconciling =
    target !== null &&
    (await ctx.runQuery(
      internal.github.internalQuery.isRepositoryAccessReconciling,
      {
        installationId: target.installation.id,
        githubRepositoryId: target.repository.id,
      },
    ));
  if (!reconciling) return await handleTicketEvent(ctx, ticketEvent);

  const delayMs = TICKET_EVENT_RETRY_DELAYS_MS[attempt];
  if (delayMs === undefined) {
    console.warn("Dropped a ticket event after a long access reconciliation");
    return;
  }
  await ctx.scheduler.runAfter(
    delayMs,
    internal.github.deferredEvents.retryTicketEvent,
    {
      event: ticketEvent.event,
      payload: JSON.stringify(ticketEvent.payload),
      deliveryId: ticketEvent.deliveryId,
      attempt: attempt + 1,
    },
  );
}

export const retryTicketEvent = internalAction({
  args: {
    event: v.string(),
    payload: v.string(),
    deliveryId: v.union(v.string(), v.null()),
    attempt: v.number(),
  },
  handler: async (ctx, { attempt, payload, ...ticketEvent }): Promise<void> => {
    await handleOrDeferTicketEvent(
      ctx,
      {
        ...ticketEvent,
        payload: JSON.parse(payload) as Record<string, unknown>,
      },
      attempt,
    );
  },
});
