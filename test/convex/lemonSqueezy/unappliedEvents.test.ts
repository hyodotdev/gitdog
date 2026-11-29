import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../../../convex/_generated/dataModel";
import { hasTrustedProEntitlement } from "../../../convex/subscriptions/entitlement";
import schema from "../../../convex/schema";
import {
  DAY_MS,
  postWebhook,
  PRO_VARIANT_ID,
  SMALL_PACK_VARIANT_ID,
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

function subscriptionEvent(
  eventName: string,
  userId: string | undefined,
  status: string,
) {
  const now = Date.now();
  return {
    eventName,
    userId,
    id: "6601",
    type: "subscriptions" as const,
    attributes: {
      customer_id: 2601,
      variant_id: Number(PRO_VARIANT_ID),
      status,
      created_at: new Date(now - DAY_MS).toISOString(),
      updated_at: new Date(now).toISOString(),
      renews_at: new Date(now + 14 * DAY_MS).toISOString(),
    },
  };
}

function paidOrder(userId: string | undefined) {
  return {
    eventName: "order_created",
    userId,
    id: "6701",
    type: "orders" as const,
    attributes: {
      status: "paid",
      created_at: new Date(Date.now() - 60_000).toISOString(),
      customer_id: 2701,
      first_order_item: {
        variant_id: Number(SMALL_PACK_VARIANT_ID),
        quantity: 1,
      },
      total: 999,
      currency: "USD",
    },
  };
}

async function deletedUserId(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    await ctx.db.delete(userId);
    return userId;
  });
}

const reviews = (t: ReturnType<typeof convexTest>) =>
  t.run(async (ctx) =>
    ctx.db.query("paymentSettlementManualReviews").collect(),
  );
const wallet = (t: ReturnType<typeof convexTest>) =>
  t.run(async (ctx) =>
    (await ctx.db.query("subscriptions").collect()).reduce(
      (total, row) => total + row.purchasedTokens,
      0,
    ),
  );

describe("Lemon Squeezy Pro trials", () => {
  it("carry no Pro entitlement", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const response = await postWebhook(
      t,
      subscriptionEvent("subscription_created", userId, "on_trial"),
    );
    expect(response.status).toBe(200);
    const rows = await t.run(async (ctx) =>
      ctx.db.query("subscriptions").collect(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ plan: "pro", status: "canceled" });
    expect(hasTrustedProEntitlement(rows[0], Date.now())).toBe(false);
  });
});

describe("paid events Gitdog cannot bind to an account", () => {
  it.each([
    ["a subscription with no bound user", () => undefined],
    ["a subscription bound to a deleted user", deletedUserId],
  ] as const)("acknowledge and keep %s", async (_name, user) => {
    const t = convexTest(schema, modules);
    const userId = await user(t);
    const response = await postWebhook(
      t,
      subscriptionEvent("subscription_created", userId, "active"),
    );
    expect(response.status).toBe(200);
    expect(await reviews(t)).toEqual([
      expect.objectContaining({
        reviewType: "webhook_event",
        providerResourceId: "6601",
        lemonSqueezySubscriptionId: "6601",
        status: "open",
      }),
    ]);
    await expect(
      t.run(async (ctx) => ctx.db.query("subscriptions").collect()),
    ).resolves.toEqual([]);
  });

  it.each([
    ["an order with no bound user", () => undefined],
    ["an order bound to a deleted user", deletedUserId],
  ] as const)("acknowledge and keep %s", async (_name, user) => {
    const t = convexTest(schema, modules);
    const userId: Id<"users"> | undefined = await user(t);
    const response = await postWebhook(t, paidOrder(userId));
    expect(response.status).toBe(200);
    expect(await reviews(t)).toEqual([
      expect.objectContaining({
        reviewType: "webhook_event",
        providerResourceId: "6701",
        status: "open",
      }),
    ]);
    expect(await wallet(t)).toBe(0);
    // A redelivery keeps the one review.
    expect((await postWebhook(t, paidOrder(userId))).status).toBe(200);
    await expect(reviews(t)).resolves.toHaveLength(1);
  });
});
