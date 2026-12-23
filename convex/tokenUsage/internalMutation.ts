import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { v } from "convex/values";
import { CHAT_MODELS, getChatModel } from "../_ai/config";
import {
  getEffectiveSubscriptionEntitlement,
  getSubscriptionForEntitlement,
} from "../subscriptions/entitlement";
import { refreshFreeSubscriptionPeriod } from "../subscriptions/quotaEntitlement";
import { debitPurchasedTokenWallet } from "../subscriptions/wallet";
import { readQuotaTokenUsage } from "./quota";
import { buildPeriodTotalsStep, ensurePeriodTotals } from "./periodTotals";
import {
  getUsageHourStart,
  hasUsageTotals,
  insertTokenUsage,
  rebuildUsageTotalsHour,
  USAGE_TOTALS_HOUR_MS,
} from "./totals";

export type ChatUsageReconciliationEvidenceSource =
  | "google_api_response"
  | "google_cloud_billing_export"
  | "google_support_confirmation"
  | "anthropic_api_response"
  | "anthropic_usage_report"
  | "anthropic_support_confirmation"
  | "openai_api_response"
  | "openai_usage_report"
  | "openai_support_confirmation";

export const CHAT_RECONCILIATION_EVIDENCE_REFERENCE_MAX_LENGTH = 500;
const CHAT_RECONCILIATION_RETENTION_MS = 5 * 365 * 24 * 60 * 60 * 1_000;

type ChatQuotaSnapshot = Pick<
  Doc<"chatUsageReservations">,
  | "subscriptionId"
  | "entitlementPlan"
  | "includedTokens"
  | "serviceFeeRate"
  | "quotaPeriodStart"
  | "quotaPeriodEnd"
>;

function assertProviderTokenCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

function getSafeTotalTokens(inputTokens: number, outputTokens: number): number {
  assertProviderTokenCount(inputTokens, "Input token count");
  assertProviderTokenCount(outputTokens, "Output token count");
  const totalTokens = inputTokens + outputTokens;
  if (!Number.isSafeInteger(totalTokens)) {
    throw new Error("Total token count exceeds the supported range");
  }
  return totalTokens;
}

