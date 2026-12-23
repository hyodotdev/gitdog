import type { Id } from "../../convex/_generated/dataModel";
import type { MutationCtx } from "../../convex/_generated/server";

const LIMIT = 500;

/** Deletes everything metering and billing stored for a fixture account. */
export async function deleteFixtureUsage(
  ctx: MutationCtx,
  userId: Id<"users">,
): Promise<number> {
  const tables = await Promise.all([
    ctx.db
      .query("tokenUsage")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
    ctx.db
      .query("chatUsageReservations")
      .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
    ctx.db
      .query("tokenUsageHourlyTotals")
      .withIndex("by_user_and_hour", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
    ctx.db
      .query("tokenUsagePeriodTotals")
      .withIndex("by_user_and_period_start", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
    ctx.db
      .query("tokenUsageTotalsStates")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
    ctx.db
      .query("trialCreditGrants")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
    ctx.db
      .query("subscriptions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(LIMIT + 1),
  ]);
  if (tables.some((rows) => rows.length > LIMIT))
    throw new Error("Fixture cleanup limit exceeded");
  const rows = tables.flat();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}
