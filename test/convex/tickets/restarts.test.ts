import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Doc, Id } from "../../../convex/_generated/dataModel";
import * as helpers from "../../../convex/github/helpers";
import * as repositoryIdentity from "../../../convex/github/repositoryIdentity";
import { asUser } from "../../helpers/auth";
import { createTicketFixture, ORIGINAL } from "../ticketFixture";

const PAUSED_USER = 999;
const TARGET = {
  installationId: 123,
  githubRepositoryId: 456,
  repositoryFullName: "owner/repo",
  githubNumber: 42,
  ticketType: "issue" as const,
};
const tickets = internal.tickets.internalMutation;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockAccess() {
  vi.spyOn(
    repositoryIdentity,
    "resolveVerifiedRepositoryAccess",
  ).mockResolvedValue({
    installation: { installationId: 123 },
    githubRepositoryId: 456,
    owner: "owner",
    repo: "repo",
    token: "token",
  } as never);
}

async function fixture() {
  const f = await createTicketFixture();
  const addAction = (fields: Partial<Doc<"ticketActions">>) =>
    f.t.run((ctx) =>
      ctx.db.insert("ticketActions", {
        ticketId: f.ticketId,
        actionType: "answer",
        chatHistory: [],
        proposalVersion: 0,
        status: "pending",
        createdAt: Date.now(),
        ...fields,
      }),
    );
  const ticket = async () => (await f.t.run((ctx) => ctx.db.get(f.ticketId)))!;
  const setTicket = (fields: Partial<Doc<"tickets">>) =>
    f.t.run((ctx) => ctx.db.patch(f.ticketId, fields));
  const setAnswer = (fields: Partial<Doc<"ticketActions">>) =>
    f.t.run((ctx) => ctx.db.patch(f.answerId, fields));
  const actions = () =>
    f.t.run((ctx) => ctx.db.query("ticketActions").collect());
  const pending = async () =>
    (await actions()).filter((action) => action.status === "pending");
  const jobs = async (name: string) =>
    (await f.pendingJobs()).filter((job) => job.name.endsWith(name));
  const checks = () =>
    f.t.run((ctx) => ctx.db.query("ticketStateAttestationJobs").collect());
  let revision = 1_000;
  const setState = (state: "closed" | "reopened", at = (revision += 1_000)) =>
    f.t.mutation(
      state === "closed"
        ? tickets.closeByGithubNumber
        : tickets.reopenByGithubNumber,
      { ...TARGET, githubStateUpdatedAt: at },
    );
  const passTime = () => vi.setSystemTime(Date.now() + 60_000);
  /** Close and reopen in one GitHub second, which only GitHub can settle. */
  const flip = async () => {
    const at = (revision += 1_000);
    await setState("closed", at);
    await setState("reopened", at);
  };
  const settleCheck = async (
    live: { githubState?: "open" | "closed"; githubBody?: string } = {},
  ) => {
    const [job] = await checks();
    const { githubTitle, githubBody } = await ticket();
    await f.t.mutation(tickets.applyTicketStateAttestation, {
      jobId: job._id,
      expectedGeneration: job.generation,
      githubState: "open",
      githubStateUpdatedAt: revision,
      githubStateAttestedAt: Date.now(),
      githubTitle,
      githubBody,
      ...live,
    });
  };
  const edit = (body: string, fields: { githubUserId?: number } = {}) =>
    f.t.mutation(tickets.createFromGithubIssue, {
      installationId: 123,
      githubRepositoryId: 456,
      repositoryFullName: "owner/repo",
      issueNumber: 42,
      issueTitle: ORIGINAL.title,
      issueBody: body,
      issueUrl: "https://github.com/owner/repo/issues/42",
      action: "edited",
      githubState: "open",
      githubStateUpdatedAt: (revision += 1_000),
      authorAssociation: "NONE",
      ...fields,
    });
  const pauseUser = () =>
    f.t.run((ctx) =>
      ctx.db.insert("assistantTriggers", {
        repositoryId: f.repositoryId,
        githubUserId: PAUSED_USER,
        source: "issue",
        outcome: "paused",
        createdAt: Date.now(),
      }),
    );
  /** What a run does when it finds its ticket closed or deleted. */
  const endRun = (actionId = f.answerId, errorMessage = "Ticket closed") =>
    f.t.mutation(internal.ticketActions.internalMutation.failPendingAction, {
      actionId,
      expectedProposalVersion: 0,
      errorMessage,
    });
  const complete = (actionId = f.answerId) =>
    f.t.mutation(internal.ticketActions.internalMutation.completeWithResults, {
      actionId,
      proposedChanges: {
        originalTitle: ORIGINAL.title,
        originalBody: ORIGINAL.body,
        suggestedResponse: "Grounded response",
        groundedIndexVersion: 7,
      },
      requireApproval: true,
    });
  const reconcile = async () => {
    const [job] = await checks();
    await f.t.action(internal.github.action.reconcileTicketWebhookState, {
      jobId: job._id,
      expectedGeneration: job.generation,
    });
  };
  /** A started run claims the ticket and creates its own action. */
  const startRun = async (jobId: Id<"_scheduled_functions">) => {
    await f.t.run((ctx) => ctx.scheduler.cancel(jobId));
    await setTicket({ githubInitialProcessingPending: undefined });
  };
  const owner = async () =>
    asUser(f.t as ReturnType<typeof convexTest>, f.userId);
  const remove = async () =>
    (await owner()).mutation(api.tickets.mutation.softDelete, {
      id: f.ticketId,
    });
  const restore = async () =>
    (await owner()).mutation(api.tickets.mutation.restore, { id: f.ticketId });
  return {
    ...f,
    addAction,
    ticket,
    startRun,
    setAnswer,
    actions,
    pending,
    jobs,
    checks,
    passTime,
    setState,
    flip,
    settleCheck,
    edit,
    pauseUser,
    endRun,
    complete,
    reconcile,
    remove,
    restore,
  };
}