async function applyQuotaUsageAccountingInTransaction(
  ctx: MutationCtx,
  args: {
    userId: Id<"users">;
    subscription: Doc<"subscriptions"> | null;
    totalTokens: number;
    now: number;
    quotaSnapshot?: ChatQuotaSnapshot;
    requireFullDebit?: boolean;
  },
): Promise<{
  entitlement: ReturnType<typeof getEffectiveSubscriptionEntitlement>;
  purchasedTokensDebited: number;
}> {
  if (args.quotaSnapshot) {
    const snapshot = args.quotaSnapshot;
    const entitlement = {
      plan: snapshot.entitlementPlan,
      status: "active" as const,
      includedTokens: snapshot.includedTokens,
      purchasedTokens: 0,
      serviceFeeRate: snapshot.serviceFeeRate,
      periodStart: snapshot.quotaPeriodStart,
      periodEnd: snapshot.quotaPeriodEnd,
      hasProAccess: snapshot.entitlementPlan === "pro",
    };
    if (snapshot.entitlementPlan === "pro") {
      return { entitlement, purchasedTokensDebited: 0 };
    }

    const usage = await readQuotaTokenUsage(ctx, {
      userId: args.userId,
      periodStart: snapshot.quotaPeriodStart,
      periodEndExclusive: snapshot.quotaPeriodEnd,
    });
    if (!usage.verified) {
      throw new Error("Usage history is too large to debit safely");
    }
    const purchasedTokensRequiredBefore = Math.max(
      0,
      usage.tokensUsed - snapshot.includedTokens,
    );
    if (usage.purchasedTokensDebited > purchasedTokensRequiredBefore) {
      throw new Error(
        "Purchased-token debit history cannot be verified safely",
      );
    }
    const tokensUsedAfter = usage.tokensUsed + args.totalTokens;
    if (!Number.isSafeInteger(tokensUsedAfter)) {
      throw new Error("Total token usage exceeds the supported range");
    }
    // The Free period can also hold Pro usage recorded after an upgrade, which
    // is settled at the Pro boundary and is not this call's to pay.
    const tokensToDebit = Math.min(
      args.totalTokens,
      Math.max(0, tokensUsedAfter - snapshot.includedTokens) -
        usage.purchasedTokensDebited,
    );
    if (tokensToDebit <= 0) {
      return { entitlement, purchasedTokensDebited: 0 };
    }
    if (!snapshot.subscriptionId) {
      throw new Error("Reserved free usage has no canonical wallet");
    }
    const targetSubscription = await ctx.db.get(snapshot.subscriptionId);
    if (!targetSubscription || targetSubscription.userId !== args.userId) {
      throw new Error("Reserved free usage wallet identity is invalid");
    }
    const debit = await debitPurchasedTokenWallet(ctx, {
      userId: args.userId,
      targetSubscriptionId: targetSubscription._id,
      tokensToDebit,
      now: args.now,
    });
    if (args.requireFullDebit && debit.debited !== tokensToDebit) {
      throw new Error("Reserved free usage cannot be debited exactly");
    }
    return {
      entitlement: { ...entitlement, purchasedTokens: debit.remaining },
      purchasedTokensDebited: debit.debited,
    };
  }

  const entitlement = await refreshFreeSubscriptionPeriod(
    ctx,
    args.subscription,
    args.now,
  );
  if (entitlement.plan !== "free") {
    return { entitlement, purchasedTokensDebited: 0 };
  }

  const usage = await readQuotaTokenUsage(ctx, {
    userId: args.userId,
    periodStart: entitlement.periodStart,
    periodEndExclusive: entitlement.periodEnd,
  });
  if (!usage.verified) {
    throw new Error("Usage history is too large to debit safely");
  }
  const purchasedTokensRequiredBefore = Math.max(
    0,
    usage.tokensUsed - entitlement.includedTokens,
  );
  if (usage.purchasedTokensDebited > purchasedTokensRequiredBefore) {
    throw new Error("Purchased-token debit history cannot be verified safely");
  }
  const tokensUsedAfter = usage.tokensUsed + args.totalTokens;
  if (!Number.isSafeInteger(tokensUsedAfter)) {
    throw new Error("Total token usage exceeds the supported range");
  }
  const purchasedTokensRequiredAfter = Math.max(
    0,
    tokensUsedAfter - entitlement.includedTokens,
  );
  const tokensToDebit =
    purchasedTokensRequiredAfter - usage.purchasedTokensDebited;
  if (tokensToDebit <= 0 || !args.subscription) {
    return { entitlement, purchasedTokensDebited: 0 };
  }

  const debit = await debitPurchasedTokenWallet(ctx, {
    userId: args.userId,
    targetSubscriptionId: args.subscription._id,
    tokensToDebit,
    now: args.now,
  });
  return {
    entitlement: { ...entitlement, purchasedTokens: debit.remaining },
    purchasedTokensDebited: debit.debited,
  };
}

type ChatUsageWriteArgs = {
  userId: Id<"users">;
  ticketActionId?: Id<"ticketActions">;
  repositoryId?: Id<"repositories">;
  inputTokens: number;
  outputTokens: number;
  model: string;
  servedModel?: string;
  provider: "google" | "anthropic" | "openai";
  reservationKey?: string;
  reservationAttemptToken?: string;
  providerRequestId?: string;
  reconciliation?: {
    evidenceSource: ChatUsageReconciliationEvidenceSource;
    evidenceReference: string;
    reconciledBy: Id<"users">;
    reconciledAt: number;
    retainUntil: number;
    // Provider-reported counts when the charge was capped at the ceiling.
    actualInputTokens?: number;
    actualOutputTokens?: number;
  };
};

function isUnresolvedChatReservation(
  reservation: Doc<"chatUsageReservations">,
  now: number,
): boolean {
  return (
    reservation.settlementState !== "staged" &&
    reservation.providerStartedAt !== undefined &&
    ((reservation.status === "pending" && reservation.expiresAt <= now) ||
      reservation.status === "ambiguous")
  );
}

