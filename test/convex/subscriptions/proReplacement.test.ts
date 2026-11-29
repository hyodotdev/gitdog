import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import {
  DAY_MS,
  insertChatReservation,
  insertLemonProSubscription,
  insertSubscription,
  insertTicketScope,
  postWebhook,
  PRO_VARIANT_ID,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");

beforeEach(() => {
  stubBillingEnvironment();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function subscriptionCreated(userId: string, id = "5501") {
  const now = Date.now();
  return {
    eventName: "subscription_created",
    userId,
    id,
    type: "subscriptions" as const,
    attributes: {
      customer_id: 2501,
      variant_id: Number(PRO_VARIANT_ID),
      status: "active",
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
      renews_at: new Date(now + 30 * DAY_MS).toISOString(),
    },
  };
}

async function subscriptionRows(
  t: ReturnType<typeof convexTest>,
  userId: Id<"users">,
) {
  return await t.run(async (ctx) =>
    ctx.db
      .query("subscriptions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect(),
  );
}

async function refusal(t: ReturnType<typeof convexTest>, userId: Id<"users">) {
  const as = await asUser(t, userId);
  try {
    await as.action(api.subscriptions.action.createCheckoutUrl, {
      plan: "pro",
    });
  } catch (error) {
    if (error instanceof ConvexError) return error.data;
    throw error;
  }
  return null;
}

describe("a new Pro subscription next to an older Pro row", () => {
  it("is applied when an admin-reactivated row is past its period", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const periodEnd = Date.now() - DAY_MS;
    // Admin reactivation leaves the row "active" after its period ends.
    const legacyId = await insertSubscription(t, userId, {
      plan: "pro",
      status: "active",
      periodStart: periodEnd - 30 * DAY_MS,
      periodEnd,
      proEntitlementProvenance: {
        source: "admin_override",
        verifiedAt: periodEnd - 30 * DAY_MS,
      },
    });

    const response = await postWebhook(t, subscriptionCreated(userId));
    expect(response.status).toBe(200);
    const rows = await subscriptionRows(t, userId);
    expect(rows.find((row) => row._id === legacyId)).toMatchObject({
      status: "expired",
    });
    expect(
      rows.find((row) => row.lemonSqueezySubscriptionId === "5501"),
    ).toMatchObject({ plan: "pro", status: "active" });
  });

  it("is retried while usage from the ended period is still finalizing", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const now = Date.now();
    const periodStart = now - 31 * DAY_MS;
    const periodEnd = now - DAY_MS;
    const legacyId = await insertLemonProSubscription(t, userId, {
      lemonSqueezySubscriptionId: "5500",
      status: "expired",
      periodStart,
      periodEnd,
    });
    // A review call from the end of the old period is still in flight.
    await insertChatReservation(
      t,
      await insertTicketScope(t, userId),
      "late-review",
      {
        status: "ambiguous",
        createdAt: periodEnd - DAY_MS,
        subscriptionId: legacyId,
        entitlementPlan: "pro",
        quotaPeriodStart: periodStart,
        quotaPeriodEnd: periodEnd,
      },
    );

    const response = await postWebhook(t, subscriptionCreated(userId));
    expect(response.status).toBeGreaterThanOrEqual(500);
    await expect(
      t.run(async (ctx) =>
        ctx.db.query("paymentSettlementManualReviews").collect(),
      ),
    ).resolves.toEqual([]);
    await expect(refusal(t, userId)).resolves.toMatchObject({
      code: "checkout_refused",
      reason: "settlement_pending",
    });
  });

  it("is acknowledged and kept for review while the older one is still paid", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const now = Date.now();
    await insertLemonProSubscription(t, userId, {
      lemonSqueezySubscriptionId: "5500",
      status: "canceled",
      periodStart: now - 10 * DAY_MS,
      periodEnd: now + 20 * DAY_MS,
    });

    const response = await postWebhook(t, subscriptionCreated(userId));
    expect(response.status).toBe(200);
    expect(
      (await subscriptionRows(t, userId)).map(
        (row) => row.lemonSqueezySubscriptionId,
      ),
    ).toEqual(["5500"]);
    const reviews = await t.run(async (ctx) =>
      ctx.db.query("paymentSettlementManualReviews").collect(),
    );
    expect(reviews).toEqual([
      expect.objectContaining({
        reviewType: "webhook_event",
        providerResourceId: "5501",
        userId,
        lemonSqueezySubscriptionId: "5501",
        reason:
          "subscription_created: User already has an active trusted subscription",
      }),
    ]);

    // A redelivery does not add a second review.
    expect((await postWebhook(t, subscriptionCreated(userId))).status).toBe(
      200,
    );
    await expect(
      t.run(async (ctx) =>
        ctx.db.query("paymentSettlementManualReviews").collect(),
      ),
    ).resolves.toHaveLength(1);
  });
});

describe("Pro checkout guard", () => {
  it("refuses a caller whose cancelled subscription is still in its period", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const now = Date.now();
    await insertLemonProSubscription(t, userId, {
      lemonSqueezySubscriptionId: "5600",
      status: "canceled",
      periodStart: now - 10 * DAY_MS,
      periodEnd: now + 20 * DAY_MS,
    });
    await expect(refusal(t, userId)).resolves.toMatchObject({
      code: "checkout_refused",
      reason: "already_pro",
    });
  });

  it("refuses a caller whose subscription is in dunning", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const now = Date.now();
    await insertLemonProSubscription(t, userId, {
      lemonSqueezySubscriptionId: "5700",
      periodStart: now - 40 * DAY_MS,
      periodEnd: now - 10 * DAY_MS,
    });
    const response = await postWebhook(t, {
      eventName: "subscription_updated",
      userId,
      id: "5700",
      type: "subscriptions",
      attributes: {
        customer_id: 2201,
        variant_id: Number(PRO_VARIANT_ID),
        status: "past_due",
        created_at: new Date(now - 40 * DAY_MS).toISOString(),
        updated_at: new Date(now - DAY_MS).toISOString(),
        renews_at: new Date(now + DAY_MS).toISOString(),
      },
    });
    expect(response.status).toBe(200);
    await expect(refusal(t, userId)).resolves.toMatchObject({
      code: "checkout_refused",
      reason: "past_due",
    });
  });

  it("lets a Free caller through to the checkout", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    await expect(
      t.query(internal.subscriptions.internalQuery.getProCheckoutRefusal, {
        userId,
      }),
    ).resolves.toBeNull();
  });
});
