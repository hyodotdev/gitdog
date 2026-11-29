import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import {
  DAY_MS,
  insertAdmin,
  insertSubscription,
  stubBillingEnvironment,
} from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");
const CREDIT_1 = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  stubBillingEnvironment();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function creditedAccount(t: ReturnType<typeof convexTest>) {
  const adminId = await insertAdmin(t);
  const admin = await asUser(t, adminId);
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  const now = Date.now();
  const date = new Date(now);
  const subscriptionId = await insertSubscription(t, userId, {
    plan: "free",
    periodStart: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
    periodEnd: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
    createdAt: now - DAY_MS,
  });
  await admin.mutation(api.admin.paymentMutation.addTokens, {
    subscriptionId,
    tokensToAdd: 1_000,
    operationId: CREDIT_1,
  });
  await admin.mutation(api.admin.paymentMutation.addTokens, {
    subscriptionId,
    tokensToAdd: 1_000,
    operationId: "00000000-0000-4000-8000-000000000002",
  });
  const creditLogId = await t.run(
    async (ctx) =>
      (await ctx.db
        .query("paymentLogs")
        .withIndex("by_admin_operation", (q) =>
          q.eq("adminOperationId", CREDIT_1),
        )
        .unique())!._id,
  );
  return { admin, subscriptionId, creditLogId };
}

const wallet = (t: ReturnType<typeof convexTest>) =>
  t.run(async (ctx) =>
    (await ctx.db.query("subscriptions").collect()).reduce(
      (total, row) => total + row.purchasedTokens,
      0,
    ),
  );

describe("manual credit refunds", () => {
  it("refunds a credit once even if its log is edited afterwards", async () => {
    const t = convexTest(schema, modules);
    const { admin, subscriptionId, creditLogId } = await creditedAccount(t);
    const refund = {
      subscriptionId,
      tokensToRefund: 1_000,
      paymentLogId: creditLogId,
    };
    await admin.mutation(api.admin.paymentMutation.refundTokens, refund);
    expect(await wallet(t)).toBe(1_000);

    await admin.mutation(api.admin.paymentMutation.updatePaymentLog, {
      paymentLogId: creditLogId,
      adminNote: "Customer asked twice",
    });
    // Even a log whose status was put back before this fix stays refunded.
    await t.run(async (ctx) =>
      ctx.db.patch(creditLogId, { status: "success", refundedAt: undefined }),
    );
    await expect(
      admin.mutation(api.admin.paymentMutation.refundTokens, refund),
    ).resolves.toMatchObject({ alreadyRefunded: true });
    expect(await wallet(t)).toBe(1_000);
  });

  it("keeps the credit's note when the refund gives none", async () => {
    const t = convexTest(schema, modules);
    const { admin, subscriptionId, creditLogId } = await creditedAccount(t);
    await admin.mutation(api.admin.paymentMutation.updatePaymentLog, {
      paymentLogId: creditLogId,
      adminNote: "Goodwill credit for an outage",
    });
    await admin.mutation(api.admin.paymentMutation.refundTokens, {
      subscriptionId,
      tokensToRefund: 1_000,
      paymentLogId: creditLogId,
    });
    await expect(
      t.run(async (ctx) => ctx.db.get(creditLogId)),
    ).resolves.toMatchObject({
      status: "refunded",
      adminNote: "Goodwill credit for an outage",
    });
  });

  it("does not let an admin change a payment log's status", async () => {
    const t = convexTest(schema, modules);
    const { admin, creditLogId } = await creditedAccount(t);
    await expect(
      admin.mutation(api.admin.paymentMutation.updatePaymentLog, {
        paymentLogId: creditLogId,
        status: "refunded",
        adminNote: "note",
      } as never),
    ).rejects.toThrow();
    await expect(
      t.run(async (ctx) => ctx.db.get(creditLogId)),
    ).resolves.toMatchObject({ status: "success" });
  });
});
