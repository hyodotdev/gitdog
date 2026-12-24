import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GENERATION_MODEL } from "../../../convex/_ai/config";
import { internal } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import {
  insertSubscription,
  insertTicketScope,
  reservationArgs,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");

beforeEach(() => {
  stubBillingEnvironment();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function reservedTokensAt(now: number) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const t = convexTest(schema, modules);
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  const date = new Date(now);
  await insertSubscription(t, userId, {
    plan: "free",
    purchasedTokens: 10_000,
    periodStart: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
    periodEnd: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
  });
  // Already granted, so the trial does not change the wallet.
  await t.run(async (ctx) =>
    ctx.db.insert("trialCreditGrants", { userId, tokens: 0, grantedAt: now }),
  );
  const scope = await insertTicketScope(t, userId);
  const args = {
    ...reservationArgs(scope, "weighted"),
    model: GENERATION_MODEL.modelId,
  };
  await expect(
    t.mutation(internal._ai.chatBilling.reserveChatUsage, args),
  ).resolves.toMatchObject({ allowed: true });
  return await t.run(
    async (ctx) =>
      (await ctx.db.query("chatUsageReservations").unique())?.reservedTokens,
  );
}

describe("reservation quota weight", () => {
  it.each(["2027-01-10T00:00:00Z", "2027-02-10T00:00:00Z"])(
    "holds twice the bound for Opus on %s",
    async (date) => {
      await expect(reservedTokensAt(Date.parse(date))).resolves.toBe(8_000);
    },
  );
});
