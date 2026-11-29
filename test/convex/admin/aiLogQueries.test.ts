import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import type { Doc } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/admin/query.ts": () => import("../../../convex/admin/query"),
};

type LogSeed = {
  createdAt: number;
  workflowType?: string;
  status?: Doc<"aiLogs">["status"];
  githubNumber?: number;
  inputTokens?: number;
};

async function asAdmin(t: ReturnType<typeof convexTest>, logs: LogSeed[]) {
  const adminUserId = await t.run(async (ctx) => {
    const adminUserId = await ctx.db.insert("users", {});
    await ctx.db.insert("userProfiles", {
      userId: adminUserId,
      githubUsername: "admin",
      isAdmin: true,
      createdAt: 0,
      updatedAt: 0,
    });
    for (const log of logs) {
      await ctx.db.insert("aiLogs", {
        workflowType: log.workflowType ?? "issue_analysis",
        status: log.status ?? "success",
        githubRepo: "owner/repo",
        githubNumber: log.githubNumber ?? 1,
        inputTokens: log.inputTokens,
        createdAt: log.createdAt,
      });
    }
    return adminUserId;
  });
  return await asUser(t, adminUserId);
}

describe("admin AI log queries", () => {
  it("pages ticket logs backwards from the createdAt cursor", async () => {
    const t = convexTest(schema, modules);
    const admin = await asAdmin(
      t,
      [10, 20, 30, 40, 50].map((createdAt) => ({
        createdAt,
        githubNumber: createdAt,
      })),
    );
    const page = async (cursor?: number) => {
      const result = await admin.query(api.admin.query.listAiLogsByTicket, {
        limit: 2,
        cursor,
      });
      return {
        numbers: result.tickets.map((ticket) => ticket.githubNumber),
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
      };
    };

    expect(await page()).toEqual({
      numbers: [50, 40],
      hasMore: true,
      nextCursor: 40,
    });
    expect(await page(40)).toEqual({
      numbers: [30, 20],
      hasMore: true,
      nextCursor: 20,
    });
    expect(await page(20)).toEqual({
      numbers: [10],
      hasMore: false,
      nextCursor: undefined,
    });
  });

  it("pages only indexing logs from the createdAt cursor", async () => {
    const t = convexTest(schema, modules);
    const admin = await asAdmin(t, [
      { createdAt: 10, workflowType: "indexing" },
      { createdAt: 20 },
      { createdAt: 30, workflowType: "indexing" },
      { createdAt: 40 },
      { createdAt: 50, workflowType: "indexing" },
    ]);
    const page = async (cursor?: number) => {
      const result = await admin.query(api.admin.query.listAiLogsByIndexing, {
        limit: 2,
        cursor,
      });
      return {
        createdAt: result.repositories.flatMap((repository) =>
          repository.logs.map((log) => log.createdAt),
        ),
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
      };
    };

    expect(await page()).toEqual({
      createdAt: [50, 30],
      hasMore: true,
      nextCursor: 30,
    });
    expect(await page(30)).toEqual({
      createdAt: [10],
      hasMore: false,
      nextCursor: undefined,
    });
  });

  it("summarizes the last 30 days of logs", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const admin = await asAdmin(t, [
      { createdAt: now - 31 * day, inputTokens: 1_000 },
      { createdAt: now - 2 * day, inputTokens: 10 },
      { createdAt: now - day, status: "failed", inputTokens: 5 },
      { createdAt: now - day, status: "approved", workflowType: "indexing" },
    ]);

    const stats = await admin.query(api.admin.query.getAiLogStats, {});
    expect(stats).toMatchObject({
      isPartial: false,
      total: 3,
      success: 1,
      failed: 1,
      approved: 1,
      totalInputTokens: 15,
      byWorkflowType: {
        issue_analysis: { total: 2, success: 1, failed: 1 },
        indexing: { total: 1, success: 1, failed: 0 },
      },
    });
  });

  it("summarizes the newest logs of a busy window instead of failing", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const admin = await asAdmin(t, [
      { createdAt: now - 60_000, status: "failed" },
      ...Array.from({ length: 500 }, (_, index) => ({
        createdAt: now - index,
      })),
    ]);

    const stats = await admin.query(api.admin.query.getAiLogStats, {});
    expect(stats).toMatchObject({
      isPartial: true,
      total: 500,
      success: 500,
      failed: 0,
    });
  });
});
