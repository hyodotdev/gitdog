import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../../../convex/_generated/dataModel";
import { hasOpenUsageReservation } from "../../../convex/_ai/chatBilling";
import schema from "../../../convex/schema";
import { checkBillingBoundaryProviderHolds } from "../../../convex/subscriptions/billingBoundaries";

const modules = import.meta.glob("../../../convex/**/*.ts");

beforeEach(() => {
  vi.stubEnv("SITE_URL", "https://gitdog.dev");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function insertOwner(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const userId = await ctx.db.insert("users", {});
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
      installationId: 1,
      githubRepositoryId: 1,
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
    const date = new Date(now);
    const subscriptionId = await ctx.db.insert("subscriptions", {
      userId,
      plan: "free",
      status: "active",
      includedTokens: 0,
      purchasedTokens: 1_000,
      serviceFeeRate: 0.25,
      periodStart: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
      periodEnd: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
      createdAt: now,
      updatedAt: now,
    });
    return { userId, repositoryId, subscriptionId };
  });
}

async function insertReservation(
  t: ReturnType<typeof convexTest>,
  owner: {
    userId: Id<"users">;
    repositoryId: Id<"repositories">;
    subscriptionId: Id<"subscriptions">;
  },
  key: string,
  fields: {
    status: "pending";
    providerStartedAt?: number;
    expiresAt: number;
    settlementTokens?: number;
  },
) {
  await t.run(async (ctx) => {
    const now = Date.now();
    await ctx.db.insert("embeddingUsageReservations", {
      reservationKey: key,
      attemptToken: `${key}:1`,
      userId: owner.userId,
      repositoryId: owner.repositoryId,
      operation: "RAG search",
      provider: "openai",
      model: "text-embedding-3-small",
      inputCount: 1,
      providerTokenLimit: 100,
      reservedTokens: 2,
      subscriptionId: owner.subscriptionId,
      entitlementPlan: "free",
      includedTokens: 0,
      serviceFeeRate: 0.25,
      quotaPeriodStart: now - 60_000,
      quotaPeriodEnd: now + 60_000,
      status: fields.status,
      providerStartedAt: fields.providerStartedAt,
      ...(fields.settlementTokens !== undefined
        ? {
            settlementState: "staged" as const,
            settlementTokens: fields.settlementTokens,
            settlementStagedAt: now - 60_000,
            settlementNextRecoveryAt: now - 1,
          }
        : {}),
      expiresAt: fields.expiresAt,
      createdAt: now,
      updatedAt: now,
    });
  });
}

describe("retired embedding reservations and plan operations", () => {
  it("no longer holds refunds or period settlement for a staged row", async () => {
    const t = convexTest(schema, modules);
    const owner = await insertOwner(t);
    const now = Date.now();
    await insertReservation(t, owner, "staged", {
      status: "pending",
      providerStartedAt: now - 30_000,
      expiresAt: now + 60_000,
      settlementTokens: 17,
    });

    await expect(
      t.run((ctx) => hasOpenUsageReservation(ctx, owner.userId)),
    ).resolves.toBe(false);
    await expect(
      t.run(async (ctx) =>
        checkBillingBoundaryProviderHolds(
          ctx,
          (await ctx.db.get(owner.subscriptionId))!,
          {
            subscriptionId: owner.subscriptionId,
            periodStart: now - 60_000,
            periodEnd: now + 60_000,
          } as never,
          now,
        ),
      ),
    ).resolves.toBe("clear");
  });
});