const visibleReasons = (actions: Doc<"ticketActions">[]) =>
  actions.map((action) => action.errorMessage).join();

describe("work that starts over without a counted request", () => {
  it.each([
    ["answer", { kind: "initial_ticket", stage: "answer" }],
    ["follow_up", { kind: "follow_up" }],
  ] as const)(
    "stops redoing the %s when a paused user keeps editing",
    async (actionType, target) => {
      const f = await fixture();
      await f.pauseUser();
      await f.setAnswer({
        actionType,
        status: "pending",
        sourceCommentId: 9,
        pendingGenerationTarget: {
          ...target,
          expectedAiInputVersion: 1,
          expectedIndexVersion: 7,
        },
      });
      let runs = 1;
      for (let edit = 1; edit <= 8; edit++) {
        await f.edit(`Edit ${edit}`, { githubUserId: PAUSED_USER });
        const [running] = await f.pending();
        if (!running) break;
        f.passTime();
        await f.t.mutation(
          internal._ai.chatBilling.replaceStalePendingGeneration,
          { ticketActionId: running._id },
        );
        runs += (await f.pending()).length;
      }
      expect(runs).toBe(4);
      expect(await f.pending()).toEqual([]);
      expect(visibleReasons(await f.actions())).toContain("too many changes");
    },
  );

  it("stops when checks keep reading edits before their webhook", async () => {
    const f = await fixture();
    await f.pauseUser();
    let runs = 0;
    for (let round = 1; round <= 8; round++) {
      f.passTime();
      await f.flip();
      await f.settleCheck({ githubBody: `Edit ${round}` });
      await f.edit(`Edit ${round}`, { githubUserId: PAUSED_USER });
      for (const job of await f.jobs("processNewTicket")) {
        runs += 1;
        await f.startRun(job._id);
      }
    }
    expect(runs).toBe(3);
    expect((await f.ticket()).githubBody).toBe("Edit 8");
    const actions = await f.actions();
    expect(actions.every((action) => action.status === "failed")).toBe(true);
    expect(
      actions.filter((action) =>
        action.errorMessage?.includes("too many changes"),
      ),
    ).toHaveLength(1);
  });

  it("shares one limit between the tickets of a repository", async () => {
    const f = await fixture();
    for (let restart = 0; restart < 10; restart++)
      await f.t.run((ctx) =>
        ctx.db.insert("assistantTriggers", {
          repositoryId: f.repositoryId,
          githubUserId: 0,
          source: "restart",
          outcome: "accepted",
          createdAt: Date.now(),
        }),
      );
    await f.flip();
    await f.settleCheck({ githubBody: "Edited" });
    expect((await f.ticket()).githubBody).toBe("Edited");
    expect(await f.jobs("processNewTicket")).toEqual([]);
    expect(visibleReasons(await f.actions())).toContain("too many changes");
  });

  it("starts over again a day later", async () => {
    const f = await fixture();
    for (let round = 0; round < 4; round++) {
      await f.flip();
      await f.settleCheck({ githubBody: `Edit ${round}` });
      for (const job of await f.jobs("processNewTicket"))
        await f.startRun(job._id);
    }
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000 + 1);
    await f.flip();
    await f.settleCheck({ githubBody: "Next day" });
    expect(await f.jobs("processNewTicket")).toHaveLength(1);
  });

  it("counts an edit once when it restarts an answer and a question", async () => {
    const f = await fixture();
    for (let round = 1; round <= 3; round++) {
      await f.addAction({ actionType: "follow_up", sourceCommentId: round });
      await f.flip();
      await f.settleCheck({ githubBody: `Edit ${round}` });
      const jobs = await f.jobs("processNewTicket");
      expect(jobs).toHaveLength(1);
      await f.startRun(jobs[0]._id);
      expect(await f.pending()).toHaveLength(1);
    }
  });

  it("does not count a run that an accepted edit already started", async () => {
    const f = await fixture();
    for (let round = 0; round < 6; round++) {
      await f.edit(`Edit ${round}`);
      await f.flip();
      await f.settleCheck({ githubBody: `Newer edit ${round}` });
      const jobs = await f.jobs("processNewTicket");
      expect(jobs).toHaveLength(1);
      await f.startRun(jobs[0]._id);
    }
  });

  it("keeps running work when the issue only flips", async () => {
    const f = await fixture();
    await f.setAnswer({ status: "pending" });
    await f.addAction({ actionType: "follow_up", sourceCommentId: 9 });
    for (let round = 0; round < 8; round++) {
      await f.flip();
      await f.settleCheck();
    }
    expect(await f.pending()).toHaveLength(2);
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });
});

