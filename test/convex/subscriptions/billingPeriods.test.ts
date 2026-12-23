import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PRICING } from "../../../convex/_ai/config";
import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { readCurrentTrustedProPurchasedTokenLiability } from "../../../convex/subscriptions/billingBoundaries";
import { reconcileChatUsageInTransaction } from "../../../convex/tokenUsage/internalMutation";
import { asUser } from "../../helpers/auth";
import {
  DAY_MS,
  insertAdmin,
  insertChatReservation,
  insertTicketScope,
  PRO_VARIANT_ID,
  renewalInvoiceArgs,
  reservationArgs,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");
const MINUTE_MS = 60_000;
const SUBSCRIPTION_ID = "6101";
const START = Date.parse("2100-01-05T00:00:00Z");
const RENEWAL = Date.parse("2100-02-05T00:00:00Z");
const NEXT_RENEWAL = Date.parse("2100-03-05T00:00:00Z");

type TestBackend = ReturnType<typeof convexTest>;

beforeEach(() => {
  stubBillingEnvironment();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Deliver a subscription state whose provider timestamp is the current time. */
async function syncNow(
  t: TestBackend,
  state: {
    eventName?:
      | "subscription_created"
      | "subscription_updated"
      | "subscription_cancelled"
      | "subscription_expired";
    userId?: Id<"users">;
    status?: "active" | "canceled" | "expired";
    providerPastDue?: boolean;
    providerUpdatedAt?: number;
    periodEnd: number;
  },
) {
  return await t.mutation(
    internal.subscriptions.internalMutation.syncLemonSqueezySubscription,
    {
      eventName: "subscription_updated",
      lemonSqueezySubscriptionId: SUBSCRIPTION_ID,
      lemonSqueezyCustomerId: "2201",
      lemonSqueezyVariantId: PRO_VARIANT_ID,
      status: "active",
      providerCreatedAt: START,
      providerUpdatedAt: Date.now(),
      ...state,
    },
  );
}

async function startPro(t: TestBackend, purchasedTokens = 0) {
  vi.setSystemTime(START);
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  const { subscriptionId } = await syncNow(t, {
    eventName: "subscription_created",
    userId,
    periodEnd: RENEWAL,
  });
  if (!subscriptionId) throw new Error("subscription missing");
  await t.run(async (ctx) => ctx.db.patch(subscriptionId, { purchasedTokens }));
  return { userId, subscriptionId };
}

async function useTokens(t: TestBackend, userId: Id<"users">, tokens: number) {
  await t.mutation(internal.tokenUsage.internalMutation.recordUsage, {
    userId,
    inputTokens: tokens,
    outputTokens: 0,
    model: "claude-sonnet-5-5",
    provider: "anthropic",
  });
}

async function settleEnded(
  t: TestBackend,
  subscriptionId: Id<"subscriptions">,
) {
  return await t.mutation(
    internal.subscriptions.internalMutation.settleEndedProSubscription,
    { subscriptionId },
  );
}

/** Minutes until the retry that the latest settlement attempt scheduled. */
async function minutesToNextSettlement(t: TestBackend) {
  const latest = await t.run(async (ctx) =>
    ctx.db.system.query("_scheduled_functions").order("desc").first(),
  );
  if (!latest) throw new Error("settlement retry missing");
  return Math.round((latest.scheduledTime - Date.now()) / MINUTE_MS);
}

async function runDueJobs(t: TestBackend) {
  vi.advanceTimersByTime(1);
  await t.finishInProgressScheduledFunctions();
}

async function payRenewal(t: TestBackend, invoiceId: string, at: number) {
  return await t.mutation(
    internal.subscriptions.internalMutation.settleSubscriptionInvoice,
    await renewalInvoiceArgs(SUBSCRIPTION_ID, invoiceId, at),
  );
}

/** Deliver an invoice whose old period the wallet cannot cover. */
async function sendUnderfundedInvoice(
  t: TestBackend,
  invoiceId: string,
  at: number,
) {
  const { invoiceStatus: _invoiceStatus, ...invoice } =
    await renewalInvoiceArgs(SUBSCRIPTION_ID, invoiceId, at);
  void _invoiceStatus;
  await t.mutation(
    internal.subscriptions.internalMutation.enqueueSubscriptionInvoice,
    invoice,
  );
  const inbox = await t.run(async (ctx) =>
    ctx.db.query("lemonSqueezyInvoiceInbox").unique(),
  );
  if (!inbox) throw new Error("invoice inbox missing");
  const processInvoice = async () =>
    await t.action(
      internal.lemonSqueezy.webhook.processSubscriptionInvoiceInbox,
      { inboxId: inbox._id },
    );
  await expect(processInvoice()).resolves.toEqual({ outcome: "manual_review" });
  const review = await t.run(async (ctx) =>
    ctx.db.query("paymentSettlementManualReviews").unique(),
  );
  if (!review) throw new Error("invoice review missing");

  const requeue = async (subscriptionId: Id<"subscriptions">) => {
    const admin = await asUser(t, await insertAdmin(t));
    await admin.mutation(api.admin.paymentMutation.addTokens, {
      subscriptionId,
      tokensToAdd: 2_000_000,
      operationId: "00000000-0000-4000-8000-000000000007",
      adminNote: "Fund the renewal",
    });
    await admin.mutation(
      api.admin.paymentMutation.requeueSubscriptionInvoiceReview,
      {
        manualReviewId: review._id,
        evidenceReference: `support-case-${invoiceId}`,
        confirmRetry: true,
      },
    );
  };
  return { processInvoice, requeue };
}

async function allowance(t: TestBackend, userId: Id<"users">) {
  return await t.query(
    internal.subscriptions.internalQuery.canPerformActionInternal,
    { userId },
  );
}

async function readSubscription(
  t: TestBackend,
  subscriptionId: Id<"subscriptions">,
) {
  const subscription = await t.run(async (ctx) => ctx.db.get(subscriptionId));
  if (!subscription) throw new Error("subscription missing");
  return subscription;
}

describe("a paid renewal whose old period was already settled", () => {
  it("starts the new period when the account was used before the webhook", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS);

    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await t.mutation(internal.subscriptions.internalMutation.grantTrialCredit, {
      userId,
    });
    vi.setSystemTime(RENEWAL + 2 * MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    await expect(
      payRenewal(t, "7101", RENEWAL + MINUTE_MS),
    ).resolves.toMatchObject({ outcome: "applied" });

    expect(await readSubscription(t, subscriptionId)).toMatchObject({
      periodStart: RENEWAL,
      periodEnd: NEXT_RENEWAL,
    });
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 0,
    });
  });

  it("stays settled when the invoice arrives before the new period end", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t);
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await payRenewal(t, "7106", RENEWAL);
    await expect(settleEnded(t, subscriptionId)).resolves.toMatchObject({
      status: "settled",
    });

    vi.setSystemTime(RENEWAL + 2 * MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    const renewed = await readSubscription(t, subscriptionId);
    expect(renewed.periodStart).toBe(RENEWAL);
    expect(renewed.billingBoundaryManualReviewReason).toBeUndefined();
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
    });
  });

  it("starts the new period when a past-due payment recovers", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS);

    // Lemon Squeezy repeats the past-due update on every failed retry.
    for (const failedAt of [RENEWAL + 2 * MINUTE_MS, RENEWAL + 3 * DAY_MS]) {
      vi.setSystemTime(failedAt);
      await syncNow(t, {
        status: "canceled",
        providerPastDue: true,
        periodEnd: failedAt,
      });
      await expect(settleEnded(t, subscriptionId)).resolves.toMatchObject({
        status: "settled",
      });
    }
    vi.setSystemTime(RENEWAL + 5 * DAY_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    await expect(
      payRenewal(t, "7102", RENEWAL + MINUTE_MS),
    ).resolves.toMatchObject({ outcome: "applied" });
    expect((await readSubscription(t, subscriptionId)).periodStart).toBe(
      RENEWAL,
    );
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 0,
    });

    // The next renewal still finds one boundary for the whole paid month.
    await useTokens(t, userId, 1_000);
    vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL + 31 * DAY_MS });
    await expect(payRenewal(t, "7103", NEXT_RENEWAL)).resolves.toMatchObject({
      outcome: "applied",
      tokensUsed: 1_000,
    });
  });

  it("starts the new period at the renewal when its payment fails hours later", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t);
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await settleEnded(t, subscriptionId);
    vi.setSystemTime(RENEWAL + 2 * MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS);

    const failedAt = RENEWAL + 5 * 60 * MINUTE_MS;
    vi.setSystemTime(failedAt);
    await syncNow(t, {
      status: "canceled",
      providerPastDue: true,
      periodEnd: failedAt,
    });
    // The recovered invoice is processed before the failed span is settled.
    await payRenewal(t, "7107", RENEWAL);
    await expect(settleEnded(t, subscriptionId)).resolves.toMatchObject({
      status: "settled",
    });
    vi.setSystemTime(failedAt + MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });

    expect((await readSubscription(t, subscriptionId)).periodStart).toBe(
      RENEWAL,
    );
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: false,
      reason: "limit_reached",
      tokensUsed: PRICING.PRO_INCLUDED_TOKENS,
    });
  });

  it.each(["before", "after"] as const)(
    "charges overage once when the payment recovers %s its span is settled",
    async (recovery) => {
      const t = convexTest(schema, modules);
      const { userId, subscriptionId } = await startPro(t, 1_000_000);
      vi.setSystemTime(RENEWAL + MINUTE_MS);
      await settleEnded(t, subscriptionId);
      vi.setSystemTime(RENEWAL + 2 * MINUTE_MS);
      await syncNow(t, { periodEnd: NEXT_RENEWAL });
      const tokensUsed = PRICING.PRO_INCLUDED_TOKENS + 600_000;
      await useTokens(t, userId, tokensUsed);

      const failedAt = RENEWAL + 60 * MINUTE_MS;
      vi.setSystemTime(failedAt);
      await syncNow(t, {
        status: "canceled",
        providerPastDue: true,
        periodEnd: failedAt,
      });
      if (recovery === "before") await payRenewal(t, "7131", RENEWAL);
      await settleEnded(t, subscriptionId);
      if (recovery === "after") await payRenewal(t, "7131", RENEWAL);
      vi.setSystemTime(failedAt + MINUTE_MS);
      await syncNow(t, { periodEnd: NEXT_RENEWAL });

      expect(await readSubscription(t, subscriptionId)).toMatchObject({
        periodStart: RENEWAL,
        purchasedTokens: 400_000,
      });
      const covered = { allowed: true, tokensUsed };
      await expect(allowance(t, userId)).resolves.toMatchObject(covered);
      const owner = await asUser(t, userId);
      await expect(
        owner.query(api.subscriptions.query.canPerformAction, {}),
      ).resolves.toMatchObject({
        ...covered,
        tokenLimit: tokensUsed + 400_000,
      });
      await expect(
        owner.query(api.subscriptions.query.calculateOverage, {}),
      ).resolves.toMatchObject({
        purchasedTokensDebited: 600_000,
        usedFromPurchased: 0,
        overageTokens: 0,
      });
      await expect(
        t.run(async (ctx) =>
          readCurrentTrustedProPurchasedTokenLiability(
            ctx,
            (await ctx.db.get(subscriptionId))!,
            Date.now(),
          ),
        ),
      ).resolves.toEqual({ verified: true, outstandingTokens: 0 });

      // The next renewal does not charge it again either.
      vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
      await syncNow(t, { periodEnd: NEXT_RENEWAL + 31 * DAY_MS });
      await payRenewal(t, "7132", NEXT_RENEWAL);
      expect(await readSubscription(t, subscriptionId)).toMatchObject({
        periodStart: NEXT_RENEWAL,
        purchasedTokens: 400_000,
      });
      await expect(allowance(t, userId)).resolves.toMatchObject({
        allowed: true,
        tokensUsed: 0,
      });
    },
  );

  it.each([
    { nextEndQueuedBeforeFailure: true, updateBeforeNextRenewal: true },
    { nextEndQueuedBeforeFailure: true, updateBeforeNextRenewal: false },
    { nextEndQueuedBeforeFailure: false, updateBeforeNextRenewal: true },
    { nextEndQueuedBeforeFailure: false, updateBeforeNextRenewal: false },
  ])(
    "renews again when a call outlived the failed payment: %o",
    async ({ nextEndQueuedBeforeFailure, updateBeforeNextRenewal }) => {
      const t = convexTest(schema, modules);
      const { userId, subscriptionId } = await startPro(t);
      const callStartedAt = RENEWAL - MINUTE_MS;
      vi.setSystemTime(callStartedAt);
      const callId = await insertChatReservation(
        t,
        await insertTicketScope(t, userId),
        "unresolved-call",
        {
          status: "ambiguous",
          createdAt: callStartedAt,
          subscriptionId,
          entitlementPlan: "pro",
          includedTokens: PRICING.PRO_INCLUDED_TOKENS,
          quotaPeriodStart: START,
          quotaPeriodEnd: RENEWAL,
        },
      );
      if (nextEndQueuedBeforeFailure) {
        vi.setSystemTime(RENEWAL + MINUTE_MS);
        await syncNow(t, { periodEnd: NEXT_RENEWAL });
      }
      const failedAt = RENEWAL + 30 * MINUTE_MS;
      vi.setSystemTime(failedAt);
      await syncNow(t, {
        status: "canceled",
        providerPastDue: true,
        periodEnd: failedAt,
      });
      vi.setSystemTime(failedAt + 5 * MINUTE_MS);
      await syncNow(t, { periodEnd: NEXT_RENEWAL });
      await expect(payRenewal(t, "7108", RENEWAL)).resolves.toMatchObject({
        outcome: "deferred",
      });
      // The settlement job keeps retrying although the subscription is active.
      await expect(settleEnded(t, subscriptionId)).resolves.toEqual({
        status: "in_progress",
      });
      expect(await minutesToNextSettlement(t)).toBe(60);

      vi.setSystemTime(RENEWAL + DAY_MS);
      await t.run(async (ctx) => ctx.db.patch(callId, { status: "released" }));
      await expect(settleEnded(t, subscriptionId)).resolves.toMatchObject({
        status: "not_due",
      });
      await expect(payRenewal(t, "7108", RENEWAL)).resolves.toMatchObject({
        outcome: "applied",
      });
      await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS);

      if (updateBeforeNextRenewal) {
        vi.setSystemTime(NEXT_RENEWAL - MINUTE_MS);
        await syncNow(t, { periodEnd: NEXT_RENEWAL + 31 * DAY_MS });
        await expect(
          payRenewal(t, "7109", NEXT_RENEWAL - MINUTE_MS),
        ).resolves.toMatchObject({ outcome: "deferred" });
        vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
      } else {
        vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
        await syncNow(t, { periodEnd: NEXT_RENEWAL + 31 * DAY_MS });
      }
      await expect(
        payRenewal(t, "7109", NEXT_RENEWAL - MINUTE_MS),
      ).resolves.toMatchObject({ outcome: "applied" });
      expect((await readSubscription(t, subscriptionId)).periodStart).toBe(
        NEXT_RENEWAL,
      );
      await expect(allowance(t, userId)).resolves.toMatchObject({
        allowed: true,
        tokensUsed: 0,
      });
    },
  );

  it("lets an admin requeue a recovered invoice the wallet could not cover", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t, 100_000);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS + 200_000);
    const callStartedAt = RENEWAL - MINUTE_MS;
    vi.setSystemTime(callStartedAt);
    const callId = await insertChatReservation(
      t,
      await insertTicketScope(t, userId),
      "open-call",
      {
        status: "pending",
        createdAt: callStartedAt,
        subscriptionId,
        entitlementPlan: "pro",
        includedTokens: PRICING.PRO_INCLUDED_TOKENS,
        quotaPeriodStart: START,
        quotaPeriodEnd: RENEWAL,
        expiresAt: RENEWAL + 60 * MINUTE_MS,
      },
    );
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    const failedAt = RENEWAL + 30 * MINUTE_MS;
    vi.setSystemTime(failedAt);
    await syncNow(t, {
      status: "canceled",
      providerPastDue: true,
      periodEnd: failedAt,
    });
    vi.setSystemTime(failedAt + 5 * MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    await t.run(async (ctx) => ctx.db.patch(callId, { status: "released" }));
    await expect(settleEnded(t, subscriptionId)).resolves.toMatchObject({
      status: "not_due",
    });

    const { processInvoice, requeue } = await sendUnderfundedInvoice(
      t,
      "7111",
      RENEWAL,
    );
    await requeue(subscriptionId);
    await expect(processInvoice()).resolves.toEqual({ outcome: "applied" });
    expect(await readSubscription(t, subscriptionId)).toMatchObject({
      periodStart: RENEWAL,
      periodEnd: NEXT_RENEWAL,
      purchasedTokens: 1_900_000,
    });

    const followingRenewal = NEXT_RENEWAL + 31 * DAY_MS;
    vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: followingRenewal });
    await settleEnded(t, subscriptionId);
    await expect(payRenewal(t, "7112", NEXT_RENEWAL)).resolves.toMatchObject({
      outcome: "applied",
    });
    expect(await readSubscription(t, subscriptionId)).toMatchObject({
      periodStart: NEXT_RENEWAL,
      periodEnd: followingRenewal,
      purchasedTokens: 1_900_000,
    });
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 0,
    });
  });

  it("still lets an admin requeue an invoice after the next period was announced", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t, 100_000);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS + 200_000);
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    const { processInvoice, requeue } = await sendUnderfundedInvoice(
      t,
      "7121",
      RENEWAL,
    );

    vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL + 31 * DAY_MS });
    await requeue(subscriptionId);
    await expect(processInvoice()).resolves.toEqual({ outcome: "applied" });
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 0,
    });
  });

  it("renews after a requeue although the next payment had failed meanwhile", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t, 100_000);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS + 200_000);
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    const { processInvoice, requeue } = await sendUnderfundedInvoice(
      t,
      "7141",
      RENEWAL,
    );

    const thirdRenewal = NEXT_RENEWAL + 31 * DAY_MS;
    vi.setSystemTime(NEXT_RENEWAL + MINUTE_MS);
    await syncNow(t, { periodEnd: thirdRenewal });
    const failedAt = NEXT_RENEWAL + 60 * MINUTE_MS;
    vi.setSystemTime(failedAt);
    await syncNow(t, {
      status: "canceled",
      providerPastDue: true,
      periodEnd: failedAt,
    });
    // The settlement job meets the open review and stops.
    await runDueJobs(t);
    vi.setSystemTime(failedAt + 60 * MINUTE_MS);
    await syncNow(t, { periodEnd: thirdRenewal });

    await requeue(subscriptionId);
    await runDueJobs(t);
    await processInvoice();
    await useTokens(t, userId, 1_000_000);

    vi.setSystemTime(thirdRenewal + MINUTE_MS);
    await syncNow(t, { periodEnd: thirdRenewal + 30 * DAY_MS });
    await expect(payRenewal(t, "7143", thirdRenewal)).resolves.toMatchObject({
      outcome: "applied",
    });
    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 0,
    });
  });

  it("does not count Free usage from the payment gap as Pro overage", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t, 3_000_000);
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await syncNow(t, {
      status: "canceled",
      providerPastDue: true,
      periodEnd: RENEWAL + MINUTE_MS,
    });
    await settleEnded(t, subscriptionId);
    await useTokens(t, userId, 1_000_000);
    vi.setSystemTime(RENEWAL + DAY_MS);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    await payRenewal(t, "7110", RENEWAL);
    await useTokens(t, userId, 2_500_000);

    const as = await asUser(t, userId);
    await expect(
      as.query(api.subscriptions.query.calculateOverage, {}),
    ).resolves.toMatchObject({
      tokensUsed: 3_500_000,
      purchasedTokens: 2_000_000,
      purchasedTokensDebited: 1_000_000,
      usedFromPurchased: 100_000,
      overageTokens: 0,
    });
  });

  it("moves the period once, whatever is replayed or arrives late", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS);
    vi.setSystemTime(RENEWAL + MINUTE_MS);
    await settleEnded(t, subscriptionId);
    const updatedAt = RENEWAL + 2 * MINUTE_MS;
    vi.setSystemTime(updatedAt);
    await syncNow(t, { periodEnd: NEXT_RENEWAL });
    expect((await readSubscription(t, subscriptionId)).periodStart).toBe(START);
    await payRenewal(t, "7104", RENEWAL);
    await useTokens(t, userId, 5_000);

    await expect(payRenewal(t, "7104", RENEWAL)).resolves.toMatchObject({
      outcome: "duplicate",
    });
    await expect(
      syncNow(t, { providerUpdatedAt: updatedAt, periodEnd: NEXT_RENEWAL }),
    ).resolves.toMatchObject({ outcome: "duplicate" });
    await expect(
      syncNow(t, { providerUpdatedAt: RENEWAL - 1, periodEnd: RENEWAL }),
    ).resolves.toMatchObject({ outcome: "stale" });
    // Another paid invoice for the same renewal has no period left to start.
    await expect(payRenewal(t, "7105", RENEWAL)).resolves.toMatchObject({
      outcome: "stale",
    });

    expect((await readSubscription(t, subscriptionId)).periodStart).toBe(
      RENEWAL,
    );
    await expect(allowance(t, userId)).resolves.toMatchObject({
      tokensUsed: 5_000,
    });
  });
});

