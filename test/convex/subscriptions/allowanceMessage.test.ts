import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { insertSubscription, stubBillingEnvironment } from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");
// After the Free monthly allowance ended.
const NOW = Date.parse("2026-12-15T12:00:00Z");
const MONTH_START = Date.parse("2026-12-01T00:00:00Z");
const MONTH_END = Date.parse("2027-01-01T00:00:00Z");

beforeEach(() => {
  stubBillingEnvironment();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function freeOwner(t: ReturnType<typeof convexTest>, spent: number) {
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  await insertSubscription(t, userId, {
    plan: "free",
    periodStart: MONTH_START,
    periodEnd: MONTH_END,
  });
  if (spent > 0) {
    await t.run(async (ctx) =>
      ctx.db.insert("tokenUsage", {
        userId,
        usageType: "chat",
        inputTokens: spent,
        outputTokens: 0,
        totalTokens: spent,
        purchasedTokensDebited: spent,
        inputCostCents: 1,
        outputCostCents: 0,
        baseCostCents: 1,
        serviceFeeCents: 0,
        totalCostCents: 1,
        model: "claude-sonnet-5-5",
        provider: "anthropic",
        serviceFeeRate: 0.25,
        createdAt: NOW - 60_000,
      }),
    );
  }
  return userId;
}

async function refusal(t: ReturnType<typeof convexTest>, userId: Id<"users">) {
  const result = await t.query(
    internal.subscriptions.internalQuery.canPerformActionInternal,
    { userId },
  );
  expect(result).toMatchObject({ allowed: false, reason: "limit_reached" });
  return (result as { message: string }).message;
}

describe("the Free refusal once the monthly allowance has ended", () => {
  it("has no usage ratio when there were never any tokens", async () => {
    const t = convexTest(schema, modules);
    const message = await refusal(t, await freeOwner(t, 0));
    expect(message).toContain("no trial or prepaid tokens left");
    expect(message).toContain("own provider API key");
    expect(message).not.toMatch(/0 of 0|0 included|purchased|billing period/);
  });

  it("calls the spent balance trial and prepaid tokens", async () => {
    const t = convexTest(schema, modules);
    const message = await refusal(t, await freeOwner(t, 1_000));
    expect(message).toContain(
      "You've used 1,000 of 1,000 trial and prepaid tokens.",
    );
    expect(message).not.toMatch(/0 included|purchased|billing period/);
  });
});
