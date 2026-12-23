import { describe, expect, it } from "vitest";

import en from "../../src/i18n/locales/en.json";
import ja from "../../src/i18n/locales/ja.json";
import ko from "../../src/i18n/locales/ko.json";
import {
  calculateEstimatedAdditionalUsageCharge,
  calculateTokenAvailability,
  getUtcMonthlyPeriod,
} from "../../src/utils/pricingConfig";

describe("usage token availability", () => {
  it("treats purchasedTokens as the durable remaining wallet", () => {
    expect(
      calculateTokenAvailability({
        includedTokens: 100_000,
        purchasedTokens: 40,
        purchasedTokensDebited: 60,
        pendingPurchasedTokens: 0,
      }),
    ).toEqual({
      remainingPurchasedTokens: 40,
      totalAvailableTokens: 100_100,
    });
  });

  it("counts Pro tokens debited before a recovered payment in the limit", () => {
    // 1M used as Free during the payment gap, then 0.1M beyond the allowance.
    expect(
      calculateTokenAvailability({
        includedTokens: 2_400_000,
        purchasedTokens: 4_000_000,
        purchasedTokensDebited: 1_000_000,
        pendingPurchasedTokens: 100_000,
      }),
    ).toEqual({
      remainingPurchasedTokens: 3_900_000,
      totalAvailableTokens: 7_400_000,
    });
  });

  it("does not estimate postpaid usage charges for either prepaid plan", () => {
    expect(calculateEstimatedAdditionalUsageCharge()).toBe(0);
  });

  it("uses exact UTC calendar-month bounds as the defensive UI fallback", () => {
    expect(getUtcMonthlyPeriod(Date.UTC(2026, 11, 31, 23, 59))).toEqual({
      periodStart: Date.UTC(2026, 11, 1),
      periodEnd: Date.UTC(2027, 0, 1),
    });
  });

  it.each([
    ["English", en, /billed|beyond the free tier|10 actions/i],
    ["Korean", ko, /과금|무료 티어 이후|10개 액션/],
    ["Japanese", ja, /課金|無料枠を超え|10アクション/],
  ])(
    "describes the free-plan hard limit consistently in %s",
    (_name, locale, forbiddenPattern) => {
      const copy = [
        locale.home.landing.ctaBottomSubtitle,
        locale.usage.approachingFreeLimit,
        locale.usage.freeLimitReached,
      ].join(" ");

      expect(locale.usage.approachingFreeLimit).toContain("{{limit}}");
      expect(locale.usage.freeLimitReached).not.toContain("{{cost}}");
      expect(copy).toContain("100k");
      expect(copy).not.toMatch(forbiddenPattern);
    },
  );

  it.each([
    ["English", en, /token pack/],
    ["Korean", ko, /토큰 팩/],
    ["Japanese", ja, /トークンパック/],
  ])(
    "points a Pro owner at the limit to token packs, not Pro, in %s",
    (_name, locale, tokenPack) => {
      for (const copy of [
        locale.usage.approachingProLimit,
        locale.usage.proLimitReached,
      ]) {
        expect(copy).toMatch(tokenPack);
        expect(copy).not.toMatch(/Pro/);
      }
      expect(locale.usage.approachingProLimit).toContain("{{limit}}");
      expect(locale.usage.buyTokenPack).toMatch(tokenPack);
    },
  );
});
