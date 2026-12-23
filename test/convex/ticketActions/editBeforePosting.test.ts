import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Doc } from "../../../convex/_generated/dataModel";
import * as helpers from "../../../convex/github/helpers";
import * as repositoryIdentity from "../../../convex/github/repositoryIdentity";
import { asUser } from "../../helpers/auth";
import { createTicketFixture, ORIGINAL } from "../ticketFixture";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(
    repositoryIdentity,
    "resolveVerifiedRepositoryAccess",
  ).mockResolvedValue({
    owner: "owner",
    repo: "repo",
    token: "token",
  } as never);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A waiting draft whose issue on GitHub differs from the stored one. */
async function draft(
  status: Doc<"ticketActions">["status"],
  live: { body?: string; state?: string },
) {
  const f = await createTicketFixture();
  await f.t.run(async (ctx) => {
    const repository = (await ctx.db.get(f.repositoryId))!;
    await ctx.db.patch(f.repositoryId, {
      settings: { ...repository.settings, requireApproval: false },
    });
    await ctx.db.patch(f.answerId, {
      status,
      ...(status === "approved"
        ? { autoExecutionRecoveryExpiresAt: Date.now() + 60 * 60_000 }
        : {}),
    });
  });
  vi.spyOn(helpers, "getIssue").mockResolvedValue({
    ...ORIGINAL,
    state: "open",
    ...live,
  } as never);
  const post = vi.spyOn(helpers, "addIssueComment").mockResolvedValue(1);
  const action = async () => (await f.t.run((ctx) => ctx.db.get(f.answerId)))!;
  const execute = () =>
    f.t.action(internal.tickets.internalAction.executeAutoApprovedAction, {
      actionId: f.answerId,
    });
  const approve = async () =>
    (await asUser(f.t as ReturnType<typeof convexTest>, f.userId)).action(
      api.ticketActions.action.approve,
      { actionId: f.answerId },
    );
  return { ...f, post, action, execute, approve };
}

it("retries an automatic reply until the edit's webhook arrives", async () => {
  const f = await draft("approved", { body: "Edited" });
  await f.execute();
  expect(f.post).not.toHaveBeenCalled();
  expect((await f.action()).status).toBe("approved");
  expect((await f.pendingJobs()).map((job) => job.name).join()).toContain(
    "executeAutoApprovedAction",
  );
});

it("ends an automatic reply to content already stored as changed", async () => {
  const f = await draft("approved", { body: "Edited" });
  await f.t.run((ctx) => ctx.db.patch(f.ticketId, { githubBody: "Edited" }));
  await f.execute();
  expect((await f.action()).status).toBe("failed");
});

it("keeps a draft waiting when its approval finds a newer edit", async () => {
  const f = await draft("pending_approval", { body: "Edited" });
  await expect(f.approve()).rejects.toMatchObject({
    data: { code: "ACTION_STALE" },
  });
  expect(f.post).not.toHaveBeenCalled();
  expect((await f.action()).status).toBe("pending_approval");
});

it.each(["approved", "pending_approval"] as const)(
  "ends a reply that is %s when the issue was closed",
  async (status) => {
    const f = await draft(status, { state: "closed" });
    await (status === "approved" ? f.execute() : f.approve()).catch(
      () => undefined,
    );
    expect((await f.action()).status).toBe("failed");
  },
);