describe("Free usage debited just after the Pro period began", () => {
  it("does not block the paid period", async () => {
    const t = convexTest(schema, modules);
    vi.setSystemTime(START - MINUTE_MS);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    await t.mutation(internal.subscriptions.internalMutation.grantTrialCredit, {
      userId,
    });
    vi.setSystemTime(START + 5_000);
    await useTokens(t, userId, 1_000);
    // The provider created the subscription at START; its webhook lands later.
    vi.setSystemTime(START + 10_000);
    await syncNow(t, {
      eventName: "subscription_created",
      userId,
      periodEnd: RENEWAL,
    });

    await expect(allowance(t, userId)).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 1_000,
    });
    const as = await asUser(t, userId);
    await expect(
      as.query(api.subscriptions.query.canPerformAction, {}),
    ).resolves.toMatchObject({ allowed: true, tokensUsed: 1_000 });
    await expect(
      t.mutation(
        internal._ai.chatBilling.reserveChatUsage,
        reservationArgs(await insertTicketScope(t, userId), "first-pro-call"),
      ),
    ).resolves.toMatchObject({ allowed: true });
  });
});

describe("a Free call finalized after its owner upgraded", () => {
  it("debits only its own tokens, not the Pro usage recorded since", async () => {
    const t = convexTest(schema, modules);
    const startedAt = START - 60 * MINUTE_MS;
    vi.setSystemTime(startedAt);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    await t.mutation(internal.subscriptions.internalMutation.grantTrialCredit, {
      userId,
    });
    const wallet = await t.run(async (ctx) =>
      ctx.db
        .query("subscriptions")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .unique(),
    );
    if (!wallet) throw new Error("wallet missing");
    await insertChatReservation(
      t,
      await insertTicketScope(t, userId),
      "free-call",
      {
        status: "ambiguous",
        createdAt: startedAt,
        subscriptionId: wallet._id,
        quotaPeriodStart: wallet.periodStart,
        quotaPeriodEnd: wallet.periodEnd,
      },
    );
    vi.setSystemTime(START);
    await syncNow(t, {
      eventName: "subscription_created",
      userId,
      periodEnd: RENEWAL,
    });
    await useTokens(t, userId, 500_000);

    await t.run(async (ctx) =>
      reconcileChatUsageInTransaction(ctx, {
        reservationKey: "free-call",
        evidenceSource: "anthropic_usage_report",
        evidenceReference: "usage-row",
        reconciledBy: userId,
        outcome: {
          kind: "known_billed",
          actualInputTokens: 10,
          actualOutputTokens: 1,
        },
      }),
    );

    // 11 tokens at the reservation's quota weight of 2.
    await expect(
      t.run(async (ctx) =>
        ctx.db
          .query("tokenUsage")
          .withIndex("by_chat_reservation", (q) =>
            q.eq("chatReservationKey", "free-call"),
          )
          .unique(),
      ),
    ).resolves.toMatchObject({ totalTokens: 22, purchasedTokensDebited: 22 });
  });
});

