import { describe, expect, it } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Doc } from "../../../convex/_generated/dataModel";
import {
  createRepositoryFixture,
  createTicketFixture,
  ORIGINAL,
} from "../ticketFixture";

type Status = Doc<"ticketActions">["status"];

async function fixture(ticketType: "issue" | "discussion" = "issue") {
  const f = await createTicketFixture(ticketType);
  let revision = 1_000;
  // "unknown" makes Gitdog ask GitHub for the state.
  const edit = (body: string, state: "open" | "closed" | "unknown" = "open") =>
    ticketType === "issue"
      ? f.t.mutation(internal.tickets.internalMutation.createFromGithubIssue, {
          installationId: 123,
          githubRepositoryId: 456,
          repositoryFullName: "owner/repo",
          issueNumber: 42,
          issueTitle: ORIGINAL.title,
          issueBody: body,
          issueUrl: "https://github.com/owner/repo/issues/42",
          action: "edited",
          githubState: state === "unknown" ? undefined : state,
          githubStateUpdatedAt:
            state === "unknown" ? undefined : (revision += 1_000),
        })
      : f.t.mutation(
          internal.tickets.internalMutation.createFromGithubDiscussion,
          {
            installationId: 123,
            githubRepositoryId: 456,
            repositoryFullName: "owner/repo",
            discussionNumber: 42,
            discussionTitle: ORIGINAL.title,
            discussionBody: body,
            discussionUrl: "https://github.com/owner/repo/discussions/42",
            action: "edited",
            githubState: state === "unknown" ? undefined : state,
            githubStateUpdatedAt:
              state === "unknown" ? undefined : (revision += 1_000),
          },
        );
  const mention = (commentId = 9) =>
    f.t.mutation(internal.ticketActions.internalMutation.createFollowUp, {
      ticketId: f.ticketId,
      commentId,
      requestedByUserId: f.userId,
      commentBody: "@gitdogai why?",
      commentAuthor: "someone",
    });
  const ticket = async () => (await f.t.run((ctx) => ctx.db.get(f.ticketId)))!;
  const actions = () =>
    f.t.run((ctx) => ctx.db.query("ticketActions").collect());
  const live = async () =>
    (await actions()).filter((action) =>
      ["pending", "pending_approval", "approved"].includes(action.status),
    );
  const jobs = async (name: string) =>
    (await f.pendingJobs()).filter((job) => job.name.endsWith(name));
  const addAction = (fields: Partial<Doc<"ticketActions">>) =>
    f.t.run((ctx) =>
      ctx.db.insert("ticketActions", {
        ticketId: f.ticketId,
        actionType: "answer",
        chatHistory: [],
        proposalVersion: 1,
        status: "pending",
        createdAt: Date.now(),
        ...fields,
      }),
    );
  return { ...f, edit, mention, ticket, actions, live, jobs, addAction };
}