function isWithinChatReservationCeiling(
  reservation: Doc<"chatUsageReservations">,
  inputTokens: number,
  outputTokens: number,
  totalTokens: number,
): boolean {
  return (
    inputTokens <= reservation.inputTokenLimit &&
    outputTokens <= reservation.outputTokenLimit &&
    totalTokens <= reservation.reservedTokens
  );
}

function assertFiniteNonNegativeCosts(
  costs: ReturnType<typeof calculateChatCost>,
): void {
  for (const [label, value] of Object.entries(costs)) {
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      value > Number.MAX_SAFE_INTEGER
    ) {
      throw new Error(`${label} exceeds the supported cost range`);
    }
  }
}

/** Calculate uncached generation costs in cents, including context tiers. */
export function calculateChatCost(
  inputTokens: number,
  outputTokens: number,
  serviceFeeRate: number,
  model: string,
  provider: string,
): {
  inputCostCents: number;
  outputCostCents: number;
  baseCostCents: number;
  serviceFeeCents: number;
  totalCostCents: number;
} {
  const pricing = getChatModel(model, provider);
  const longContext =
    pricing.longContext && inputTokens > pricing.longContext.inputTokens
      ? pricing.longContext
      : undefined;

  // Preserve fractional cents per request. Rounding each small request to whole
  // cents makes repeated low-token calls disappear from cost accounting.
  const inputCostCents =
    (inputTokens / 1_000_000) *
    pricing.inputPer1M *
    (longContext?.inputMultiplier ?? 1) *
    100;
  const outputCostCents =
    (outputTokens / 1_000_000) *
    pricing.outputPer1M *
    (longContext?.outputMultiplier ?? 1) *
    100;
  const baseCostCents = inputCostCents + outputCostCents;
  const serviceFeeCents = baseCostCents * serviceFeeRate;
  const totalCostCents = baseCostCents + serviceFeeCents;

  return {
    inputCostCents,
    outputCostCents,
    baseCostCents,
    serviceFeeCents,
    totalCostCents,
  };
}

