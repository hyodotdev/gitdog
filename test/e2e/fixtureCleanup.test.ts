import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createMeteredProvider } from "../../convex/_ai/chatBilling";
import { GENERATION_MODELS } from "../../convex/_ai/config";
import type { Id, TableNames } from "../../convex/_generated/dataModel";
import type { ActionCtx } from "../../convex/_generated/server";
import schema from "../../convex/schema";

// The runners deploy e2e/convex as convex/e2eSupport.
const modules = {
  ...import.meta.glob("../../convex/**/*.ts"),
  "../../convex/e2eSupport/prReviews.ts": () =>
    import("../../e2e/convex/prReviews"),
  "../../convex/e2eSupport/internalMutation.ts": () =>
    import("../../e2e/convex/internalMutation"),
};
const e2e = (name: string) =>
  makeFunctionReference<"mutation">(`e2eSupport/${name}`);
const runId = "00000000-0000-4000-8000-000000000000";

type Backend = ReturnType<typeof convexTest>;

/** One settled request on Gitdog's key, metered as the evaluations are. */
async function useTokens(
  t: Backend,
  target: {
    userId: Id<"users">;
    repositoryId: Id<"repositories">;
    ticketActionId: Id<"ticketActions">;
  },
) {
  const provider = createMeteredProvider(
    { runMutation: t.mutation.bind(t) } as unknown as ActionCtx,
    {
      ...target,
      generationKey: "fixture",
      operation: "fixture-cleanup",
      requirePendingTicketAction: true,
      provider: {
        name: GENERATION_MODELS.openai.name,
        providerId: "openai",
        modelId: GENERATION_MODELS.openai.modelId,
        chat: async () => ({
          content: "Answer",
          finishReason: "stop",
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
        }),
      },
    },
  );
  await provider.chat([{ role: "user", content: "Question" }], {
    billingLabel: "answer",
    maxTokens: 20,
  });
}

async function remainingTables(t: Backend): Promise<string[]> {
  return await t.run(async (ctx) => {
    const remaining: string[] = [];
    for (const table of Object.keys(schema.tables) as TableNames[])
      if (await ctx.db.query(table).first()) remaining.push(table);
    return remaining;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("CONVEX_SITE_URL", "https://fortunate-chihuahua-679.convex.site");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("removes everything a review evaluation stored", async () => {
  const t = convexTest(schema, modules);
  const { userId, repositoryId, actionId } = await t.mutation(
    e2e("prReviews:seedReview"),
    { runId },
  );
  await useTokens(t, { userId, repositoryId, ticketActionId: actionId });
  expect(await remainingTables(t)).toEqual(
    expect.arrayContaining([
      "chatUsageReservations",
      "tokenUsage",
      "tokenUsageHourlyTotals",
      "tokenUsagePeriodTotals",
      "tokenUsageTotalsStates",
      "trialCreditGrants",
    ]),
  );

  await t.mutation(e2e("prReviews:cleanupReview"), {
    runId,
    userId,
    repositoryId,
  });
  expect(await remainingTables(t)).toEqual([]);
});

it("removes everything an indexing run stored", async () => {
  const t = convexTest(schema, modules);
  const { userId } = await t.mutation(e2e("internalMutation:seed"), {
    runId,
    installationId: 1,
    ownerId: "1",
    ownerLogin: "owner",
  });
  await t.run(async (ctx) => {
    await ctx.db.insert("trialCreditGrants", {
      userId,
      tokens: 100_000,
      grantedAt: Date.now(),
    });
    await ctx.db.insert("tokenUsageTotalsStates", {
      userId,
      readyAt: Date.now(),
    });
  });

  await t.mutation(e2e("internalMutation:cleanup"), {
    runId,
    userId,
    blobIds: [],
  });
  expect(await remainingTables(t)).toEqual([]);
});
