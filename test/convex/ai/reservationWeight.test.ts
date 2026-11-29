import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLAUDE_API_ENDS_AT,
  GENERATION_MODELS,
} from "../../../convex/_ai/config";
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
    model: GENERATION_MODELS.openai.modelId,
    provider: "openai" as const,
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
  it("holds twice the bound while Claude can still serve", async () => {
    await expect(reservedTokensAt(CLAUDE_API_ENDS_AT - 60_000)).resolves.toBe(
      8_000,
    );
  });

  it("holds the bound once only the fallback model can serve", async () => {
    await expect(reservedTokensAt(CLAUDE_API_ENDS_AT + 60_000)).resolves.toBe(
      4_000,
    );
  });
});