/** Record token usage for a ticket action (AI chat). */
export async function recordChatUsageInTransaction(
  ctx: MutationCtx,
  args: ChatUsageWriteArgs,
): Promise<Id<"tokenUsage">> {
  const totalTokens = getSafeTotalTokens(args.inputTokens, args.outputTokens);
  const reservationKey = args.reservationKey;
  const reservationAttemptToken = args.reservationAttemptToken;
  const reconciliation = args.reconciliation;
  if (
    (reservationKey === undefined) !==
    (reservationAttemptToken === undefined)
  ) {
    throw new Error("AI usage reservation ownership is incomplete");
  }
  if (reconciliation && !reservationKey) {
    throw new Error("Reconciled AI usage requires a reservation");
  }

  const now = Date.now();
  let reservation: Doc<"chatUsageReservations"> | null = null;
  if (reservationKey) {
    const [existingUsage, existingReservation] = await Promise.all([
      ctx.db
        .query("tokenUsage")
        .withIndex("by_chat_reservation", (q) =>
          q.eq("chatReservationKey", reservationKey),
        )
        .first(),
      ctx.db
        .query("chatUsageReservations")
        .withIndex("by_reservation_key", (q) =>
          q.eq("reservationKey", reservationKey),
        )
        .first(),
    ]);
    if (existingUsage) {
      if (
        !existingReservation ||
        existingReservation.usageId !== existingUsage._id ||
        existingReservation.userId !== args.userId ||
        existingReservation.ticketActionId !== args.ticketActionId ||
        existingReservation.repositoryId !== args.repositoryId ||
        existingUsage.userId !== args.userId ||
        existingUsage.ticketActionId !== args.ticketActionId ||
        existingUsage.repositoryId !== args.repositoryId ||
        existingUsage.chatReservationAttemptToken !== reservationAttemptToken ||
        existingUsage.inputTokens !== args.inputTokens ||
        existingUsage.outputTokens !== args.outputTokens ||
        existingUsage.model !== args.model ||
        existingUsage.provider !== args.provider ||
        existingUsage.providerRequestId !== args.providerRequestId ||
        existingUsage.keySource !== existingReservation.keySource
      ) {
        throw new Error("AI usage reservation identity mismatch");
      }
      return existingUsage._id;
    }

    reservation = existingReservation;
    const stagedOutcomeMatches =
      reservation?.settlementState !== "staged" ||
      (reservation.settlementOutcome?.kind === "known_billed" &&
        reservation.settlementOutcome.inputTokens === args.inputTokens &&
        reservation.settlementOutcome.outputTokens === args.outputTokens &&
        reservation.settlementOutcome.providerRequestId ===
          args.providerRequestId);
    const normalFinalization =
      reservation?.status === "pending" &&
      reservation.providerStartedAt !== undefined &&
      stagedOutcomeMatches &&
      isWithinChatReservationCeiling(
        reservation,
        args.inputTokens,
        args.outputTokens,
        totalTokens,
      );
    const reconciliationFinalization = Boolean(
      reconciliation &&
      reservation &&
      isUnresolvedChatReservation(reservation, now) &&
      isWithinChatReservationCeiling(
        reservation,
        args.inputTokens,
        args.outputTokens,
        totalTokens,
      ) &&
      reconciliation.reconciledAt <= reconciliation.retainUntil,
    );
    if (
      !reservation ||
      reservation.userId !== args.userId ||
      reservation.ticketActionId !== args.ticketActionId ||
      reservation.repositoryId !== args.repositoryId ||
      reservation.attemptToken !== reservationAttemptToken ||
      reservation.model !== args.model ||
      args.provider !== (reservation.provider ?? "google") ||
      (reconciliation ? !reconciliationFinalization : !normalFinalization)
    ) {
      throw new Error("AI usage reservation is not finalizable");
    }
    // Gitdog holds no billing evidence for calls on the user's own key.
    if (reconciliation && reservation.keySource === "user") {
      throw new Error("User-key AI usage cannot be reconciled");
    }
  }
  const userKey = reservation?.keySource === "user";
  // A reservation made before quota weights holds a weight of 1, so its
  // usage is never charged more than it reserved.
  const quotaWeight = userKey
    ? 1
    : Math.min(
        getChatModel(args.model, args.provider).quotaWeight,
        reservation ? (reservation.quotaWeight ?? 1) : Infinity,
      );
  const quotaTokens = Math.ceil(totalTokens * quotaWeight);
  if (!Number.isSafeInteger(quotaTokens)) {
    throw new Error("Total token count exceeds the supported range");
  }

  const requestedAction = args.ticketActionId
    ? await ctx.db.get(args.ticketActionId)
    : null;
  const actionTicket = requestedAction
    ? await ctx.db.get(requestedAction.ticketId)
    : null;
  const validAction =
    requestedAction && actionTicket?.userId === args.userId
      ? requestedAction
      : null;
  const requestedRepository = args.repositoryId
    ? await ctx.db.get(args.repositoryId)
    : null;
  const validRepository =
    requestedRepository &&
    requestedRepository.userId === args.userId &&
    requestedRepository.disconnectCleanupPending !== true &&
    (!actionTicket || actionTicket.repositoryId === requestedRepository._id)
      ? requestedRepository
      : null;

  // Usage on the user's own key is recorded for reporting only and never
  // debits included or purchased tokens.
  const accounting = userKey
    ? { entitlement: { serviceFeeRate: 0 }, purchasedTokensDebited: 0 }
    : await applyQuotaUsageAccountingInTransaction(ctx, {
        userId: args.userId,
        subscription: reservation?.subscriptionId
          ? await ctx.db.get(reservation.subscriptionId)
          : await getSubscriptionForEntitlement(ctx, args.userId, now),
        totalTokens: quotaTokens,
        now,
        ...(reservation
          ? {
              quotaSnapshot: reservation,
              requireFullDebit: true,
            }
          : {}),
      });
  const serviceFeeRate = accounting.entitlement.serviceFeeRate;
  // A refusal fallback bills at the serving model's rates. An unknown served
  // model is still recorded, priced at the requested model.
  const pricedModel =
    args.servedModel &&
    Object.hasOwn(CHAT_MODELS, args.servedModel) &&
    CHAT_MODELS[args.servedModel].provider === args.provider
      ? args.servedModel
      : args.model;
  const costs = calculateChatCost(
    args.inputTokens,
    args.outputTokens,
    serviceFeeRate,
    pricedModel,
    args.provider,
  );
  assertFiniteNonNegativeCosts(costs);

  const usageId = await insertTokenUsage(ctx, {
    userId: args.userId,
    ...(reservation
      ? { ticketActionId: reservation.ticketActionId }
      : validAction
        ? { ticketActionId: validAction._id }
        : {}),
    ...(reservation
      ? { repositoryId: reservation.repositoryId }
      : validRepository
        ? { repositoryId: validRepository._id }
        : {}),
    usageType: "chat",
    inputTokens: args.inputTokens,
    outputTokens: args.outputTokens,
    totalTokens: quotaTokens,
    ...(quotaWeight !== 1 ? { quotaWeight } : {}),
    ...costs,
    model: args.model,
    ...(args.servedModel && args.servedModel !== args.model
      ? { servedModel: args.servedModel }
      : {}),
    provider: args.provider,
    serviceFeeRate,
    chatReservationKey: reservationKey,
    chatReservationAttemptToken: reservationAttemptToken,
    providerRequestId: args.providerRequestId,
    purchasedTokensDebited: accounting.purchasedTokensDebited,
    ...(userKey ? { keySource: "user" as const } : {}),
    createdAt: reservation?.providerStartedAt ?? now,
  });

  if (reservation) {
    await ctx.db.patch(reservation._id, {
      status: "finalized",
      usageId,
      providerRequestId: args.providerRequestId,
      settlementState: undefined,
      settlementOutcome: undefined,
      settlementStagedAt: undefined,
      settlementNextRecoveryAt: undefined,
      settlementScheduleId: undefined,
      ...(reconciliation
        ? {
            reconciliation: {
              outcome: "known_billed" as const,
              evidenceSource: reconciliation.evidenceSource,
              evidenceReference: reconciliation.evidenceReference,
              actualInputTokens:
                reconciliation.actualInputTokens ?? args.inputTokens,
              actualOutputTokens:
                reconciliation.actualOutputTokens ?? args.outputTokens,
              reconciledBy: reconciliation.reconciledBy,
              reconciledAt: reconciliation.reconciledAt,
            },
            expiresAt: reconciliation.retainUntil,
          }
        : {}),
      updatedAt: now,
    });
  }
  return usageId;
}

