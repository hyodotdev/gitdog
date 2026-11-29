import { internalMutation } from "../_generated/server";
import { internal } from "../_generated/api";
import { WEBHOOK_DELIVERY_RETENTION_MS } from "./deliveries";
import { ASSISTANT_TRIGGER_RETENTION_MS } from "./limits";

const CLEANUP_BATCH_SIZE = 500;

/**
 * Delete expired delivery and trigger records a page at a time. A full page
 * schedules the next one, so the daily cron never runs an unbounded
 * transaction.
 */
export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const deliveries = await ctx.db
      .query("githubWebhookDeliveries")
      .withIndex("by_created", (q) =>
        q.lt("createdAt", now - WEBHOOK_DELIVERY_RETENTION_MS),
      )
      .take(CLEANUP_BATCH_SIZE);
    const triggers = await ctx.db
      .query("assistantTriggers")
      .withIndex("by_created", (q) =>
        q.lt("createdAt", now - ASSISTANT_TRIGGER_RETENTION_MS),
      )
      .take(CLEANUP_BATCH_SIZE);
    for (const row of [...deliveries, ...triggers])
      await ctx.db.delete(row._id);
    if (
      deliveries.length === CLEANUP_BATCH_SIZE ||
      triggers.length === CLEANUP_BATCH_SIZE
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.githubTriggers.internalMutation.cleanupExpired,
        {},
      );
    }
    return deliveries.length + triggers.length;
  },
});
