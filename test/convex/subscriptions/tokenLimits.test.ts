import { describe, it, expect, beforeEach } from "vitest";
import {
  CHAT_MODELS,
  PRICING,
  LEGACY_FREE_MONTHLY_TOKENS,
} from "../../../convex/_ai/config";

const SONNET = CHAT_MODELS["claude-sonnet-5-5"];

type SubscriptionPlan = "free" | "pro";
type SubscriptionStatus = "active" | "canceled" | "expired";

interface Subscription {
  id: string;
  userId: string;
  plan: SubscriptionPlan;
  status: SubscriptionStatus;
  includedTokens: number;
  purchasedTokens: number;
  serviceFeeRate: number;
  periodStart: number;
  periodEnd: number;
  createdAt: number;
}

// In-memory database
class MockDatabase {
  private subscriptions: Map<string, Subscription> = new Map();
  private nextId = 1;

  reset() {
    this.subscriptions.clear();
    this.nextId = 1;
  }

  generateId() {
    return `id_${this.nextId++}`;
  }

  insertSubscription(
    sub: Omit<Subscription, "id" | "createdAt">,
  ): Subscription {
    const id = this.generateId();
    const newSub: Subscription = { ...sub, id, createdAt: Date.now() };
    this.subscriptions.set(id, newSub);
    return newSub;
  }
}

let db: MockDatabase;

beforeEach(() => {
  db = new MockDatabase();
});

describe("Subscription Creation", () => {
  it("should create free tier subscription with correct limits", () => {
    // When: Create free tier subscription
    const sub = db.insertSubscription({
      userId: "user_1",
      plan: "free",
      status: "active",
      includedTokens: LEGACY_FREE_MONTHLY_TOKENS,
      purchasedTokens: 0,
      serviceFeeRate: PRICING.PLATFORM_FEE_FREE,
      periodStart: Date.now(),
      periodEnd: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });

    // Then: Should have correct settings
    expect(sub.plan).toBe("free");
    expect(sub.includedTokens).toBe(100_000);
    expect(sub.serviceFeeRate).toBe(0.25); // 25% platform fee for free tier
  });

  it("should create pro tier subscription with correct limits", () => {
    // When: Create pro tier subscription
    const sub = db.insertSubscription({
      userId: "user_1",
      plan: "pro",
      status: "active",
      includedTokens: PRICING.PRO_INCLUDED_TOKENS,
      purchasedTokens: 0,
      serviceFeeRate: PRICING.PLATFORM_FEE_PRO,
      periodStart: Date.now(),
      periodEnd: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });

    // Then: Should have correct settings
    expect(sub.plan).toBe("pro");
    expect(sub.includedTokens).toBe(2_400_000);
    expect(sub.serviceFeeRate).toBe(0.18); // 18% platform fee for pro tier
  });

  it("should handle token pack purchases", () => {
    // Token packs: small = $9.99 (2.2M, 25% margin), large = $29.99 (7.5M, 20% margin)
    const tokenPackSmallSize = PRICING.TOKEN_PACK_SMALL_SIZE;
    const tokenPackLargeSize = PRICING.TOKEN_PACK_LARGE_SIZE;

    expect(tokenPackSmallSize).toBe(2_200_000);
    expect(tokenPackLargeSize).toBe(7_500_000);
    expect(PRICING.PLATFORM_FEE_TOKEN_PACK_SMALL).toBe(0.25); // 25% margin for small pack
    expect(PRICING.PLATFORM_FEE_TOKEN_PACK_LARGE).toBe(0.2); // 20% margin for large pack
  });
});

describe("Cost Calculation", () => {
  it("should calculate internal provider cost for free usage", () => {
    // This documents provider-cost accounting, not a customer charge.
    const inputTokens = 10_000;
    const outputTokens = 2_000;
    const totalCost =
      (inputTokens / 1_000_000) * SONNET.inputPer1M +
      (outputTokens / 1_000_000) * SONNET.outputPer1M;
    const platformFee = totalCost * PRICING.PLATFORM_FEE_FREE;
    const totalWithFee = totalCost + platformFee;

    expect(totalCost).toBeCloseTo(0.04, 4);
    expect(platformFee).toBeCloseTo(0.01, 4);
    expect(totalWithFee).toBeCloseTo(0.05, 4);
  });

  it("should calculate internal provider cost for Pro prepaid usage", () => {
    const inputTokens = 80_000;
    const outputTokens = 20_000;
    const totalCost =
      (inputTokens / 1_000_000) * SONNET.inputPer1M +
      (outputTokens / 1_000_000) * SONNET.outputPer1M;
    const platformFee = totalCost * PRICING.PLATFORM_FEE_PRO;
    const totalWithFee = totalCost + platformFee;

    expect(totalCost).toBeCloseTo(0.36, 4);
    expect(platformFee).toBeCloseTo(0.0648, 5);
    expect(totalWithFee).toBeCloseTo(0.4248, 5);
  });

  it("should calculate cost correctly for small token pack fee (25%)", () => {
    // Given: User with a small token pack purchase using 1M tokens.
    const inputTokens = 800_000;
    const outputTokens = 200_000;
    const totalCost =
      (inputTokens / 1_000_000) * SONNET.inputPer1M +
      (outputTokens / 1_000_000) * SONNET.outputPer1M;
    const platformFee = totalCost * PRICING.PLATFORM_FEE_TOKEN_PACK_SMALL;
    const totalWithFee = totalCost + platformFee;

    expect(totalCost).toBeCloseTo(3.6, 3);
    expect(platformFee).toBeCloseTo(0.9, 4);
    expect(totalWithFee).toBeCloseTo(4.5, 4);
  });
});
