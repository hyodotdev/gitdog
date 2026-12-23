import { internalQuery, type QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { v } from "convex/values";
import { isDevelopmentSiteUrl } from "../_utils/environment";
import {
  getSafeQuotaTokenLimit,
  hasValidPurchasedTokenDebitCoverage,
  readHeldReservationTokens,
  readQuotaTokenUsage,
} from "../tokenUsage/quota";
import {
  getSubscriptionForEntitlement,
  hasTrustedProEntitlement,
} from "./entitlement";
import { getUserWalletRows } from "./wallet";
import { readEffectiveSubscriptionQuota } from "./quotaEntitlement";

/**
 * Internal query to check if a user can perform an AI action
 * Used by internal actions that don't have auth context
 *
 * NOTE: In dev environment, token limits are bypassed for testing
 */
export const canPerformActionInternal = internalQuery({
  args: {
    userId: v.id("users"),
  },
  handler: (ctx, args) => checkAccountTokenAllowance(ctx, args.userId),
});

// Shared with mutations that must check and reserve quota in one transaction.
export async function checkAccountTokenAllowance(
  ctx: QueryCtx,
  userId: Id<"users">,
) {
  // In dev environment, always allow (bypass token limits for testing)
  if (isDevelopmentSiteUrl()) {
    console.log(
      "[canPerformActionInternal] Dev environment - bypassing token limit check",
    );
    return { allowed: true as const, isDev: true };
  }

  // Get subscription
  const now = Date.now();
  const subscription = await getSubscriptionForEntitlement(ctx, userId, now);

  const quota = await readEffectiveSubscriptionQuota(ctx, subscription, now);
  if (!quota.verified) {
    return {
      allowed: false as const,
      reason: quota.reason,
      message:
        quota.reason === "usage_history_too_large"
          ? "Usage history is too large to verify the account limit safely. Please contact support."
          : "The subscription balance cannot be verified safely. Please contact support.",
    };
  }
  const entitlement = quota.entitlement;
  const { plan, includedTokens, purchasedTokens, periodStart, periodEnd } =
    entitlement;

  if (
    !Number.isSafeInteger(includedTokens) ||
    includedTokens < 0 ||
    !Number.isSafeInteger(purchasedTokens) ||
    purchasedTokens < 0
  ) {
    return {
      allowed: false as const,
      reason: "invalid_subscription_balance" as const,
      message:
        "The subscription balance cannot be verified safely. Please contact support.",
    };
  }

  // Get token usage within the current billing period
  // Embedding usage is stored in stable cost-reference quota tokens, so it
  // can be summed with the rest of the account quota without a second
  // provider-specific conversion here.
  const usage = await readQuotaTokenUsage(ctx, {
    userId: userId,
    periodStart,
    periodEndExclusive: periodEnd,
    proSubscriptionId: plan === "pro" ? subscription?._id : undefined,
  });
  if (!usage.verified) {
    return {
      allowed: false as const,
      reason: "usage_history_too_large" as const,
      message:
        "Usage history is too large to verify the account limit safely. Please contact support.",
    };
  }

  const tokensUsed = usage.tokensUsed;
  if (
    plan === "free" &&
    !hasValidPurchasedTokenDebitCoverage(
      tokensUsed,
      includedTokens,
      usage.purchasedTokensDebited,
    )
  ) {
    return {
      allowed: false as const,
      reason: "invalid_subscription_balance" as const,
      message:
        "The subscription balance cannot be verified safely. Please contact support.",
    };
  }
  const totalTokenLimit = getSafeQuotaTokenLimit(
    includedTokens,
    purchasedTokens,
    usage.purchasedTokensDebited,
  );
  if (totalTokenLimit === null) {
    return {
      allowed: false as const,
      reason: "invalid_subscription_balance" as const,
      message:
        "The subscription balance cannot be verified safely. Please contact support.",
    };
  }

  // Tokens held by unfinished requests count as used, as they do when the
  // next request reserves its tokens.
  const held = await readHeldReservationTokens(ctx, userId);
  if (!held.verified) {
    return {
      allowed: false as const,
      reason: held.reason,
      message:
        "The subscription balance cannot be verified safely. Please contact support.",
    };
  }
  const heldTokens = held.heldTokens;

  // Both plans stop at their included allowance plus prepaid token packs.
  if (tokensUsed + heldTokens >= totalTokenLimit) {
    const used = tokensUsed.toLocaleString();
    const limit = totalTokenLimit.toLocaleString();
    let usageLine: string;
    switch (true) {
      case includedTokens > 0:
        usageLine = `You've used ${used} of ${limit} tokens (${includedTokens.toLocaleString()} included + ${(purchasedTokens + usage.purchasedTokensDebited).toLocaleString()} purchased).`;
        break;
      // Free periods after the monthly allowance include no tokens, so the
      // trial and prepaid packs are all there is.
      case totalTokenLimit === 0:
        usageLine = "This account has no trial or prepaid tokens left.";
        break;
      default:
        usageLine = `You've used ${used} of ${limit} trial and prepaid tokens.`;
    }
    if (heldTokens > 0) {
      usageLine += ` ${heldTokens.toLocaleString()} more are held by requests that have not settled yet.`;
    }
    const nextStep =
      plan === "pro"
        ? "Purchase a non-expiring token pack to continue."
        : "Purchase a non-expiring token pack, or upgrade to Pro for 2.4M included tokens each month. The account owner can also add their own provider API key in their profile, which does not use Gitdog tokens.";

    return {
      allowed: false,
      reason: "limit_reached" as const,
      message: `🚫 Token limit reached!\n\n${usageLine}\n\n👉 ${nextStep}\n\nVisit gitdog.dev/pricing`,
      tokensUsed,
      heldTokens,
      tokenLimit: totalTokenLimit,
    };
  }

  return {
    allowed: true as const,
    tokensUsed,
    heldTokens,
    tokenLimit: totalTokenLimit,
  };
}

/** Why the caller must not start another Pro checkout, if they must not. */
export const getProCheckoutRefusal = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const now = Date.now();
    const rows = await getUserWalletRows(ctx, args.userId);
    if (rows.some((row) => hasTrustedProEntitlement(row, now))) {
      return {
        reason: "already_pro" as const,
        message:
          "You already have an active Pro subscription. A cancelled subscription stays active until its period ends.",
      };
    }
    if (rows.some((row) => row.plan === "pro" && row.providerPastDue)) {
      return {
        reason: "past_due" as const,
        message:
          "Your Pro subscription has a failed payment. Update your payment method in Lemon Squeezy instead of subscribing again.",
      };
    }
    if (await hasOpenEndedProUsage(ctx, rows, now)) {
      return {
        reason: "settlement_pending" as const,
        message:
          "Usage from your ended Pro subscription is still being settled. Try subscribing again later.",
      };
    }
    return null;
  },
});

/**
 * Whether usage from an ended Pro period is still in flight. A new
 * subscription cannot be applied until that period settles.
 */
async function hasOpenEndedProUsage(
  ctx: QueryCtx,
  rows: Doc<"subscriptions">[],
  now: number,
): Promise<boolean> {
  for (const row of rows) {
    if (
      row.plan !== "pro" ||
      row.proEntitlementProvenance === undefined ||
      row.periodEnd > now
    )
      continue;
    for (const status of ["pending", "ambiguous"] as const) {
      const open = await ctx.db
        .query("chatUsageReservations")
        .withIndex("by_subscription_status_and_period_start", (q) =>
          q.eq("subscriptionId", row._id).eq("status", status),
        )
        .first();
      if (open) return true;
    }
  }
  return false;
}

/** Whether a webhook's bound user id names an existing account. */
export const paymentUserExists = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const userId = ctx.db.normalizeId("users", args.userId);
    return Boolean(userId && (await ctx.db.get(userId)));
  },
});
