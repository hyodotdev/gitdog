import { describe, expect, it } from "vitest";

import {
  LEGACY_FREE_MONTHLY_TOKENS,
  PRICING,
} from "../../../convex/_ai/config";
import { calculateChatCost } from "../../../convex/tokenUsage/internalMutation";

describe("plan allowances and fees", () => {
  it("keeps what each plan and token pack was sold with", () => {
    expect(LEGACY_FREE_MONTHLY_TOKENS).toBe(100_000);
    expect(PRICING).toMatchObject({
      PLATFORM_FEE_FREE: 0.25,
      PLATFORM_FEE_PRO: 0.18,
      PLATFORM_FEE_TOKEN_PACK_SMALL: 0.25,
      PLATFORM_FEE_TOKEN_PACK_LARGE: 0.2,
      PRO_INCLUDED_TOKENS: 2_400_000,
      TOKEN_PACK_SMALL_SIZE: 2_200_000,
      TOKEN_PACK_LARGE_SIZE: 7_500_000,
      TOKEN_PACK_SMALL_PRICE: 9.99,
      TOKEN_PACK_LARGE_PRICE: 29.99,
    });
    expect(
      PRICING.TOKEN_PACK_LARGE_PRICE / PRICING.TOKEN_PACK_LARGE_SIZE,
    ).toBeLessThan(
      PRICING.TOKEN_PACK_SMALL_PRICE / PRICING.TOKEN_PACK_SMALL_SIZE,
    );
  });

  // Provider cost accounting, not a customer charge.
  it.each([
    ["Free", PRICING.PLATFORM_FEE_FREE, 10_000, 2_000, 4, 1],
    ["Pro", PRICING.PLATFORM_FEE_PRO, 80_000, 20_000, 36, 6.48],
    [
      "small token pack",
      PRICING.PLATFORM_FEE_TOKEN_PACK_SMALL,
      800_000,
      200_000,
      360,
      90,
    ],
  ])(
    "adds the %s fee to the provider cost",
    (_plan, feeRate, inputTokens, outputTokens, baseCents, feeCents) => {
      const costs = calculateChatCost(
        inputTokens,
        outputTokens,
        feeRate,
        "claude-sonnet-5-5",
        "anthropic",
      );
      expect(costs.baseCostCents).toBeCloseTo(baseCents);
      expect(costs.serviceFeeCents).toBeCloseTo(feeCents);
      expect(costs.totalCostCents).toBeCloseTo(baseCents + feeCents);
    },
  );
});