describe("a first answer cut short", () => {
  const cutShort = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await f.setAnswer({ status: "pending" });
    await f.setState("closed");
    await f.endRun();
  };

  it("starts again once the issue reopens", async () => {
    const f = await fixture();
    await cutShort(f);
    expect(await f.jobs("processNewTicket")).toEqual([]);
    await f.setState("reopened");
    await f.setState("reopened");
    const jobs = await f.jobs("processNewTicket");
    expect(jobs).toHaveLength(1);
    await f.startRun(jobs[0]._id);
    await f.setState("closed");
    await f.setState("reopened");
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });

  it.each<[string, Partial<Doc<"ticketActions">>]>([
    ["is still running", { status: "pending" }],
    ["waits for approval", {}],
    ["was posted", { status: "completed" }],
    ["was rejected", { status: "rejected" }],
    ["failed for another reason", { status: "failed", errorMessage: "Quota" }],
  ])("does not start again when it %s", async (_, answer) => {
    const f = await fixture();
    await f.setAnswer(answer);
    await f.setState("closed");
    await f.setState("reopened");
    await f.remove();
    await f.restore();
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });

  it("does not start again beside its own answer when the format fails", async () => {
    const f = await fixture();
    await f.setAnswer({ status: "pending" });
    const formatId = await f.addAction({
      actionType: "format",
      status: "pending_approval",
    });
    await f.setState("closed");
    await f.t.mutation(
      internal.ticketActions.internalMutation.failExecutionAttempt,
      {
        actionId: formatId,
        mode: "manual_approval",
        errorMessage: "Ticket is closed",
        ticketClosed: true,
      },
    );
    await f.setState("reopened");
    expect(await f.jobs("processNewTicket")).toEqual([]);
    await f.setState("closed");
    await f.endRun();
    await f.setState("reopened");
    expect(await f.jobs("processNewTicket")).toHaveLength(1);
  });

  it("does not start again when it may already be posted", async () => {
    const f = await fixture();
    await f.setAnswer({ status: "approved", executionClaimedAt: 1 });
    await f.setState("closed");
    await f.t.mutation(
      internal.ticketActions.internalMutation.failExecutionAttempt,
      {
        actionId: f.answerId,
        mode: "auto_approved",
        claimedAt: 1,
        errorMessage: "Unverified",
      },
    );
    await f.setState("reopened");
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });

  it("stops starting again when the issue keeps closing", async () => {
    const f = await fixture();
    await cutShort(f);
    let runs = 0;
    for (let round = 0; round < 6; round++) {
      await f.setState("reopened");
      for (const job of await f.jobs("processNewTicket")) {
        runs += 1;
        await f.startRun(job._id);
        const actionId = await f.addAction({});
        await f.setState("closed");
        await f.endRun(actionId);
      }
    }
    expect(runs).toBe(3);
    expect(visibleReasons(await f.actions())).toContain("too many changes");
  });

  it("counts one closure once, however much it ended", async () => {
    const f = await fixture();
    for (let round = 0; round < 3; round++) {
      const running = [
        await f.addAction({}),
        await f.addAction({ actionType: "follow_up" }),
        await f.addAction({ actionType: "follow_up" }),
      ];
      await f.setState("closed");
      for (const actionId of running) {
        await f.endRun(actionId);
        f.passTime();
      }
      await f.setState("reopened");
      const jobs = await f.jobs("processNewTicket");
      expect(jobs).toHaveLength(1);
      await f.startRun(jobs[0]._id);
    }
  });

  it("starts again on a busy ticket with failed runs", async () => {
    const f = await fixture();
    for (let run = 0; run < 100; run++)
      await f.addAction({
        status: "failed",
        errorMessage: "Provider error",
        completedAt: run,
      });
    await cutShort(f);
    await f.setState("reopened");
    expect(await f.jobs("processNewTicket")).toHaveLength(1);
  });

  it("starts again for the owner, once, however often it was cut short", async () => {
    const f = await fixture();
    for (let round = 0; round < 5; round++) {
      const actionId = await f.addAction({});
      await f.remove();
      await f.endRun(actionId);
      await f.restore();
      const jobs = await f.jobs("processNewTicket");
      expect(jobs).toHaveLength(1);
      await f.startRun(jobs[0]._id);
      await f.remove();
      await f.restore();
      expect(await f.jobs("processNewTicket")).toEqual([]);
    }
  });

  it("answers the text a restored ticket got while it was deleted", async () => {
    const f = await fixture();
    await f.remove();
    await f.edit("Edited");
    expect(await f.pendingJobs()).toEqual([]);
    await f.restore();
    expect(await f.jobs("processNewTicket")).toMatchObject([
      { args: [{ issueBody: "Edited" }] },
    ]);
  });
});

