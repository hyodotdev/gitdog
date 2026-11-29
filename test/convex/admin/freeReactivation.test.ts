import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LEGACY_FREE_MONTHLY_TOKENS,
  PRICING,
} from "../../../convex/_ai/config";
import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { getEffectiveSubscriptionEntitlement } from "../../../convex/subscriptions/entitlement";
import { asUser } from "../../helpers/auth";
import {
  DAY_MS,
  insertAdmin,
  insertSubscription,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");
const NOV_START = Date.parse("2026-11-01T00:00:00Z");
const DEC_START = Date.parse("2026-12-01T00:00:00Z");
const NOV_30 = Date.parse("2026-11-30T12:00:00Z");

beforeEach(() => {
  stubBillingEnvironment();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Free periods around the end of the monthly allowance", () => {
  it("reactivating a Free row keeps the UTC month", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOV_30);
    const t = convexTest(schema, modules);
    const admin = await asUser(t, await insertAdmin(t));
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const subscriptionId = await insertSubscription(t, userId, {
      plan: "free",
      status: "canceled",
      includedTokens: LEGACY_FREE_MONTHLY_TOKENS,
      periodStart: NOV_START,
      periodEnd: DEC_START,
    });

    await admin.mutation(api.admin.paymentMutation.reactivateSubscription, {
      subscriptionId,
      operationId: "00000000-0000-4000-8000-000000000003",
    });
    await expect(
      t.run(async (ctx) => ctx.db.get(subscriptionId)),
    ).resolves.toMatchObject({
      status: "active",
      periodStart: NOV_START,
      periodEnd: DEC_START,
    });
  });

  it("ignores a stored Free period that runs into the next month", () => {
    const row = {
      plan: "free" as const,
      status: "active" as const,
      includedTokens: LEGACY_FREE_MONTHLY_TOKENS,
      purchasedTokens: 0,
      serviceFeeRate: PRICING.PLATFORM_FEE_FREE,
      periodStart: NOV_30,
      periodEnd: NOV_30 + 30 * DAY_MS,
    };
    expect(
      getEffectiveSubscriptionEntitlement(row, DEC_START + 4 * DAY_MS),
    ).toMatchObject({
      periodStart: DEC_START,
      periodEnd: Date.parse("2027-01-01T00:00:00Z"),
      includedTokens: 0,
    });
  });
});
