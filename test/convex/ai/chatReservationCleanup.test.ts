import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/_ai/chatBilling.ts": () =>
    import("../../../convex/_ai/chatBilling"),
};

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Insert finalized reservations; `expiredAgoMs` is how long ago each expired. */
async function insertFinalizedReservations(
  t: ReturnType<typeof convexTest>,
  expiredAgoMs: number[],
  fields: {
    status: "finalized" | "ambiguous";
    keySource?: "user";
    keyPrefix?: string;
  } = { status: "finalized" },
) {
  await t.run(async (ctx) => {
    const now = Date.now();
    const userId = await ctx.db.insert("users", {});
    const repositoryId = await ctx.db.insert("repositories", {
      userId,
      installationId: 42,
      githubRepositoryId: 123,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      isActive: true,
      indexVersion: 1,
      indexStatus: "completed",
      ragStatus: "completed",
      ragTotalChunks: 1,
      ragIndexedChunks: 1,
      ragFailedChunks: 0,
      indexSyncPending: false,
      indexProgressAt: 1,
      settings: {
        issueAssistantEnabled: true,
        autoFormatIssue: true,
        autoAnswerQuestions: true,
        tagMaintainersForCodeChanges: true,
        discussionAssistantEnabled: true,
        autoFormatDiscussion: true,
        autoAnswerDiscussionQuestions: true,
        tagMaintainersForDiscussionCodeChanges: true,
        requireApproval: true,
        requireApprovalForDiscussions: true,
      },
      monthlyActions: 0,
      lastResetAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const ticketId = await ctx.db.insert("tickets", {
      repositoryId,
      userId,
      githubRepo: "owner/repo",
      ticketType: "issue",
      githubNumber: 1,
      githubTitle: "Issue",
      aiInputVersion: 1,
      status: "open",
      createdAt: 1,
    });
    const ticketActionId = await ctx.db.insert("ticketActions", {
      ticketId,
      actionType: "answer",
      chatHistory: [],
      proposalVersion: 0,
      status: "completed",
      createdAt: 1,
    });
    for (const [index, agoMs] of expiredAgoMs.entries()) {
      await ctx.db.insert("chatUsageReservations", {
        reservationKey: `chat:v1:${fields.keyPrefix ?? "test"}:${index}`,
        attemptToken: `attempt-${index}`,
        userId,
        repositoryId,
        ticketActionId,
        requirePendingTicketAction: false,
        ticketActionProposalVersion: 0,
        generationKey: "test",
        operation: "test",
        model: "test-model",
        provider: "anthropic",
        requestFingerprint: "fingerprint",
        inputTokenLimit: 1,
        outputTokenLimit: 1,
        reservedTokens: 2,
        entitlementPlan: "free",
        includedTokens: 0,
        serviceFeeRate: 0,
        quotaPeriodStart: 0,
        quotaPeriodEnd: now + DAY_MS,
        status: fields.status,
        ...(fields.keySource ? { keySource: fields.keySource } : {}),
        ...(fields.status === "ambiguous"
          ? {
              providerStartedAt: now - agoMs,
              releaseReason: "ambiguous_provider_attempt",
            }
          : {}),
        expiresAt: now - agoMs,
        createdAt: now - agoMs,
        updatedAt: now - agoMs,
      });
    }
  });
}

const remainingReservations = (t: ReturnType<typeof convexTest>) =>
  t.run(
    async (ctx) =>
      (await ctx.db.query("chatUsageReservations").collect()).length,
  );

const pendingCleanups = (t: ReturnType<typeof convexTest>) =>
  t.run(
    async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter(
        (job) =>
          job.name === "_ai/chatBilling:cleanupChatReservations" &&
          job.state.kind === "pending",
      ).length,
  );

describe("cleanupChatReservations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("continues while a batch is full until the backlog is gone", async () => {
    const t = convexTest(schema, modules);
    await insertFinalizedReservations(t, [
      ...Array.from({ length: 230 }, () => 2 * DAY_MS),
      60_000,
    ]);

    await expect(
      t.mutation(internal._ai.chatBilling.cleanupChatReservations, {}),
    ).resolves.toEqual({
      expired: 0,
      deleted: 100,
      continuationScheduled: true,
    });
    expect(await remainingReservations(t)).toBe(131);
    expect(await pendingCleanups(t)).toBe(1);

    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    // Only the reservation still inside the retention window is kept.
    expect(await remainingReservations(t)).toBe(1);
    expect(await pendingCleanups(t)).toBe(0);
  });

  it("does not continue after a partial batch", async () => {
    const t = convexTest(schema, modules);
    await insertFinalizedReservations(t, [2 * DAY_MS, 2 * DAY_MS, 60_000]);

    await expect(
      t.mutation(internal._ai.chatBilling.cleanupChatReservations, {}),
    ).resolves.toEqual({
      expired: 0,
      deleted: 2,
      continuationScheduled: false,
    });
    expect(await remainingReservations(t)).toBe(1);
    expect(await pendingCleanups(t)).toBe(0);
  });
});

const reservationsByKey = (t: ReturnType<typeof convexTest>) =>
  t.run(async (ctx) =>
    Object.fromEntries(
      (await ctx.db.query("chatUsageReservations").collect()).map((row) => [
        row.reservationKey,
        { status: row.status, releaseReason: row.releaseReason },
      ]),
    ),
  );

describe("cleanupChatReservations with unresolved Gitdog-key usage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("releases attempts unresolved for a week and names each one", async () => {
    const t = convexTest(schema, modules);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // Six old attempts like the production backlog, and one recent one.
    await insertFinalizedReservations(
      t,
      [52, 40, 31, 20, 12, 10].map((days) => days * DAY_MS),
      { status: "ambiguous", keyPrefix: "old" },
    );
    await insertFinalizedReservations(t, [6 * DAY_MS], {
      status: "ambiguous",
      keyPrefix: "recent",
    });

    await t.mutation(internal._ai.chatBilling.cleanupChatReservations, {});

    const rows = await reservationsByKey(t);
    for (let index = 0; index < 6; index++) {
      expect(rows[`chat:v1:old:${index}`]).toEqual({
        status: "released",
        releaseReason: "ambiguous_expired_unbilled",
      });
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining(`chat:v1:old:${index}`),
      );
    }
    expect(rows["chat:v1:recent:0"]).toEqual({
      status: "ambiguous",
      releaseReason: "ambiguous_provider_attempt",
    });
  });

  it("keeps a released attempt for the retention period, then deletes it", async () => {
    const t = convexTest(schema, modules);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await insertFinalizedReservations(t, [30 * DAY_MS], {
      status: "ambiguous",
    });

    await t.mutation(internal._ai.chatBilling.cleanupChatReservations, {});
    expect(await remainingReservations(t)).toBe(1);
    vi.advanceTimersByTime(DAY_MS + 1);
    await t.mutation(internal._ai.chatBilling.cleanupChatReservations, {});
    expect(await remainingReservations(t)).toBe(0);
  });

  it("continues while a batch of releases is full", async () => {
    const t = convexTest(schema, modules);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await insertFinalizedReservations(
      t,
      Array.from({ length: 150 }, () => 8 * DAY_MS),
      { status: "ambiguous" },
    );

    await expect(
      t.mutation(internal._ai.chatBilling.cleanupChatReservations, {}),
    ).resolves.toMatchObject({ continuationScheduled: true });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    const rows = Object.values(await reservationsByKey(t));
    expect(rows).toHaveLength(150);
    expect(
      rows.every((row) => row.releaseReason === "ambiguous_expired_unbilled"),
    ).toBe(true);
  });
});