describe("a content edit with a question still open", () => {
  it.each(["issue", "discussion"] as const)(
    "answers the question for the new %s content, once, however often it changes",
    async (ticketType) => {
      const f = await fixture(ticketType);
      const original = (await f.mention())!;
      for (const body of ["First edit", "Second edit", "Third edit"])
        await f.edit(body);

      const live = await f.live();
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        actionType: "follow_up",
        status: "pending",
        sourceCommentId: 9,
        requestedByUserId: f.userId,
        pendingGenerationTarget: {
          kind: "follow_up",
          expectedAiInputVersion: 4,
        },
      });
      const asked = (await f.actions()).find(({ _id }) => _id === original)!;
      expect(asked.status).toBe("failed");
      expect(live[0].chatHistory).toEqual(asked.chatHistory);
      expect(JSON.stringify(asked.chatHistory)).toContain("why?");
      expect(live[0]._id).not.toBe(original);
      // It waits for the edits to settle, like the ticket's own answer.
      const now = Date.now();
      const run = (await f.jobs("processFollowUp")).find(
        (job) => (job.args[0] as { actionId: string }).actionId === live[0]._id,
      );
      expect(run!.scheduledTime).toBeGreaterThan(now + 60_000);
      expect(await f.mention()).toBeNull();
    },
  );

  it.each<[Status, boolean]>([
    ["pending_approval", true],
    ["approved", true],
    ["completed", false],
    ["rejected", false],
    ["failed", false],
  ])("treats a follow-up that is %s as open: %s", async (status, open) => {
    const f = await fixture();
    const actionId = (await f.mention())!;
    await f.t.run((ctx) => ctx.db.patch(actionId, { status }));
    await f.edit("Edited");
    expect(
      (await f.live()).filter((action) => action.actionType === "follow_up"),
    ).toHaveLength(open ? 1 : 0);
  });

  it("does not repeat a reply that is being posted", async () => {
    const f = await fixture();
    const actionId = (await f.mention())!;
    await f.t.run((ctx) =>
      ctx.db.patch(actionId, { status: "approved", executionClaimedAt: 1 }),
    );
    await f.edit("Edited");
    expect((await f.live()).map((action) => action._id)).toEqual([actionId]);
  });

  it("restarts only the newest of several open conversations per edit", async () => {
    const f = await fixture();
    for (const commentId of [1, 2, 3]) await f.mention(commentId);
    const waiting = (await f.mention(4))!;
    await f.t.run((ctx) =>
      ctx.db.patch(waiting, { status: "pending_approval" }),
    );
    for (const body of ["First edit", "Second edit"]) {
      const before = (await f.actions()).length;
      await f.edit(body);
      expect(await f.live()).toMatchObject([
        { status: "pending", sourceCommentId: 4 },
      ]);
      expect(await f.actions()).toHaveLength(before + 1);
    }
    // The others ended for good: a redelivered mention finds them.
    expect(await f.mention(1)).toBeNull();
  });

  it("drops the question when the ticket is closed", async () => {
    const f = await fixture();
    await f.mention();
    await f.edit("Edited", "closed");
    expect(await f.live()).toEqual([]);
  });

  it("keeps the owner's approval requirement on a changed reply", async () => {
    const f = await fixture();
    const actionId = (await f.mention())!;
    await f.t.run((ctx) =>
      ctx.db.patch(actionId, {
        status: "pending_approval",
        userFeedback: "Shorter",
      }),
    );
    await f.edit("Edited");
    expect((await f.live())[0]).toMatchObject({
      userFeedback: "Shorter",
      pendingGenerationTarget: { kind: "follow_up", forceApproval: true },
    });
  });

  it("keeps the question while GitHub's state is checked", async () => {
    const f = await fixture();
    await f.mention();
    await f.edit("Edited", "unknown");
    expect((await f.ticket()).githubStateAttestationPending).toBe(true);
    expect(await f.live()).toHaveLength(1);
    const [question] = await f.live();
    expect(question.pendingGenerationTarget?.expectedAiInputVersion).toBe(2);
  });
});

