import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import {
  insertChatReservation,
  insertSubscription,
  insertTicketScope,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");
const NOW = Date.parse("2026-12-15T12:00:00Z");
const MONTH_START = Date.parse("2026-12-01T00:00:00Z");
const MONTH_END = Date.parse("2027-01-01T00:00:00Z");

beforeEach(() => {
  stubBillingEnvironment();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function freeOwnerWithHeldTokens(t: ReturnType<typeof convexTest>) {
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  await insertSubscription(t, userId, {
    plan: "free",
    purchasedTokens: 10_000,
    periodStart: MONTH_START,
    periodEnd: MONTH_END,
  });
  const scope = await insertTicketScope(t, userId);
  // An unresolved attempt from earlier today holds 8,000 tokens.
  await insertChatReservation(t, scope, "unresolved", {
    status: "ambiguous",
    createdAt: NOW - 60 * 60_000,
  });
  return { userId, scope };
}

describe("tokens held by unsettled requests", () => {
  it("are reported and counted by the allowance check", async () => {
    const t = convexTest(schema, modules);
    const { userId, scope } = await freeOwnerWithHeldTokens(t);
    await expect(
      t.query(internal.subscriptions.internalQuery.canPerformActionInternal, {
        userId,
      }),
    ).resolves.toMatchObject({
      allowed: true,
      tokensUsed: 0,
      heldTokens: 8_000,
      tokenLimit: 10_000,
    });

    await insertChatReservation(t, scope, "in-flight", {
      status: "pending",
      createdAt: NOW - 60_000,
      expiresAt: NOW + 60_000,
      reservedTokens: 2_000,
    });
    await expect(
      t.query(internal.subscriptions.internalQuery.canPerformActionInternal, {
        userId,
      }),
    ).resolves.toMatchObject({
      allowed: false,
      reason: "limit_reached",
      heldTokens: 10_000,
    });
  });

  it("are reported by the usage page query", async () => {
    const t = convexTest(schema, modules);
    const { userId } = await freeOwnerWithHeldTokens(t);
    const as = await asUser(t, userId);
    await expect(
      as.query(api.subscriptions.query.calculateOverage, {}),
    ).resolves.toMatchObject({ tokensUsed: 0, heldTokens: 8_000 });
  });
});
