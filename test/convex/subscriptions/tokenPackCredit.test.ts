import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PRICING } from "../../../convex/_ai/config";
import { internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import {
  DAY_MS,
  insertChatReservation,
  insertLemonProSubscription,
  insertTicketScope,
  stubBillingEnvironment,
  tokenOrderArgs,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");

beforeEach(() => {
  stubBillingEnvironment();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function endedProOwner(
  t: ReturnType<typeof convexTest>,
  fields: { billingBoundaryManualReviewReason?: string } = {},
) {
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  const periodEnd = Date.now() - 2 * DAY_MS;
  const periodStart = periodEnd - 30 * DAY_MS;
  const subscriptionId = await insertLemonProSubscription(t, userId, {
    lemonSqueezySubscriptionId: "3301",
    status: "canceled",
    periodStart,
    periodEnd,
    ...(fields.billingBoundaryManualReviewReason
      ? {
          billingBoundaryReconciliationRequired: true,
          billingBoundaryManualReviewReason:
            fields.billingBoundaryManualReviewReason,
        }
      : {}),
  });
  return { userId, subscriptionId, periodStart, periodEnd };
}

async function fulfilledState(
  t: ReturnType<typeof convexTest>,
  userId: Id<"users">,
) {
  return await t.run(async (ctx) => ({
    wallet: (
      await ctx.db
        .query("subscriptions")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .collect()
    ).reduce((total, row) => total + row.purchasedTokens, 0),
    logs: await ctx.db.query("paymentLogs").collect(),
    receipts: await ctx.db.query("paymentSettlementReceipts").collect(),
  }));
}

describe("token pack credit while an ended Pro period cannot settle", () => {
  it("credits the pack while provider usage for that period is unresolved", async () => {
    const t = convexTest(schema, modules);
    const owner = await endedProOwner(t);
    const scope = await insertTicketScope(t, owner.userId);
    await insertChatReservation(t, scope, "unresolved-pro-call", {
      status: "ambiguous",
      subscriptionId: owner.subscriptionId,
      entitlementPlan: "pro",
      quotaPeriodStart: owner.periodStart,
      quotaPeriodEnd: owner.periodEnd,
      createdAt: owner.periodStart + DAY_MS,
    });

    await expect(
      t.mutation(
        internal.subscriptions.internalMutation.fulfillTokenPackOrder,
        await tokenOrderArgs(owner.userId),
      ),
    ).resolves.toMatchObject({
      outcome: "applied",
      tokensAdded: PRICING.TOKEN_PACK_SMALL_SIZE,
    });
    const state = await fulfilledState(t, owner.userId);
    expect(state.wallet).toBe(PRICING.TOKEN_PACK_SMALL_SIZE);
    expect(state.logs).toEqual([
      expect.objectContaining({
        eventType: "order_created",
        status: "success",
        tokensAdded: PRICING.TOKEN_PACK_SMALL_SIZE,
      }),
    ]);
    expect(state.receipts).toHaveLength(1);
    // The ended period is still waiting to settle.
    await expect(
      t.run(async (ctx) =>
        ctx.db
          .query("subscriptionBillingBoundaries")
          .withIndex("by_subscription_status_and_period_end", (q) =>
            q
              .eq("subscriptionId", owner.subscriptionId)
              .eq("status", "pending"),
          )
          .collect(),
      ),
    ).resolves.toHaveLength(1);
  });

  it("credits the pack while that period is in manual review", async () => {
    const t = convexTest(schema, modules);
    const owner = await endedProOwner(t, {
      billingBoundaryManualReviewReason: "Needs an operator.",
    });

    await expect(
      t.mutation(
        internal.subscriptions.internalMutation.fulfillTokenPackOrder,
        await tokenOrderArgs(owner.userId),
      ),
    ).resolves.toMatchObject({ outcome: "applied" });
    const state = await fulfilledState(t, owner.userId);
    expect(state.wallet).toBe(PRICING.TOKEN_PACK_SMALL_SIZE);
    expect(state.logs).toHaveLength(1);
    expect(state.receipts).toHaveLength(1);
    await expect(
      t.run(async (ctx) => ctx.db.get(owner.subscriptionId)),
    ).resolves.toMatchObject({
      billingBoundaryReconciliationRequired: true,
      billingBoundaryManualReviewReason: "Needs an operator.",
    });
  });
});
