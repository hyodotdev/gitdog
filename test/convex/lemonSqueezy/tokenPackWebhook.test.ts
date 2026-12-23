import { createCheckout } from "@lemonsqueezy/lemonsqueezy.js";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PRICING } from "../../../convex/_ai/config";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import {
  DAY_MS,
  insertLemonProSubscription,
  LARGE_PACK_VARIANT_ID,
  postWebhook,
  PRO_VARIANT_ID,
  SMALL_PACK_VARIANT_ID,
  stubBillingEnvironment,
} from "../billingFixture";

vi.mock("@lemonsqueezy/lemonsqueezy.js", () => ({
  lemonSqueezySetup: vi.fn(),
  createCheckout: vi.fn(),
}));

const modules = import.meta.glob("../../../convex/**/*.ts");

beforeEach(() => {
  stubBillingEnvironment();
  for (const method of ["log", "warn", "error"] as const)
    vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const insertUser = (t: ReturnType<typeof convexTest>) =>
  t.run(async (ctx) => ctx.db.insert("users", {}));

function payOrder(
  t: ReturnType<typeof convexTest>,
  userId: Id<"users">,
  variantId: string,
  orderId = "8201",
) {
  return postWebhook(t, {
    eventName: "order_created",
    userId,
    id: orderId,
    type: "orders",
    attributes: {
      status: "paid",
      created_at: new Date(Date.now() - 60_000).toISOString(),
      customer_id: 2801,
      first_order_item: { variant_id: Number(variantId), quantity: 1 },
      total: variantId === LARGE_PACK_VARIANT_ID ? 2_999 : 999,
      currency: "USD",
    },
  });
}

async function wallet(t: ReturnType<typeof convexTest>, userId: Id<"users">) {
  const rows = await t.run(async (ctx) =>
    ctx.db
      .query("subscriptions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect(),
  );
  return rows.reduce((total, row) => total + row.purchasedTokens, 0);
}

describe("paid token pack orders", () => {
  it("credit the size of each pack bought", async () => {
    const t = convexTest(schema, modules);
    const userId = await insertUser(t);

    expect((await payOrder(t, userId, SMALL_PACK_VARIANT_ID)).status).toBe(200);
    expect(await wallet(t, userId)).toBe(PRICING.TOKEN_PACK_SMALL_SIZE);

    expect(
      (await payOrder(t, userId, LARGE_PACK_VARIANT_ID, "8202")).status,
    ).toBe(200);
    expect(await wallet(t, userId)).toBe(
      PRICING.TOKEN_PACK_SMALL_SIZE + PRICING.TOKEN_PACK_LARGE_SIZE,
    );
  });

  it("add to a Pro plan without changing it", async () => {
    const t = convexTest(schema, modules);
    const userId = await insertUser(t);
    const subscriptionId = await insertLemonProSubscription(t, userId, {
      lemonSqueezySubscriptionId: "5801",
      periodStart: Date.now() - DAY_MS,
      periodEnd: Date.now() + 29 * DAY_MS,
    });

    expect((await payOrder(t, userId, LARGE_PACK_VARIANT_ID)).status).toBe(200);

    await expect(
      t.run(async (ctx) => ctx.db.get(subscriptionId)),
    ).resolves.toMatchObject({
      plan: "pro",
      status: "active",
      includedTokens: PRICING.PRO_INCLUDED_TOKENS,
    });
    expect(await wallet(t, userId)).toBe(PRICING.TOKEN_PACK_LARGE_SIZE);
  });

  it("credit nothing for the Pro order or an unknown product", async () => {
    const t = convexTest(schema, modules);
    const userId = await insertUser(t);

    expect((await payOrder(t, userId, PRO_VARIANT_ID)).status).toBe(200);
    // Lemon Squeezy keeps retrying until the product is configured.
    expect(
      (await payOrder(t, userId, "9999", "8202")).status,
    ).toBeGreaterThanOrEqual(400);
    expect(await wallet(t, userId)).toBe(0);
  });
});

describe("token pack checkout", () => {
  it.each([
    ["small", SMALL_PACK_VARIANT_ID],
    ["large", LARGE_PACK_VARIANT_ID],
  ] as const)(
    "binds the %s pack to the signed-in user",
    async (packSize, variantId) => {
      vi.stubEnv("LS_API_KEY", "test-key");
      const url = `https://gitdog.lemonsqueezy.com/checkout/${packSize}`;
      vi.mocked(createCheckout).mockResolvedValue({
        statusCode: 201,
        error: null,
        data: { data: { attributes: { url } } },
      } as Awaited<ReturnType<typeof createCheckout>>);
      const t = convexTest(schema, modules);
      const userId = await insertUser(t);
      const user = await asUser(t, userId);

      await expect(
        user.action(api.subscriptions.action.createTokenPackCheckoutUrl, {
          packSize,
        }),
      ).resolves.toEqual({ checkoutUrl: url });
      expect(createCheckout).toHaveBeenCalledWith(
        "1001",
        variantId,
        expect.objectContaining({
          checkoutData: { custom: { user_id: userId } },
        }),
      );
    },
  );
});