describe("a check of GitHub's state without a content change", () => {
  const flip = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const args = {
      installationId: 123,
      githubRepositoryId: 456,
      repositoryFullName: "owner/repo",
      githubNumber: 42,
      ticketType: "issue" as const,
      githubStateUpdatedAt: 9_000,
    };
    await f.t.mutation(
      internal.tickets.internalMutation.closeByGithubNumber,
      args,
    );
    await f.t.mutation(
      internal.tickets.internalMutation.reopenByGithubNumber,
      args,
    );
  };
  const attest = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const job = (await f.t.run((ctx) =>
      ctx.db.query("ticketStateAttestationJobs").first(),
    ))!;
    await f.t.mutation(
      internal.tickets.internalMutation.applyTicketStateAttestation,
      {
        jobId: job._id,
        expectedGeneration: job.generation,
        githubState: "open",
        githubStateUpdatedAt: 9_000,
        githubStateAttestedAt: Date.now(),
        githubTitle: ORIGINAL.title,
        githubBody: ORIGINAL.body,
      },
    );
  };

  it("keeps finished drafts and starts nothing, however often it happens", async () => {
    const f = await fixture();
    const question = await f.addAction({
      actionType: "follow_up",
      status: "approved",
      sourceCommentId: 9,
    });
    const drafts = [
      f.answerId,
      question,
      await f.addAction({ actionType: "format", status: "pending_approval" }),
    ];
    for (let round = 0; round < 3; round++) {
      await flip(f);
      expect((await f.ticket()).githubStateAttestationPending).toBe(true);
      // Nothing is posted meanwhile, and the draft is not lost over it.
      await expect(
        f.t.mutation(
          internal.ticketActions.internalMutation.claimForExecution,
          {
            actionId: f.answerId,
            mode: "manual_approval",
            expectedProposalVersion: 0,
          },
        ),
      ).rejects.toMatchObject({ data: { code: "TICKET_STATE_PENDING" } });
      await attest(f);
    }
    expect((await f.live()).map((action) => action._id)).toEqual(drafts);
    expect(await f.actions()).toHaveLength(drafts.length);
    for (const name of [
      "processNewTicket",
      "processFollowUp",
      "regenerateWithFeedback",
    ])
      expect(await f.jobs(name)).toEqual([]);
  });

  it("ends unfinished work once, without restarting the question", async () => {
    const f = await fixture();
    await f.mention();
    for (let round = 0; round < 3; round++) {
      await flip(f);
      await attest(f);
    }
    expect((await f.live()).map((action) => action._id)).toEqual([f.answerId]);
    expect(await f.actions()).toHaveLength(2);
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });

  it("resumes an unfinished answer but not a finished format", async () => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch(f.answerId, { status: "pending" }));
    await f.addAction({ actionType: "format", status: "pending_approval" });
    await flip(f);
    await attest(f);
    expect(await f.live()).toMatchObject([{ actionType: "format" }]);
    const [job] = await f.jobs("processNewTicket");
    expect(job.args[0]).toMatchObject({ expectedAiInputVersion: 1 });
    expect(
      (job.args[0] as { initialProcessingGeneration: number })
        .initialProcessingGeneration,
    ).toBeGreaterThan(1);
    expect(
      await f.t.query(internal.ticketActions.internalQuery.hasOpenFormat, {
        ticketId: f.ticketId,
      }),
    ).toBe(true);
  });
});

describe("an edit that lands while a reply is being posted", () => {
  const claimed = async (fields: Partial<Doc<"ticketActions">>) => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch(f.answerId, fields));
    const claim = await f.t.mutation(
      internal.ticketActions.internalMutation.claimForExecution,
      {
        actionId: f.answerId,
        mode: "manual_approval",
        expectedProposalVersion: 0,
      },
    );
    if (!claim.claimed) throw new Error(claim.reason);
    const check = () =>
      f.t.mutation(
        internal.ticketActions.internalMutation.checkClaimedResponseBeforeWrite,
        {
          actionId: f.answerId,
          expectedClaimedAt: claim.claimedAt,
          expectedProposalVersion: 0,
        },
      );
    return { ...f, check };
  };

  it("asks the question again for the new content", async () => {
    const f = await claimed({ actionType: "follow_up", sourceCommentId: 9 });
    await f.edit("Edited");
    expect(await f.check()).toMatchObject({ ready: false });
    expect(await f.live()).toMatchObject([
      {
        status: "pending",
        sourceCommentId: 9,
        pendingGenerationTarget: { expectedAiInputVersion: 2 },
      },
    ]);
    expect(await f.check()).toMatchObject({ ready: false });
    expect(await f.live()).toHaveLength(1);
  });

  it("starts nothing more when the edit already restarted a question", async () => {
    const f = await claimed({ actionType: "follow_up", sourceCommentId: 9 });
    await f.mention(10);
    await f.edit("Edited");
    await f.check();
    expect(await f.live()).toMatchObject([{ sourceCommentId: 10 }]);
  });

  it("starts nothing for a plain answer, which the ticket starts itself", async () => {
    const f = await claimed({});
    await f.edit("Edited");
    await f.check();
    expect(await f.live()).toEqual([]);
  });
});

