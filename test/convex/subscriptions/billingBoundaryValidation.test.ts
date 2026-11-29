import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import {
  DAY_MS,
  insertLemonProSubscription,
  renewalInvoiceArgs,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");

beforeEach(stubBillingEnvironment);
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("renewal settlement boundary creation", () => {
  it("refuses to queue a boundary from a non-integer stored period", async () => {
    const t = convexTest(schema, modules);
    const periodEnd = Date.now() - 60_000;
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const subscriptionId = await insertLemonProSubscription(t, userId, {
      lemonSqueezySubscriptionId: "4301",
      periodStart: periodEnd - 30 * DAY_MS + 0.5,
      periodEnd,
      providerCreatedAt: periodEnd - 30 * DAY_MS,
      providerUpdatedAt: periodEnd - 30 * DAY_MS,
    });

    await expect(
      t.mutation(
        internal.subscriptions.internalMutation.settleSubscriptionInvoice,
        await renewalInvoiceArgs("4301", "7301", periodEnd),
      ),
    ).rejects.toThrow("Invalid subscription billing boundary");
    await expect(
      t.run(async (ctx) =>
        ctx.db
          .query("subscriptionBillingBoundaries")
          .withIndex("by_subscription_and_period_end", (q) =>
            q.eq("subscriptionId", subscriptionId),
          )
          .collect(),
      ),
    ).resolves.toEqual([]);
  });
});