describe("a cancelled subscription that expires during a call", () => {
  it("still debits the call that started before the end", async () => {
    const t = convexTest(schema, modules);
    const { userId, subscriptionId } = await startPro(t, 1_000_000);
    await useTokens(t, userId, PRICING.PRO_INCLUDED_TOKENS);
    await syncNow(t, {
      eventName: "subscription_cancelled",
      status: "canceled",
      providerUpdatedAt: START + DAY_MS,
      periodEnd: RENEWAL,
    });

    const startedAt = RENEWAL - MINUTE_MS;
    vi.setSystemTime(startedAt);
    const scope = await insertTicketScope(t, userId);
    await insertChatReservation(t, scope, "last-call", {
      status: "pending",
      createdAt: startedAt,
      subscriptionId,
      entitlementPlan: "pro",
      includedTokens: PRICING.PRO_INCLUDED_TOKENS,
      quotaPeriodStart: START,
      quotaPeriodEnd: RENEWAL,
      inputTokenLimit: 250_000,
      reservedTokens: 504_000,
    });
    vi.setSystemTime(RENEWAL);
    await expect(settleEnded(t, subscriptionId)).resolves.toEqual({
      status: "in_progress",
    });
    vi.setSystemTime(RENEWAL + 5_000);
    await syncNow(t, {
      eventName: "subscription_expired",
      status: "expired",
      periodEnd: RENEWAL + 5_000,
    });
    await expect(settleEnded(t, subscriptionId)).resolves.toEqual({
      status: "in_progress",
    });
    expect(await minutesToNextSettlement(t)).toBe(1);

    const { model, provider, reservationKey, attemptToken } = reservationArgs(
      scope,
      "last-call",
    );
    await t.mutation(internal.tokenUsage.internalMutation.recordUsage, {
      userId,
      repositoryId: scope.repositoryId,
      ticketActionId: scope.ticketActionId,
      inputTokens: 250_000,
      outputTokens: 0,
      model,
      provider,
      reservationKey,
      reservationAttemptToken: attemptToken,
    });
    await expect(settleEnded(t, subscriptionId)).resolves.toMatchObject({
      status: "settled",
    });
    // 250,000 tokens at the model's quota weight of 2.
    expect((await readSubscription(t, subscriptionId)).purchasedTokens).toBe(
      500_000,
    );
  });
});
