import { internalMutation } from "../_generated/server";
import { internal } from "../_generated/api";
import { WEBHOOK_DELIVERY_RETENTION_MS } from "./deliveries";

const CLEANUP_BATCH_SIZE = 500;

/**
 * Delete expired delivery records a page at a time. A full page schedules
 * the next one, so the daily cron never runs an unbounded transaction.
 */
export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("githubWebhookDeliveries")
      .withIndex("by_created", (q) =>
        q.lt("createdAt", Date.now() - WEBHOOK_DELIVERY_RETENTION_MS),
      )
      .take(CLEANUP_BATCH_SIZE);
    for (const row of expired) await ctx.db.delete(row._id);
    if (expired.length === CLEANUP_BATCH_SIZE) {
      await ctx.scheduler.runAfter(
        0,
        internal.githubTriggers.internalMutation.cleanupExpired,
        {},
      );
    }
    return expired.length;
  },
});
