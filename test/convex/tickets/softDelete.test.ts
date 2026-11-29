import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/tickets/mutation.ts": () =>
    import("../../../convex/tickets/mutation"),
};

describe("ticket soft delete and restore", () => {
  it("refuses with codes the web app can translate", async () => {
    const t = convexTest(schema, modules);
    const { ownerId, otherId, ticketId } = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert("users", {});
      const otherId = await ctx.db.insert("users", {});
      const ticketId = await ctx.db.insert("tickets", {
        userId: ownerId,
        githubRepo: "owner/repo",
        ticketType: "issue",
        githubNumber: 1,
        githubTitle: "Issue",
        aiInputVersion: 1,
        status: "open",
        createdAt: Date.now(),
      });
      return { ownerId, otherId, ticketId };
    });
    const owner = await asUser(t, ownerId);
    const other = await asUser(t, otherId);

    await expect(
      t.mutation(api.tickets.mutation.softDelete, { id: ticketId }),
    ).rejects.toMatchObject({
      data: { code: "UNAUTHORIZED", message: "Not authenticated" },
    });
    await expect(
      other.mutation(api.tickets.mutation.softDelete, { id: ticketId }),
    ).rejects.toMatchObject({
      data: {
        code: "FORBIDDEN",
        message: "Not authorized to delete this ticket",
      },
    });
    await expect(
      owner.mutation(api.tickets.mutation.restore, { id: ticketId }),
    ).rejects.toMatchObject({
      data: { code: "BAD_REQUEST", message: "Ticket is not deleted" },
    });
    await owner.mutation(api.tickets.mutation.softDelete, { id: ticketId });
    await expect(
      owner.mutation(api.tickets.mutation.softDelete, { id: ticketId }),
    ).rejects.toMatchObject({
      data: { code: "BAD_REQUEST", message: "Ticket already deleted" },
    });
    await owner.mutation(api.tickets.mutation.restore, { id: ticketId });
  });
});
