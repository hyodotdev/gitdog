import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { WEBHOOK_DELIVERY_RETENTION_MS } from "../../../convex/githubTriggers/deliveries";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/githubTriggers/internalMutation.ts": () =>
    import("../../../convex/githubTriggers/internalMutation"),
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GitHub trigger record cleanup", () => {
  it("deletes expired delivery ids a page at a time", async () => {
    const t = convexTest(schema, modules);
    const expiredAt = Date.now() - WEBHOOK_DELIVERY_RETENTION_MS - 1;
    await t.run(async (ctx) => {
      for (let index = 0; index < 501; index += 1) {
        await ctx.db.insert("githubWebhookDeliveries", {
          deliveryId: `old-${index}`,
          createdAt: expiredAt,
        });
      }
      await ctx.db.insert("githubWebhookDeliveries", {
        deliveryId: "recent",
        createdAt: Date.now(),
      });
    });

    await expect(
      t.mutation(internal.githubTriggers.internalMutation.cleanupExpired, {}),
    ).resolves.toBe(500);
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    const remaining = await t.run(
      async (ctx) => await ctx.db.query("githubWebhookDeliveries").collect(),
    );
    expect(remaining.map((row) => row.deliveryId)).toEqual(["recent"]);
  });
});