export const recordUsage = internalMutation({
  args: {
    userId: v.id("users"),
    ticketActionId: v.optional(v.id("ticketActions")),
    repositoryId: v.optional(v.id("repositories")),
    inputTokens: v.number(),
    outputTokens: v.number(),
    model: v.string(),
    provider: v.union(
      v.literal("google"),
      v.literal("anthropic"),
      v.literal("openai"),
    ),
    reservationKey: v.optional(v.string()),
    reservationAttemptToken: v.optional(v.string()),
    providerRequestId: v.optional(v.string()),
  },
  handler: recordChatUsageInTransaction,
});

export type ChatUsageReconciliationArgs = {
  reservationKey: string;
  evidenceSource: ChatUsageReconciliationEvidenceSource;
  evidenceReference: string;
  reconciledBy: Id<"users">;
  outcome:
    | { kind: "known_not_billed" }
    | {
        kind: "known_billed";
        actualInputTokens: number;
        actualOutputTokens: number;
        providerRequestId?: string;
      };
};

/** Resolve one provider-started AI ambiguity from explicit evidence. */
export async function reconcileChatUsageInTransaction(
  ctx: MutationCtx,
  args: ChatUsageReconciliationArgs,
): Promise<
  { status: "released" } | { status: "finalized"; usageId: Id<"tokenUsage"> }
