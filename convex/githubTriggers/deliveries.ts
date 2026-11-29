import type { MutationCtx } from "../_generated/server";

export const WEBHOOK_DELIVERY_RETENTION_MS = 3 * 24 * 60 * 60_000;

/** A usable `X-GitHub-Delivery` id, or undefined. */
export function readDeliveryId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id.length > 0 && id.length <= 200 ? id : undefined;
}

/**
 * Record a webhook delivery, returning false when it was seen before.
 * GitHub keeps the id when it redelivers an event.
 */
export async function claimWebhookDelivery(
  ctx: MutationCtx,
  deliveryId: string | undefined,
): Promise<boolean> {
  if (!deliveryId) return true;
  const seen = await ctx.db
    .query("githubWebhookDeliveries")
    .withIndex("by_delivery", (q) => q.eq("deliveryId", deliveryId))
    .first();
  if (seen) return false;
  await ctx.db.insert("githubWebhookDeliveries", {
    deliveryId,
    createdAt: Date.now(),
  });
  return true;
}
