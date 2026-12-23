import type { convexTest } from "convex-test";
import { vi } from "vitest";

import { GENERATION_MODELS, PRICING } from "../../convex/_ai/config";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import {
  createSettlementFingerprintKeyAttestation,
  createSettlementIdentityFingerprint,
  createSettlementKeyFingerprint,
} from "../../convex/lemonSqueezy/webhook";

type TestBackend = ReturnType<typeof convexTest>;

export const DAY_MS = 24 * 60 * 60 * 1_000;
export const PRO_VARIANT_ID = "9001";
export const SMALL_PACK_VARIANT_ID = "9002";
export const LARGE_PACK_VARIANT_ID = "9003";
const WEBHOOK_SECRET = "billing-webhook-test-secret";

/** Production-like billing environment; undo with vi.unstubAllEnvs(). */
export function stubBillingEnvironment(): void {
  vi.stubEnv("SITE_URL", "https://gitdog.dev");
  vi.stubEnv("LS_PRO_VARIANT_ID", PRO_VARIANT_ID);
  vi.stubEnv("LS_TOKEN_PACK_SMALL_VARIANT_ID", SMALL_PACK_VARIANT_ID);
  vi.stubEnv("LS_TOKEN_PACK_LARGE_VARIANT_ID", LARGE_PACK_VARIANT_ID);
  vi.stubEnv("LS_STORE_ID", "1001");
  vi.stubEnv("LS_TEST_MODE", "true");
  vi.stubEnv(
    "LS_SETTLEMENT_FINGERPRINT_SECRET_V1",
    "billing-fingerprint-test-secret-v1",
  );
  vi.stubEnv("LS_WEBHOOK_SECRET", WEBHOOK_SECRET);
}

export async function insertAdmin(t: TestBackend): Promise<Id<"users">> {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    await ctx.db.insert("userProfiles", {
      userId,
      githubUsername: "billing-admin",
      isAdmin: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    return userId;
  });
}

export async function insertSubscription(
  t: TestBackend,
  userId: Id<"users">,
  fields: Partial<Doc<"subscriptions">> & {
    plan: "free" | "pro";
    periodStart: number;
    periodEnd: number;
  },
): Promise<Id<"subscriptions">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("subscriptions", {
      userId,
      status: "active",
      includedTokens: fields.plan === "pro" ? PRICING.PRO_INCLUDED_TOKENS : 0,
      purchasedTokens: 0,
      serviceFeeRate:
        fields.plan === "pro"
          ? PRICING.PLATFORM_FEE_PRO
          : PRICING.PLATFORM_FEE_FREE,
      createdAt: fields.periodStart,
      updatedAt: fields.periodStart,
      ...fields,
    }),
  );
}

/** A Pro row as the Lemon Squeezy webhook would have written it. */
export async function insertLemonProSubscription(
  t: TestBackend,
  userId: Id<"users">,
  fields: Partial<Doc<"subscriptions">> & {
    lemonSqueezySubscriptionId: string;
    periodStart: number;
    periodEnd: number;
  },
): Promise<Id<"subscriptions">> {
  return await insertSubscription(t, userId, {
    plan: "pro",
    lemonSqueezyCustomerId: "2201",
    lemonSqueezyVariantId: PRO_VARIANT_ID,
    providerCreatedAt: fields.periodStart,
    providerUpdatedAt: fields.periodStart,
    proEntitlementProvenance: {
      source: "lemon_squeezy_webhook",
      verifiedAt: fields.periodStart,
    },
    ...fields,
  });
}

