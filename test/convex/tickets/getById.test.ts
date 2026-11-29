import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/tickets/query.ts": () =>
    import("../../../convex/tickets/query"),
};

describe("tickets getById", () => {
  it("treats a malformed or foreign-table ID from the URL as not found", async () => {
    const t = convexTest(schema, modules);
    const { userId, ticketId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", {});
      const ticketId = await ctx.db.insert("tickets", {
        userId,
        githubRepo: "owner/repo",
        ticketType: "issue",
        githubNumber: 1,
        githubTitle: "Issue",
        aiInputVersion: 1,
        status: "open",
        createdAt: Date.now(),
      });
      return { userId, ticketId };
    });
    const caller = await asUser(t, userId);

    for (const id of ["abc", "", userId]) {
      expect(await caller.query(api.tickets.query.getById, { id })).toBeNull();
    }
    expect(
      await caller.query(api.tickets.query.getById, { id: ticketId }),
    ).toMatchObject({ _id: ticketId, actions: [] });
  });
});
