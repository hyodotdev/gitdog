import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Doc } from "../../../convex/_generated/dataModel";
import * as helpers from "../../../convex/github/helpers";
import * as repositoryIdentity from "../../../convex/github/repositoryIdentity";
import { asUser } from "../../helpers/auth";
import {
  closeAndReopen,
  createTicketFixture,
  ORIGINAL,
} from "../ticketFixture";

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
  "ends a reply that is %s when the issue was closed, until it reopens",
  async (status) => {
    const f = await draft(status, { state: "closed" });
    await (status === "approved" ? f.execute() : f.approve()).catch(
      () => undefined,
    );
    expect((await f.action()).status).toBe("failed");
    expect(await closeAndReopen(f)).toHaveLength(1);
  },
);

it.each(["approved", "pending_approval"] as const)(
  "keeps a claimed reply that was %s while GitHub's state is checked",
  async (status) => {
    const f = await draft(status, {});
    vi.mocked(
      repositoryIdentity.resolveVerifiedRepositoryAccess,
    ).mockImplementation(async () => {
      if ((await f.action()).executionClaimedAt !== undefined)
        await f.t.run((ctx) =>
          ctx.db.patch(f.ticketId, {
            status: "closed",
            githubStateAttestationPending: true,
          }),
        );
      return { owner: "owner", repo: "repo", token: "token" } as never;
    });
    await (status === "approved" ? f.execute() : f.approve()).catch(
      () => undefined,
    );
    expect(f.post).not.toHaveBeenCalled();
    expect(await f.action()).toMatchObject({ status: "approved" });
    expect((await f.pendingJobs()).map((job) => job.name).join()).toContain(
      "reconcileClaimedExecution",
    );
  },
);

describe("an edit whose webhook never arrives", () => {
  const checkGitHub = async (f: Awaited<ReturnType<typeof draft>>) => {
    const { aiInputVersion } = (await f.t.run((ctx) =>
      ctx.db.get(f.ticketId),
    ))!;
    await f.t.mutation(
      internal.ticketActions.internalMutation.checkOutdatedTicket,
      {
        ticketId: f.ticketId,
        expectedAiInputVersion: aiInputVersion,
      },
    );
    return await f.t.run((ctx) =>
      ctx.db.query("ticketStateAttestationJobs").first(),
    );
  };
  const scheduledChecks = async (f: Awaited<ReturnType<typeof draft>>) =>
    (await f.pendingJobs()).filter((job) =>
      job.name.endsWith("checkOutdatedTicket"),
    );

  it.each(["approved", "pending_approval"] as const)(
    "is read from GitHub when a reply that is %s finds it",
    async (status) => {
      const f = await draft(status, { body: "Edited" });
      vi.mocked(
        repositoryIdentity.resolveVerifiedRepositoryAccess,
      ).mockResolvedValue({
        installation: { installationId: 123 },
        githubRepositoryId: 456,
        owner: "owner",
        repo: "repo",
        token: "token",
      } as never);
      vi.mocked(helpers.getIssue).mockResolvedValue({
        title: ORIGINAL.title,
        body: "Edited",
        state: "open",
        html_url: "",
        updatedAt: "2026-12-01T00:00:00Z",
      });
      await (status === "approved" ? f.execute() : f.approve()).catch(
        () => undefined,
      );
      // A webhook that is only late comes first.
      const [scheduled] = await scheduledChecks(f);
      expect(scheduled.scheduledTime).toBeGreaterThanOrEqual(
        Date.now() + 60_000,
      );
      expect(scheduled.args).toEqual([
        { ticketId: f.ticketId, expectedAiInputVersion: 1 },
      ]);

      const job = (await checkGitHub(f))!;
      await f.t.action(internal.github.action.reconcileTicketWebhookState, {
        jobId: job._id,
        expectedGeneration: job.generation,
      });
      expect(await f.t.run((ctx) => ctx.db.get(f.ticketId))).toMatchObject({
        githubBody: "Edited",
        aiInputVersion: 2,
        githubInitialProcessingPending: true,
      });
      expect((await f.action()).status).toBe("failed");
      expect(f.post).not.toHaveBeenCalled();
    },
  );

  it("is not looked for when the stored text matches GitHub", async () => {
    for (const status of ["approved", "pending_approval"] as const) {
      const f = await draft(status, { body: "Edited" });
      await f.t.run((ctx) =>
        ctx.db.patch(f.ticketId, { githubBody: "Edited", aiInputVersion: 2 }),
      );
      await (status === "approved" ? f.execute() : f.approve()).catch(
        () => undefined,
      );
      expect(await scheduledChecks(f)).toEqual([]);
    }
  });

  it("is not looked for once the webhook arrived", async () => {
    const f = await draft("pending_approval", { body: "Edited" });
    await f.t.run((ctx) => ctx.db.patch(f.ticketId, { aiInputVersion: 2 }));
    await f.t.mutation(
      internal.ticketActions.internalMutation.checkOutdatedTicket,
      {
        ticketId: f.ticketId,
        expectedAiInputVersion: 1,
      },
    );
    expect(
      await f.t.run((ctx) =>
        ctx.db.query("ticketStateAttestationJobs").collect(),
      ),
    ).toEqual([]);
  });
});

describe("a format write", () => {
  it.each([
    ["approved", { githubBody: "Newer edit" }],
    ["approved", { status: "closed" }],
    ["approved", { deletedAt: 1 }],
    ["pending_approval", { githubBody: "Newer edit" }],
    ["pending_approval", { status: "closed" }],
    ["pending_approval", { deletedAt: 1 }],
  ] as const)(
    "that is %s stops when the ticket changes after the claim: %o",
    async (status, change) => {
      const f = await draft(status, {});
      const write = vi.spyOn(helpers, "updateIssue").mockResolvedValue();
      await f.t.run((ctx) =>
        ctx.db.patch(f.answerId, {
          actionType: "format",
          proposedChanges: {
            originalTitle: ORIGINAL.title,
            originalBody: ORIGINAL.body,
            suggestedTitle: "Formatted title",
            suggestedBody: "Formatted body",
          },
        }),
      );
      const access = vi.mocked(
        repositoryIdentity.resolveVerifiedRepositoryAccess,
      );
      access.mockImplementation(async () => {
        const action = await f.action();
        if (action.executionClaimedAt !== undefined)
          await f.t.run((ctx) => ctx.db.patch(f.ticketId, change));
        return { owner: "owner", repo: "repo", token: "token" } as never;
      });
      await (status === "approved" ? f.execute() : f.approve());
      expect(write).not.toHaveBeenCalled();
      expect((await f.action()).status).toBe("failed");
    },
  );
});