describe("a content edit with the owner's feedback still open", () => {
  it.each(["format", "answer"] as const)(
    "redoes the %s with that feedback and starts no second one",
    async (actionType) => {
      const f = await fixture();
      await f.addAction({
        actionType,
        userFeedback: "Shorter",
        chatHistory: [{ role: "user", content: "Shorter", timestamp: 1 }],
      });
      await f.edit("Edited");
      const live = await f.live();
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        actionType,
        userFeedback: "Shorter",
        pendingGenerationTarget: {
          kind: "regenerate",
          expectedAiInputVersion: 2,
        },
      });
      expect(await f.jobs("regenerateWithFeedback")).toHaveLength(1);
      expect(
        await f.t.query(internal.ticketActions.internalQuery.hasOpenFormat, {
          ticketId: f.ticketId,
        }),
      ).toBe(actionType === "format");
      expect(
        await f.t.query(
          internal.ticketActions.internalQuery.hasAnswerForTicketContent,
          { ticketId: f.ticketId },
        ),
      ).toBe(actionType === "answer");
    },
  );
});

describe("a deleted ticket", () => {
  const deleted = async (ticketType: "issue" | "discussion" = "issue") => {
    const f = await fixture(ticketType);
    await f.t.run((ctx) => ctx.db.patch(f.ticketId, { deletedAt: 1 }));
    return f;
  };

  it("starts nothing when Gitdog is mentioned", async () => {
    const f = await deleted();
    expect(await f.mention()).toBeNull();
    expect(await f.pendingJobs()).toEqual([]);
  });

  it("posts nothing that was still waiting", async () => {
    const f = await deleted();
    expect(
      await f.t.mutation(
        internal.ticketActions.internalMutation.claimForExecution,
        {
          actionId: f.answerId,
          mode: "manual_approval",
          expectedProposalVersion: 0,
        },
      ),
    ).toEqual({ claimed: false, reason: "Ticket was deleted" });
  });

  it.each([
    ["issue", "open"],
    ["issue", "unknown"],
    ["discussion", "open"],
    ["discussion", "unknown"],
  ] as const)(
    "keeps an edited %s current (state %s) and starts nothing",
    async (ticketType, state) => {
      const f = await deleted(ticketType);
      await f.edit("Edited", state);
      expect(await f.ticket()).toMatchObject({
        githubBody: "Edited",
        aiInputVersion: 2,
        deletedAt: 1,
      });
      expect(await f.pendingJobs()).toEqual([]);
      expect(await f.live()).toEqual([]);
    },
  );

  it("stays deleted after a check of GitHub's state", async () => {
    const f = await fixture();
    await f.edit("Edited", "unknown");
    await f.t.run((ctx) => ctx.db.patch(f.ticketId, { deletedAt: 1 }));
    const job = (await f.t.run((ctx) =>
      ctx.db.query("ticketStateAttestationJobs").first(),
    ))!;
    await f.t.mutation(
      internal.tickets.internalMutation.applyTicketStateAttestation,
      {
        jobId: job._id,
        expectedGeneration: job.generation,
        githubState: "open",
        githubStateUpdatedAt: 5_000,
        githubStateAttestedAt: 5_000,
        githubTitle: ORIGINAL.title,
        githubBody: "Edited again",
      },
    );
    expect(await f.ticket()).toMatchObject({
      githubBody: "Edited again",
      deletedAt: 1,
    });
    expect(await f.jobs("processNewTicket")).toEqual([]);
  });
});

describe("a renamed repository", () => {
  it("gives every ticket the current name, in batches", async () => {
    const f = await createRepositoryFixture();
    await f.t.run(async (ctx) => {
      for (let number = 1; number <= 60; number++)
        await ctx.db.insert("tickets", {
          aiInputVersion: 1,
          repositoryId: f.repositoryId,
          userId: f.userId,
          githubRepo: "owner/repo",
          ticketType: "issue",
          githubNumber: number,
          githubTitle: "Question",
          status: "open",
          createdAt: number,
        });
      await ctx.db.patch(f.repositoryId, { githubRepo: "owner/renamed" });
    });
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      await f.t.mutation(
        internal.tickets.internalMutation.renameRepositoryTickets,
        { repositoryId: f.repositoryId, cursor },
      );
      const next = (await f.pendingJobs()).at(-1)?.args[0] as
        { cursor: string } | undefined;
      if (!next || next.cursor === cursor) break;
      cursor = next.cursor;
    }
    const names = await f.t.run(async (ctx) =>
      (await ctx.db.query("tickets").collect()).map(
        (ticket) => ticket.githubRepo,
      ),
    );
    expect(new Set(names)).toEqual(new Set(["owner/renamed"]));
  });
});
