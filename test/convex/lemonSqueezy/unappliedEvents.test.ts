import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { hasTrustedProEntitlement } from "../../../convex/subscriptions/entitlement";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import {
  DAY_MS,
  insertAdmin,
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
  it("are kept for review without a Pro row", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const response = await postWebhook(
      t,
      subscriptionEvent("subscription_created", userId, "on_trial"),
    );
    expect(response.status).toBe(200);
    await expect(
      t.run(async (ctx) => ctx.db.query("subscriptions").collect()),
    ).resolves.toEqual([]);
    expect(await reviews(t)).toEqual([
      expect.objectContaining({
        reviewType: "webhook_event",
        providerResourceId: "6601",
        userId,
        reason:
          "subscription_created: Pro subscriptions are sold without a trial",
      }),
    ]);
  });

  it("get Pro once Lemon Squeezy reports the subscription active", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    await postWebhook(
      t,
      subscriptionEvent("subscription_created", userId, "on_trial"),
    );
    const response = await postWebhook(
      t,
      subscriptionEvent("subscription_updated", userId, "active"),
    );
    expect(response.status).toBe(200);
    const rows = await t.run(async (ctx) =>
      ctx.db.query("subscriptions").collect(),
    );
    expect(rows).toHaveLength(1);
    expect(hasTrustedProEntitlement(rows[0], Date.now())).toBe(true);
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

describe("open payment reviews", () => {
  async function openReview(t: ReturnType<typeof convexTest>) {
    const response = await postWebhook(
      t,
      subscriptionEvent("subscription_created", undefined, "active"),
    );
    expect(response.status).toBe(200);
    return (await reviews(t))[0];
  }
  const report = (t: ReturnType<typeof convexTest>) =>
    t.mutation(
      internal.paymentLogs.internalMutation.reportOpenSettlementReviews,
      {},
    );

  it("are reported daily until an admin resolves one with a note", async () => {
    const t = convexTest(schema, modules);
    const review = await openReview(t);
    vi.mocked(console.error).mockClear();
    expect(await report(t)).toEqual({ open: 1 });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        `Open payment review ${review._id} (webhook_event, provider resource 6601)`,
      ),
    );

    const admin = await asUser(t, await insertAdmin(t));
    const resolve = (note: string) =>
      admin.mutation(api.admin.paymentMutation.resolveSettlementReview, {
        manualReviewId: review._id,
        note,
      });
    await expect(resolve(" Refunded in Lemon Squeezy ")).resolves.toEqual({
      success: true,
    });
    // The same note again is a no-op; a different one is refused.
    await expect(resolve("Refunded in Lemon Squeezy")).resolves.toEqual({
      success: true,
      idempotent: true,
    });
    await expect(resolve("Another note")).rejects.toMatchObject({
      data: { code: "BAD_REQUEST" },
    });
    expect((await reviews(t))[0]).toMatchObject({
      status: "resolved",
      resolutionAction: "resolve",
      resolutionNote: "Refunded in Lemon Squeezy",
    });
    expect(await report(t)).toEqual({ open: 0 });
  });

  it("reopen when the same event fails again after being resolved", async () => {
    const t = convexTest(schema, modules);
    const review = await openReview(t);
    await (
      await asUser(t, await insertAdmin(t))
    ).mutation(api.admin.paymentMutation.resolveSettlementReview, {
      manualReviewId: review._id,
      note: "Handled",
    });
    const response = await postWebhook(
      t,
      subscriptionEvent("subscription_created", undefined, "active"),
    );
    expect(response.status).toBe(200);
    const [reopened] = await reviews(t);
    expect(reopened).toMatchObject({ _id: review._id, status: "open" });
    expect(reopened.resolutionNote).toBeUndefined();
    expect(reopened.resolvedAt).toBeUndefined();
  });

  it("are resolved only by an admin", async () => {
    const t = convexTest(schema, modules);
    const review = await openReview(t);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    await expect(
      (await asUser(t, userId)).mutation(
        api.admin.paymentMutation.resolveSettlementReview,
        { manualReviewId: review._id, note: "Handled" },
      ),
    ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });
    expect((await reviews(t))[0]).toMatchObject({ status: "open" });
  });
});