> {
  const evidenceReference = args.evidenceReference.trim();
  if (
    evidenceReference.length === 0 ||
    evidenceReference.length > CHAT_RECONCILIATION_EVIDENCE_REFERENCE_MAX_LENGTH
  ) {
    throw new Error("A bounded AI evidence reference is required");
  }
  const reservation = await ctx.db
    .query("chatUsageReservations")
    .withIndex("by_reservation_key", (q) =>
      q.eq("reservationKey", args.reservationKey),
    )
    .unique();
  if (!reservation) {
    throw new Error("AI usage reservation not found");
  }
  if (reservation.keySource === "user") {
    throw new Error("User-key AI usage cannot be reconciled");
  }

  const prior = reservation.reconciliation;
  const reconciledProviderRequestId =
    args.outcome.kind === "known_billed"
      ? (args.outcome.providerRequestId ?? reservation.providerRequestId)
      : undefined;
  if (prior) {
    const evidenceMatches =
      prior.evidenceSource === args.evidenceSource &&
      prior.evidenceReference === evidenceReference;
    if (
      evidenceMatches &&
      args.outcome.kind === "known_not_billed" &&
      prior.outcome === "known_not_billed" &&
      reservation.status === "released" &&
      reservation.releaseReason === "provider_reconciliation_not_billed"
    ) {
      return { status: "released" };
    }
    if (
      evidenceMatches &&
      args.outcome.kind === "known_billed" &&
      prior.outcome === "known_billed" &&
      prior.actualInputTokens === args.outcome.actualInputTokens &&
      prior.actualOutputTokens === args.outcome.actualOutputTokens &&
      reservation.providerRequestId === reconciledProviderRequestId &&
      reservation.status === "finalized" &&
      reservation.usageId
    ) {
      return { status: "finalized", usageId: reservation.usageId };
    }
    throw new Error("AI usage reservation was already reconciled");
  }
  const provider = reservation.provider ?? "google";
  if (!args.evidenceSource.startsWith(`${provider}_`)) {
    throw new Error("Reconciliation evidence must match the AI provider");
  }
  if (!isUnresolvedChatReservation(reservation, Date.now())) {
    throw new Error(
      "Only unresolved provider-started AI usage can be reconciled",
    );
  }

  const reconciledAt = Date.now();
  const retainUntil = reconciledAt + CHAT_RECONCILIATION_RETENTION_MS;
  if (args.outcome.kind === "known_not_billed") {
    await ctx.db.patch(reservation._id, {
      status: "released",
      releaseReason: "provider_reconciliation_not_billed",
      reconciliation: {
        outcome: "known_not_billed",
        evidenceSource: args.evidenceSource,
        evidenceReference,
        reconciledBy: args.reconciledBy,
        reconciledAt,
      },
      expiresAt: retainUntil,
      updatedAt: reconciledAt,
    });
    return { status: "released" };
  }

  const totalTokens = getSafeTotalTokens(
    args.outcome.actualInputTokens,
    args.outcome.actualOutputTokens,
  );
  if (totalTokens <= 0) {
    throw new Error("Known billed AI usage must be positive");
  }
  // Usage beyond what the reservation held was never authorized, so it is
  // charged at the reservation ceiling and Gitdog absorbs the excess.
  const inputTokens = Math.min(
    args.outcome.actualInputTokens,
    reservation.inputTokenLimit,
    reservation.reservedTokens,
  );
  const outputTokens = Math.min(
    args.outcome.actualOutputTokens,
    reservation.outputTokenLimit,
    reservation.reservedTokens - inputTokens,
  );
  const usageId = await recordChatUsageInTransaction(ctx, {
    userId: reservation.userId,
    repositoryId: reservation.repositoryId,
    ticketActionId: reservation.ticketActionId,
    inputTokens,
    outputTokens,
    model: reservation.model,
    provider: reservation.provider ?? "google",
    reservationKey: reservation.reservationKey,
    reservationAttemptToken: reservation.attemptToken,
    providerRequestId: reconciledProviderRequestId,
    reconciliation: {
      evidenceSource: args.evidenceSource,
      evidenceReference,
      reconciledBy: args.reconciledBy,
      reconciledAt,
      retainUntil,
      actualInputTokens: args.outcome.actualInputTokens,
      actualOutputTokens: args.outcome.actualOutputTokens,
    },
  });
  return { status: "finalized", usageId };
}

