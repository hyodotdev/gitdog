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
  const settleCheck = async () => {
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
    remove,
    restore,
  };
}

describe("work that starts over without a counted request", () => {
  it.each([
    ["answer", { kind: "initial_ticket", stage: "answer" }],
    ["follow_up", { kind: "follow_up" }],
  ] as const)(
    "stops redoing the %s when a paused user keeps editing",
    async (actionType, target) => {
      const f = await fixture();
      await f.t.run((ctx) =>
        ctx.db.insert("assistantTriggers", {
          repositoryId: f.repositoryId,
          githubUserId: PAUSED_USER,
          source: "issue",
          outcome: "paused",
          createdAt: Date.now(),
        }),
      );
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
        await f.t.mutation(tickets.createFromGithubIssue, {
          installationId: 123,
          githubRepositoryId: 456,
          repositoryFullName: "owner/repo",
          issueNumber: 42,
          issueTitle: ORIGINAL.title,
          issueBody: `Edit ${edit}`,
          issueUrl: "https://github.com/owner/repo/issues/42",
          action: "edited",
          githubState: "open",
          githubStateUpdatedAt: 1_000 * edit,
          githubUserId: PAUSED_USER,
          authorAssociation: "NONE",
        });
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
    },
  );

  it("stops resuming the answer when the issue keeps flipping", async () => {
    const f = await fixture();
    await f.setAnswer({ status: "pending" });
    let resumed = 0;
    for (let round = 0; round < 8; round++) {
      f.passTime();
      await f.flip();
      await f.settleCheck();
      const jobs = await f.jobs("processNewTicket");
      if (jobs.length === 0) break;
      resumed += jobs.length;
      await f.startRun(jobs[0]._id);
      await f.addAction({});
    }
    expect(resumed).toBe(3);
  });

  it("counts work that ended together once", async () => {
    const f = await fixture();
    for (let round = 0; round < 2; round++) {
      for (const actionType of ["format", "answer", "follow_up"] as const)
        await f.addAction({ actionType });
      f.passTime();
      await f.flip();
      await f.settleCheck();
      const jobs = await f.jobs("processNewTicket");
      expect(jobs).toHaveLength(1);
      await f.startRun(jobs[0]._id);
    }
  });

  it("does not count answers that a counted edit ended", async () => {
    const f = await fixture();
    for (let edit = 0; edit < 5; edit++)
      await f.addAction({
        status: "failed",
        errorMessage: "Superseded by newer ticket content",
      });
    await f.setAnswer({ status: "pending" });
    await f.flip();
    await f.settleCheck();
    expect(await f.jobs("processNewTicket")).toHaveLength(1);
  });
});

describe("a first answer cut short", () => {
  const CLOSED = "Ticket closed before AI generation completed";

  it.each([CLOSED, "Ticket is no longer open"])(
    "starts again once the issue reopens (%s)",
    async (errorMessage) => {
      const f = await fixture();
      await f.setAnswer({ status: "failed", errorMessage });
      await f.setState("closed");
      expect(await f.jobs("processNewTicket")).toEqual([]);
      await f.setState("reopened");
      await f.setState("reopened");
      expect(await f.jobs("processNewTicket")).toHaveLength(1);
    },
  );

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

  it("stops starting again when the issue keeps closing", async () => {
    const f = await fixture();
    await f.setAnswer({ status: "failed", errorMessage: CLOSED });
    for (const completedAt of [1, 2])
      await f.addAction({
        status: "failed",
        errorMessage: CLOSED,
        completedAt,
      });
    await f.setState("closed");
    await f.setState("reopened");
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });

  it("starts again, once, when the owner restores the ticket", async () => {
    const f = await fixture();
    await f.setAnswer({
      status: "failed",
      errorMessage: "Ticket was deleted",
    });
    for (let round = 0; round < 2; round++) {
      await f.remove();
      await f.restore();
    }
    expect(await f.jobs("processNewTicket")).toHaveLength(1);
  });

  it("starts again for the owner even after many failures", async () => {
    const f = await fixture();
    for (let run = 0; run < 5; run++)
      await f.addAction({
        status: "failed",
        errorMessage: "Ticket was deleted",
        completedAt: run,
      });
    await f.remove();
    await f.restore();
    expect(await f.jobs("processNewTicket")).toHaveLength(1);
  });

  it("answers the text a restored ticket got while it was deleted", async () => {
    const f = await fixture();
    await f.remove();
    await f.t.mutation(tickets.createFromGithubIssue, {
      installationId: 123,
      githubRepositoryId: 456,
      repositoryFullName: "owner/repo",
      issueNumber: 42,
      issueTitle: "Edited",
      issueUrl: "https://github.com/owner/repo/issues/42",
      action: "edited",
      githubState: "open",
      githubStateUpdatedAt: 9_000,
    });
    expect(await f.pendingJobs()).toEqual([]);
    await f.restore();
    expect(await f.jobs("processNewTicket")).toMatchObject([
      { args: [{ issueTitle: "Edited" }] },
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
