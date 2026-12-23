import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Doc, Id } from "../../../convex/_generated/dataModel";
import crons from "../../../convex/crons";
import { drainScheduledFunctions } from "../scheduling";
import { createRepositoryFixture } from "../ticketFixture";

const TODAY = Date.parse("2027-08-15T03:50:00.000Z");
const EXPIRED = Date.parse("2026-08-15T03:49:00.000Z");
const KEPT = Date.parse("2026-08-15T03:51:00.000Z");

describe("history retention", () => {
  let fixture: Awaited<ReturnType<typeof createRepositoryFixture>>;
  let githubNumber = 0;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(EXPIRED);
    fixture = await createRepositoryFixture();
  });
  afterEach(() => vi.useRealTimers());

  // Rows are created at the current time, which each test sets.
  const addTicket = async (fields: Partial<Doc<"tickets">> = {}) =>
    await fixture.t.run(
      async (ctx) =>
        await ctx.db.insert("tickets", {
          repositoryId: fixture.repositoryId,
          userId: fixture.userId,
          githubRepo: "owner/repo",
          ticketType: "issue",
          githubNumber: ++githubNumber,
          githubTitle: "Title",
          githubBody: "Body",
          aiInputVersion: 1,
          status: "open",
          createdAt: Date.now(),
          ...fields,
        }),
    );

  const addAction = async (
    ticketId: Id<"tickets">,
    fields: Partial<Doc<"ticketActions">> = {},
  ) =>
    await fixture.t.run(
      async (ctx) =>
        await ctx.db.insert("ticketActions", {
          ticketId,
          actionType: "answer",
          chatHistory: [],
          proposalVersion: 0,
          status: "completed",
          createdAt: Date.now(),
          ...fields,
        }),
    );

  const addLog = async () =>
    await fixture.t.run(
      async (ctx) =>
        await ctx.db.insert("aiLogs", {
          workflowType: "issue_analysis",
          userPrompt: "Prompt",
          status: "success",
          createdAt: Date.now(),
        }),
    );

  const exists = async (
    id: Id<"tickets"> | Id<"ticketActions"> | Id<"aiLogs">,
  ) => (await fixture.t.run(async (ctx) => await ctx.db.get(id))) !== null;

  async function runCleanup() {
    vi.setSystemTime(TODAY);
    await fixture.t.mutation(
      internal.tickets.retention.deleteExpiredHistory,
      {},
    );
    await drainScheduledFunctions(fixture.t);
  }

  it("runs every day", () => {
    expect(crons.crons["delete-expired-history"]).toMatchObject({
      name: "tickets/retention:deleteExpiredHistory",
      schedule: { type: "daily" },
    });
  });

  it("deletes actions and logs after 12 months, but not an open ticket", async () => {
    const ticket = await addTicket();
    const oldAction = await addAction(ticket);
    const oldLog = await addLog();
    vi.setSystemTime(KEPT);
    const recentAction = await addAction(ticket);
    const recentLog = await addLog();

    await runCleanup();

    expect(await exists(oldAction)).toBe(false);
    expect(await exists(oldLog)).toBe(false);
    expect(await exists(recentAction)).toBe(true);
    expect(await exists(recentLog)).toBe(true);
    expect(await exists(ticket)).toBe(true);
  });

  it("keeps an old action that was used again or is still running", async () => {
    const ticket = await addTicket();
    const kept = [
      await addAction(ticket, { completedAt: KEPT }),
      await addAction(ticket, { approvedAt: KEPT }),
      await addAction(ticket, { status: "pending_approval", proposedAt: KEPT }),
      await addAction(ticket, {
        status: "pending_approval",
        chatHistory: [{ role: "user", content: "Shorter", timestamp: KEPT }],
      }),
      await addAction(ticket, { status: "pending" }),
      await addAction(ticket, { status: "approved" }),
    ];

    await runCleanup();

    for (const id of kept) expect(await exists(id)).toBe(true);
  });

  it("rejects a proposal nobody approved before deleting it a day later", async () => {
    const ticket = await addTicket({ ticketType: "pull_request" });
    const proposal = await addAction(ticket, {
      actionType: "review",
      status: "pending_approval",
      statusCommentId: 901,
    });

    vi.setSystemTime(TODAY);
    await fixture.t.mutation(internal.tickets.retention.deleteExpiredHistory, {
      step: "actions",
    });
    expect(
      await fixture.t.run(async (ctx) => await ctx.db.get(proposal)),
    ).toMatchObject({ status: "rejected" });
    expect(
      (await fixture.pendingJobs()).filter((job) =>
        job.name.endsWith("settleStatusComment"),
      ),
    ).toMatchObject([{ args: [{ actionId: proposal }] }]);

    await fixture.t.mutation(internal.tickets.retention.deleteExpiredHistory, {
      step: "actions",
    });
    expect(
      await fixture.t.run(async (ctx) => await ctx.db.get(proposal)),
    ).toMatchObject({
      status: "rejected",
      contentDeletedAt: expect.any(Number),
    });
  });

  it("keeps a connected repository's closed ticket without its history", async () => {
    const ticket = await addTicket({ status: "closed", closedAt: EXPIRED });
    const action = await addAction(ticket);

    await runCleanup();

    expect(await exists(action)).toBe(false);
    expect(await exists(ticket)).toBe(true);
  });

  it("deletes a disconnected repository's ticket once its history is gone", async () => {
    const disconnected = { repositoryId: undefined };
    const old = await addTicket(disconnected);
    await addAction(old);
    const oldReview = await addAction(old, { actionType: "review" });
    const used = await addTicket(disconnected);
    await addAction(used, { completedAt: KEPT });
    const closedLater = await addTicket({
      ...disconnected,
      status: "closed",
      closedAt: KEPT,
    });
    vi.setSystemTime(KEPT);
    const recent = await addTicket(disconnected);

    await runCleanup();

    expect(await exists(old)).toBe(false);
    expect(await exists(oldReview)).toBe(false);
    expect(await exists(used)).toBe(true);
    expect(await exists(closedLater)).toBe(true);
    expect(await exists(recent)).toBe(true);
  });

  it("reaches expired rows behind many it must keep", async () => {
    const ticket = await addTicket();
    for (let i = 0; i < 25; i++) await addAction(ticket, { completedAt: KEPT });
    for (let i = 0; i < 25; i++) {
      await addAction(await addTicket({ repositoryId: undefined }));
      await addLog();
    }

    await runCleanup();

    const left = await fixture.t.run(async (ctx) => ({
      actions: (await ctx.db.query("ticketActions").collect()).length,
      tickets: (await ctx.db.query("tickets").collect()).map((row) => row._id),
      logs: (await ctx.db.query("aiLogs").collect()).length,
    }));
    expect(left).toEqual({ actions: 25, tickets: [ticket], logs: 0 });
  });

  // Convex rejects a cursor once the range it was made for changes, which
  // the test backend does not do.
  it("continues with the cutoff the first run chose", async () => {
    for (let i = 0; i < 11; i++) await addLog();
    vi.setSystemTime(TODAY);
    await fixture.t.mutation(
      internal.tickets.retention.deleteExpiredHistory,
      {},
    );
    expect((await fixture.pendingJobs()).map((job) => job.args)).toEqual([
      [
        {
          step: "logs",
          cursor: expect.any(String),
          cutoff: Date.parse("2026-08-15T03:50:00.000Z"),
        },
      ],
    ]);
  });
});