const USAGE_TOTALS_BACKFILL_ROW_BUDGET = 2_000;
const USAGE_TOTALS_BACKFILL_USER_BATCH = 100;

/**
 * Build hourly totals for a user's existing usage rows, then switch the
 * user's quota checks to them. Safe to rerun and to run during live writes.
 */
export const backfillUsageTotals = internalMutation({
  args: {
    userId: v.id("users"),
    cursor: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (await hasUsageTotals(ctx, args.userId)) {
      return { done: true as const };
    }
    let cursor = args.cursor;
    let rowBudget = USAGE_TOTALS_BACKFILL_ROW_BUDGET;
    while (rowBudget > 0) {
      const after = cursor;
      const next = await ctx.db
        .query("tokenUsage")
        .withIndex("by_user_key_source_and_created_at", (q) => {
          const range = q.eq("userId", args.userId).eq("keySource", undefined);
          return after === undefined ? range : range.gte("createdAt", after);
        })
        .first();
      if (!next) {
        await ctx.db.insert("tokenUsageTotalsStates", {
          userId: args.userId,
          readyAt: Date.now(),
        });
        return { done: true as const };
      }
      const hourStart = getUsageHourStart(next.createdAt);
      rowBudget -= await rebuildUsageTotalsHour(ctx, args.userId, hourStart);
      cursor = hourStart + USAGE_TOTALS_HOUR_MS;
    }
    await ctx.scheduler.runAfter(
      0,
      internal.tokenUsage.internalMutation.backfillUsageTotals,
      { userId: args.userId, cursor },
    );
    return { done: false as const, cursor };
  },
});

/** Schedule backfillUsageTotals for every user, one page at a time. */
export const backfillAllUsageTotals = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("users").paginate({
      cursor: args.cursor ?? null,
      numItems: USAGE_TOTALS_BACKFILL_USER_BATCH,
    });
    for (const user of page.page) {
      await ctx.scheduler.runAfter(
        0,
        internal.tokenUsage.internalMutation.backfillUsageTotals,
        { userId: user._id },
      );
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.tokenUsage.internalMutation.backfillAllUsageTotals,
        { cursor: page.continueCursor },
      );
    }
    return { scheduled: page.page.length, done: page.isDone };
  },
});

/** Continue one aggregate's paged build; see buildPeriodTotalsStep. */
export const buildUsagePeriodTotals = internalMutation({
  args: { totalsId: v.id("tokenUsagePeriodTotals") },
  handler: async (ctx, args) => await buildPeriodTotalsStep(ctx, args.totalsId),
});

/**
 * Create (and build) the aggregate of each user's current entitlement
 * period, one page of users at a time. Safe to rerun and to run during live
 * writes; quota reads keep the row path until an aggregate is complete.
 *
 *   bunx convex run tokenUsage/internalMutation:backfillUsagePeriodTotals '{}'
 */
export const backfillUsagePeriodTotals = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("users").paginate({
      cursor: args.cursor ?? null,
      numItems: USAGE_TOTALS_BACKFILL_USER_BATCH,
    });
    const now = Date.now();
    let ensured = 0;
    for (const user of page.page) {
      const entitlement = getEffectiveSubscriptionEntitlement(
        await getSubscriptionForEntitlement(ctx, user._id, now),
        now,
      );
      if (
        await ensurePeriodTotals(
          ctx,
          user._id,
          entitlement.periodStart,
          entitlement.periodEnd,
        )
      ) {
        ensured++;
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.tokenUsage.internalMutation.backfillUsagePeriodTotals,
        { cursor: page.continueCursor },
      );
    }
    return { scanned: page.page.length, ensured, done: page.isDone };
  },
});