/** A repository, ticket and pending action a chat reservation can bind to. */
export async function insertTicketScope(t: TestBackend, userId: Id<"users">) {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const repositoryId = await ctx.db.insert("repositories", {
      indexSyncPending: false,
      indexVersion: 1,
      indexStatus: "completed",
      indexProgressAt: now,
      ragStatus: "completed",
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      userId,
      installationId: 101,
      githubRepositoryId: 101,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      isActive: true,
      settings: {
        issueAssistantEnabled: true,
        autoFormatIssue: true,
        autoAnswerQuestions: true,
        tagMaintainersForCodeChanges: true,
        discussionAssistantEnabled: true,
        autoFormatDiscussion: true,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApproval: false,
        requireApprovalForDiscussions: false,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const ticketId = await ctx.db.insert("tickets", {
      repositoryId,
      userId,
      githubRepo: "owner/repo",
      ticketType: "issue",
      githubNumber: 42,
      githubTitle: "Issue",
      aiInputVersion: 1,
      status: "open",
      createdAt: now,
    });
    const ticketActionId = await ctx.db.insert("ticketActions", {
      ticketId,
      actionType: "answer",
      chatHistory: [],
      proposalVersion: 0,
      status: "pending",
      createdAt: now,
    });
    return { userId, repositoryId, ticketActionId };
  });
}

export function reservationArgs(
  scope: Awaited<ReturnType<typeof insertTicketScope>>,
  reservationKey: string,
  limits: { inputTokenLimit?: number; outputTokenLimit?: number } = {},
) {
  return {
    ...scope,
    requirePendingTicketAction: true,
    reservationKey,
    attemptToken: `${reservationKey}:attempt:1`,
    generationKey: `generation:${reservationKey}`,
    operation: "test-chat",
    model: GENERATION_MODELS.anthropic.modelId,
    provider: "anthropic" as const,
    requestFingerprint: "0".repeat(64),
    inputTokenLimit: limits.inputTokenLimit ?? 2_000,
    outputTokenLimit: limits.outputTokenLimit ?? 2_000,
  };
}

/** A Gitdog-key reservation row in a given state, bypassing the reserve flow. */
export async function insertChatReservation(
  t: TestBackend,
  scope: Awaited<ReturnType<typeof insertTicketScope>>,
  reservationKey: string,
  fields: Partial<Doc<"chatUsageReservations">> & {
    status: Doc<"chatUsageReservations">["status"];
    createdAt: number;
  },
): Promise<Id<"chatUsageReservations">> {
  const { requirePendingTicketAction, ...args } = reservationArgs(
    scope,
    reservationKey,
  );
  return await t.run(async (ctx) =>
    ctx.db.insert("chatUsageReservations", {
      ...args,
      requirePendingTicketAction,
      ticketActionProposalVersion: 0,
      quotaWeight: 2,
      reservedTokens: (args.inputTokenLimit + args.outputTokenLimit) * 2,
      entitlementPlan: "free",
      includedTokens: 0,
      serviceFeeRate: PRICING.PLATFORM_FEE_FREE,
      quotaPeriodStart: fields.createdAt - DAY_MS,
      quotaPeriodEnd: fields.createdAt + DAY_MS,
      providerStartedAt: fields.createdAt,
      expiresAt: fields.createdAt + 15 * 60 * 1_000,
      updatedAt: fields.createdAt,
      ...fields,
    }),
  );
}

export async function tokenOrderArgs(userId: string, orderId = "8101") {
  const order = {
    userId,
    orderId,
    orderCreatedAt: Date.now() - 60_000,
    customerId: "2101",
    variantId: SMALL_PACK_VARIANT_ID,
    quantity: 1,
    amountCents: 999,
    currency: "USD",
  };
  return {
    ...order,
    fingerprintKeyAttestation:
      await createSettlementFingerprintKeyAttestation(),
    settlementKeyFingerprint: await createSettlementKeyFingerprint(
      "order",
      orderId,
    ),
    identityFingerprint: await createSettlementIdentityFingerprint([
      "order",
      order.userId,
      order.orderId,
      order.orderCreatedAt,
      order.customerId,
      order.variantId,
      order.quantity,
      order.amountCents,
      order.currency,
    ]),
  };
}

export async function renewalInvoiceArgs(
  subscriptionId: string,
  invoiceId: string,
  invoiceCreatedAt: number,
) {
  const invoice = {
    invoiceId,
    subscriptionId,
    customerId: "2201",
    billingReason: "renewal" as const,
    invoiceCreatedAt,
    amountCents: 999,
    currency: "USD",
  };
  return {
    eventName: "subscription_payment_success" as const,
    invoiceStatus: "paid" as const,
    ...invoice,
    invoiceUpdatedAt: invoiceCreatedAt,
    fingerprintKeyAttestation:
      await createSettlementFingerprintKeyAttestation(),
    settlementKeyFingerprint: await createSettlementKeyFingerprint(
      "invoice",
      invoiceId,
    ),
    identityFingerprint: await createSettlementIdentityFingerprint([
      "invoice",
      invoice.invoiceId,
      invoice.subscriptionId,
      invoice.customerId,
      invoice.billingReason,
      invoice.invoiceCreatedAt,
      invoice.amountCents,
      invoice.currency,
    ]),
  };
}

/** Deliver a signed Lemon Squeezy webhook to the HTTP route. */
export async function postWebhook(
  t: TestBackend,
  payload: {
    eventName: string;
    userId?: string;
    id: string;
    type: "subscriptions" | "orders" | "subscription-invoices";
    attributes: Record<string, unknown>;
  },
): Promise<Response> {
  const body = JSON.stringify({
    meta: {
      event_name: payload.eventName,
      ...(payload.userId ? { custom_data: { user_id: payload.userId } } : {}),
    },
    data: {
      id: payload.id,
      type: payload.type,
      attributes: { store_id: 1001, test_mode: true, ...payload.attributes },
    },
  });
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const signature = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return await t.fetch("/lemon-squeezy/webhook", {
    method: "POST",
    headers: { "x-signature": signature },
    body,
  });
}
