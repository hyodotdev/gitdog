import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import type { Doc, Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/tickets/query.ts": () =>
    import("../../../convex/tickets/query"),
};

type TicketSeed = {
  number: number;
  githubRepo?: string;
  ticketType?: Doc<"tickets">["ticketType"];
  status?: Doc<"tickets">["status"];
  deleted?: boolean;
  lifecycleOnly?: boolean;
  actions?: Doc<"ticketActions">["status"][];
  userId?: Id<"users">;
};

/** Insert tickets oldest first, so the highest number is the newest. */
async function seed(
  t: ReturnType<typeof convexTest>,
  build: (userId: Id<"users">, otherUserId: Id<"users">) => TicketSeed[],
) {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    const otherUserId = await ctx.db.insert("users", {});
    for (const ticket of build(userId, otherUserId)) {
      const ticketId = await ctx.db.insert("tickets", {
        userId: ticket.userId ?? userId,
        githubRepo: ticket.githubRepo ?? "owner/repo",
        ticketType: ticket.ticketType ?? "issue",
        githubNumber: ticket.number,
        githubTitle: `Ticket ${ticket.number}`,
        aiInputVersion: 1,
        status: ticket.status ?? "open",
        createdAt: ticket.number,
        ...(ticket.deleted ? { deletedAt: 1 } : {}),
        ...(ticket.lifecycleOnly ? { githubLifecycleOnly: true } : {}),
      });
      for (const status of ticket.actions ?? []) {
        await ctx.db.insert("ticketActions", {
          ticketId,
          actionType: "answer",
          chatHistory: [],
          proposalVersion: 0,
          status,
          createdAt: ticket.number,
        });
      }
    }
    return userId;
  });
}

const numbers = (items: { githubNumber: number }[]) =>
  items.map((item) => item.githubNumber);

describe("tickets.query.list", () => {
  it("pages newest first and reports whether more tickets exist", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, (_, otherUserId) => [
      { number: 1 },
      { number: 2 },
      { number: 3, deleted: true },
      { number: 4, lifecycleOnly: true },
      { number: 5 },
      { number: 6, userId: otherUserId },
      { number: 7 },
      { number: 8 },
    ]);
    const caller = await asUser(t, userId);

    const first = await caller.query(api.tickets.query.list, { limit: 2 });
    expect(numbers(first.items)).toEqual([8, 7]);
    expect(first.hasMore).toBe(true);

    const second = await caller.query(api.tickets.query.list, {
      limit: 2,
      offset: 2,
    });
    expect(numbers(second.items)).toEqual([5, 2]);
    expect(second.hasMore).toBe(true);

    const last = await caller.query(api.tickets.query.list, {
      limit: 2,
      offset: 4,
    });
    expect(numbers(last.items)).toEqual([1]);
    expect(last.hasMore).toBe(false);

    const exact = await caller.query(api.tickets.query.list, { limit: 5 });
    expect(numbers(exact.items)).toEqual([8, 7, 5, 2, 1]);
    expect(exact.hasMore).toBe(false);
  });

  it("applies repository, status, type and search filters across pages", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, () => [
      { number: 11, status: "closed" },
      { number: 12, githubRepo: "owner/other" },
      { number: 13, ticketType: "pull_request" },
      { number: 14, status: "closed", githubRepo: "owner/other" },
      { number: 15, ticketType: "pull_request", status: "closed" },
      { number: 16 },
    ]);
    const caller = await asUser(t, userId);
    const list = async (args: (typeof api.tickets.query.list)["_args"]) =>
      numbers((await caller.query(api.tickets.query.list, args)).items);

    expect(await list({ status: "closed" })).toEqual([15, 14, 11]);
    expect(await list({ githubRepo: "owner/other" })).toEqual([14, 12]);
    expect(await list({ githubRepo: "owner/repo", status: "open" })).toEqual([
      16, 13,
    ]);
    expect(await list({ ticketType: "pull_request" })).toEqual([15, 13]);
    expect(await list({ search: "ticket 12" })).toEqual([12]);
    expect(await list({ search: "OTHER" })).toEqual([14, 12]);

    const page = await caller.query(api.tickets.query.list, {
      ticketType: "issue",
      limit: 1,
      offset: 1,
    });
    expect(numbers(page.items)).toEqual([14]);
    expect(page.hasMore).toBe(true);
  });

  it("counts only the actions that await approval", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, () => [
      { number: 1, actions: ["completed", "pending", "failed"] },
      {
        number: 2,
        actions: ["pending_approval", "completed", "pending_approval"],
      },
    ]);
    const caller = await asUser(t, userId);

    const { items } = await caller.query(api.tickets.query.list, {});
    expect(
      items.map((item) => [item.githubNumber, item.pendingActionCount]),
    ).toEqual([
      [2, 2],
      [1, 0],
    ]);
    expect(items[0]).not.toHaveProperty("actionCount");
  });

  it("returns nothing without a signed-in user", async () => {
    const t = convexTest(schema, modules);
    await seed(t, () => [{ number: 1 }]);
    expect(await t.query(api.tickets.query.list, {})).toEqual({
      items: [],
      hasMore: false,
      scanLimited: false,
    });
  });
});