describe("a check of GitHub's state", () => {
  it("keeps a question asked while it runs", async () => {
    const f = await fixture();
    await f.flip();
    const actionId = await f.t.mutation(
      internal.ticketActions.internalMutation.createFollowUp,
      {
        ticketId: f.ticketId,
        commentId: 9,
        requestedByUserId: f.userId,
        commentBody: "@gitdogai why?",
        commentAuthor: "someone",
      },
    );
    expect(actionId).not.toBeNull();
    await f.settleCheck();
    expect(await f.pending()).toMatchObject([{ _id: actionId }]);
    // The run waits for the check instead of meeting it.
    const [run] = await f.jobs("processFollowUp");
    expect(run.scheduledTime).toBeGreaterThan(Date.now() + 10_000);
  });

  it.each(["answer", "follow_up"] as const)(
    "stores the %s that finishes while it runs",
    async (actionType) => {
      const f = await fixture();
      await f.setAnswer({ actionType, status: "pending" });
      await f.flip();
      expect((await f.ticket()).status).toBe("closed");
      await f.complete();
      const action = (await f.actions())[0];
      expect(action.status).toBe("pending_approval");
      await f.settleCheck();
      expect((await f.actions())[0].status).toBe("pending_approval");
    },
  );

  it("answers an edit accepted while it runs, once the issue reopens", async () => {
    const f = await fixture();
    await f.flip();
    await f.setState("closed");
    await f.t.mutation(tickets.createFromGithubIssue, {
      installationId: 123,
      githubRepositoryId: 456,
      repositoryFullName: "owner/repo",
      issueNumber: 42,
      issueTitle: ORIGINAL.title,
      issueBody: "Edited",
      issueUrl: "https://github.com/owner/repo/issues/42",
      action: "edited",
      githubState: "closed",
      githubStateUpdatedAt: 5_000,
    });
    await f.settleCheck({ githubState: "closed" });
    expect(await f.jobs("processNewTicket")).toEqual([]);
    await f.setState("reopened", 9_000);
    expect(await f.jobs("processNewTicket")).toMatchObject([
      { args: [{ issueBody: "Edited" }] },
    ]);
  });

  it("follows its repository to a new installation", async () => {
    const f = await fixture();
    await f.flip();
    const [job] = await f.checks();
    await f.t.run(async (ctx) => {
      const { _id, _creationTime, ...installation } = (await ctx.db
        .query("githubInstallations")
        .first())!;
      void _id;
      void _creationTime;
      await ctx.db.insert("githubInstallations", {
        ...installation,
        installationId: 124,
      });
      await ctx.db.patch(f.repositoryId, { installationId: 124 });
    });
    await f.reconcile();
    expect(await f.checks()).toMatchObject([
      { _id: job._id, installationId: 124 },
    ]);
    await f.settleCheck();
    expect(await f.checks()).toEqual([]);
    expect((await f.ticket()).githubStateAttestationPending).toBeUndefined();
  });

  it("slows down on a paused repository and hurries once it is resumed", async () => {
    const f = await fixture();
    await f.flip();
    const toggle = async (isActive: boolean) =>
      (await asUser(f.t as ReturnType<typeof convexTest>, f.userId)).mutation(
        api.repositories.mutation.toggleActive,
        { repositoryId: f.repositoryId, isActive },
      );
    await toggle(false);
    const start = Date.now();
    let attempts = 0;
    while (Date.now() < start + 24 * 60 * 60_000) {
      await f.reconcile();
      attempts += 1;
      const [next] = await f.jobs("reconcileTicketWebhookState");
      expect(next.scheduledTime - Date.now()).toBeLessThan(61 * 60_000);
      vi.setSystemTime(next.scheduledTime);
    }
    expect(attempts).toBeLessThan(40);
    await toggle(true);
    const [next] = await f.jobs("reconcileTicketWebhookState");
    expect(next.scheduledTime).toBeLessThanOrEqual(Date.now());
    expect((await f.checks())[0].retryCount).toBe(0);
  });

  it("leaves the issue open when a newer event overtakes its last read", async () => {
    const f = await fixture();
    await f.flip();
    const [job] = await f.checks();
    await f.t.run((ctx) => ctx.db.patch(job._id, { retryCount: 6 }));
    mockAccess();
    vi.spyOn(helpers, "getIssue").mockImplementation(async () => {
      await f.edit("Edited");
      throw new helpers.GitHubRefusalError("Not Found", true);
    });
    await f.reconcile();
    expect(await f.ticket()).toMatchObject({
      status: "open",
      githubBody: "Edited",
    });
    const [newer] = await f.checks();
    expect(newer.generation).toBeGreaterThan(job.generation);
  });

  it("ends when its repository is gone", async () => {
    const f = await fixture();
    await f.flip();
    const [job] = await f.checks();
    await f.t.run((ctx) => ctx.db.delete(f.repositoryId));
    await f.t.action(internal.github.action.reconcileTicketWebhookState, {
      jobId: job._id,
      expectedGeneration: job.generation,
    });
    expect(await f.checks()).toEqual([]);
  });

  it("closes the ticket when GitHub no longer has the issue", async () => {
    const f = await fixture();
    await f.flip();
    const [job] = await f.checks();
    // The last of the quick retries; a new issue can be missing for a moment.
    await f.t.run((ctx) => ctx.db.patch(job._id, { retryCount: 6 }));
    mockAccess();
    vi.spyOn(helpers, "getIssue").mockRejectedValue(
      new helpers.GitHubRefusalError("Not Found", true),
    );
    await f.t.action(internal.github.action.reconcileTicketWebhookState, {
      jobId: job._id,
      expectedGeneration: job.generation,
    });
    expect(await f.checks()).toEqual([]);
    const ticket = await f.ticket();
    expect(ticket.status).toBe("closed");
    expect(ticket.githubStateAttestationPending).toBeUndefined();
  });

  it("is removed when the owner disconnects the repository", async () => {
    const f = await fixture();
    await f.flip();
    const [job] = await f.checks();
    // Another repository's check stays.
    const other = await f.t.run(async (ctx) => {
      const { _id, _creationTime, ...fields } = job;
      void _id;
      void _creationTime;
      await ctx.db.patch(f.repositoryId, {
        isActive: false,
        disconnectCleanupPending: true,
        disconnectCleanupPhase: "tickets",
      });
      return await ctx.db.insert("ticketStateAttestationJobs", {
        ...fields,
        githubRepositoryId: 789,
      });
    });
    for (let page = 0; page < 4; page++)
      await f.t.mutation(
        internal.repositories.mutation.continueRepositoryDisconnectCleanup,
        { repositoryId: f.repositoryId },
      );
    expect((await f.checks()).map((check) => check._id)).toEqual([other]);
  });
});