describe("bounded ticket scans", () => {
  const manyTickets = (count: number): TicketSeed[] =>
    Array.from({ length: count }, (_, index) => ({ number: index + 1 }));

  it("says when a filter stopped before the oldest tickets", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, () => [
      { number: 5000, ticketType: "discussion" },
      ...manyTickets(1000),
    ]);
    const caller = await asUser(t, userId);
    const list = async (args: (typeof api.tickets.query.list)["_args"]) => {
      const page = await caller.query(api.tickets.query.list, args);
      return {
        numbers: numbers(page.items),
        hasMore: page.hasMore,
        scanLimited: page.scanLimited,
      };
    };

    const missed = { numbers: [], hasMore: false, scanLimited: true };
    expect(await list({ search: "5000" })).toEqual(missed);
    expect(await list({ ticketType: "discussion" })).toEqual(missed);
    // A full page needs no older tickets.
    expect(await list({ search: "ticket", limit: 2 })).toEqual({
      numbers: [1000, 999],
      hasMore: true,
      scanLimited: false,
    });
    // Paging without a filter still reaches the oldest ticket.
    expect(await list({ limit: 2, offset: 1000 })).toEqual({
      numbers: [5000],
      hasMore: false,
      scanLimited: false,
    });
    const pending = await caller.query(
      api.tickets.query.listPendingApproval,
      {},
    );
    expect(pending).toEqual({ items: [], total: 0, scanLimited: true });
  });

  it("claims nothing when the scan ends with the last ticket", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, () => manyTickets(1000));
    const caller = await asUser(t, userId);

    expect(
      await caller.query(api.tickets.query.list, { search: "missing" }),
    ).toEqual({ items: [], hasMore: false, scanLimited: false });
    expect(
      await caller.query(api.tickets.query.listPendingApproval, {}),
    ).toEqual({ items: [], total: 0, scanLimited: false });
  });
});

describe("tickets.query.listPendingApproval", () => {
  it("lists open tickets awaiting approval with an exact total", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, (_, otherUserId) => [
      { number: 1, actions: ["pending_approval"] },
      { number: 2, actions: ["completed", "pending"] },
      { number: 3, status: "closed", actions: ["pending_approval"] },
      { number: 4, deleted: true, actions: ["pending_approval"] },
      { number: 5, lifecycleOnly: true, actions: ["pending_approval"] },
      { number: 6, userId: otherUserId, actions: ["pending_approval"] },
      { number: 7, actions: ["pending_approval", "pending_approval"] },
      { number: 8 },
      { number: 9, actions: ["rejected", "pending_approval"] },
    ]);
    const caller = await asUser(t, userId);

    const first = await caller.query(api.tickets.query.listPendingApproval, {
      limit: 2,
    });
    expect(numbers(first.items)).toEqual([9, 7]);
    expect(first.total).toBe(3);
    expect(first.items.map((item) => item.pendingActions.length)).toEqual([
      1, 2,
    ]);
    expect(
      first.items.every((item) =>
        item.pendingActions.every(
          (action) => action.status === "pending_approval",
        ),
      ),
    ).toBe(true);

    const second = await caller.query(api.tickets.query.listPendingApproval, {
      limit: 2,
      offset: 2,
    });
    expect(numbers(second.items)).toEqual([1]);
    expect(second.total).toBe(3);
  });

  it("applies repository, type and search filters", async () => {
    const t = convexTest(schema, modules);
    const userId = await seed(t, () => [
      { number: 21, actions: ["pending_approval"] },
      {
        number: 22,
        githubRepo: "owner/other",
        actions: ["pending_approval"],
      },
      {
        number: 23,
        githubRepo: "owner/other",
        status: "closed",
        actions: ["pending_approval"],
      },
      {
        number: 24,
        ticketType: "discussion",
        actions: ["pending_approval"],
      },
    ]);
    const caller = await asUser(t, userId);
    const pending = async (
      args: (typeof api.tickets.query.listPendingApproval)["_args"],
    ) => {
      const result = await caller.query(
        api.tickets.query.listPendingApproval,
        args,
      );
      expect(result.total).toBe(result.items.length);
      return numbers(result.items);
    };

    expect(await pending({})).toEqual([24, 22, 21]);
    expect(await pending({ githubRepo: "owner/other" })).toEqual([22]);
    expect(await pending({ ticketType: "discussion" })).toEqual([24]);
    expect(await pending({ search: "ticket 21" })).toEqual([21]);
  });
});
