import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import {
  handleOrDeferTicketEvent,
  TICKET_EVENT_RETRY_DELAYS_MS,
} from "../../../convex/github/deferredEvents";
import { createRepositoryFixture } from "../ticketFixture";

const reconciling = {
  repositoryRemovalPendingAt: 10,
  repositoryAccessReconciliationPhase: "fetching" as const,
};

async function endReconciliation({
  run,
}: Awaited<ReturnType<typeof createRepositoryFixture>>["t"]) {
  await run(async (ctx) => {
    const installation = await ctx.db.query("githubInstallations").first();
    await ctx.db.patch(installation!._id, {
      repositoryRemovalPendingAt: undefined,
      repositoryAccessReconciliationPhase: undefined,
    });
  });
}

const opened = {
  event: "issues",
  deliveryId: "delivery-1",
  payload: {
    action: "opened",
    installation: { id: 123 },
    repository: { id: 456, full_name: "owner/repo" },
    issue: {
      number: 42,
      title: "Issue",
      body: "Body",
      html_url: "https://github.com/owner/repo/issues/42",
      user: { login: "octocat", type: "User" },
      state: "open",
      updated_at: "2026-12-01T00:00:00Z",
    },
  },
};

describe("ticket events during an access reconciliation", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each([
    ["the reconciliation", reconciling],
    ["the removal of another repository", { repositoryRemovalPendingAt: 10 }],
  ])("creates the ticket once %s ends", async (_, installation) => {
    const { t, pendingJobs } = await createRepositoryFixture({ installation });

    await t.action(async (ctx) => await handleOrDeferTicketEvent(ctx, opened));

    expect((await pendingJobs()).map((job) => job.name)).toEqual([
      "github/deferredEvents:retryTicketEvent",
    ]);
    await endReconciliation(t);
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    const tickets = await t.run((ctx) => ctx.db.query("tickets").collect());
    expect(tickets).toMatchObject([{ githubNumber: 42, githubTitle: "Issue" }]);
  });

  it("handles an event once when GitHub sends it again meanwhile", async () => {
    const { t } = await createRepositoryFixture({ installation: reconciling });

    for (let delivery = 0; delivery < 2; delivery += 1)
      await t.action(
        async (ctx) => await handleOrDeferTicketEvent(ctx, opened),
      );
    await endReconciliation(t);
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    const rows = await t.run(async (ctx) => ({
      tickets: await ctx.db.query("tickets").collect(),
      deliveries: await ctx.db.query("githubWebhookDeliveries").collect(),
    }));
    expect(rows.tickets).toHaveLength(1);
    expect(rows.deliveries).toHaveLength(1);
  });

  it.each([
    {
      ticketType: "issue",
      create: internal.tickets.internalMutation.createFromGithubIssue,
      content: {
        issueNumber: 42,
        issueTitle: "Title",
        issueUrl: "https://github.com/owner/repo/issues/42",
        action: "opened",
      },
    },
    {
      ticketType: "discussion",
      create: internal.tickets.internalMutation.createFromGithubDiscussion,
      content: {
        discussionNumber: 42,
        discussionTitle: "Title",
        discussionUrl: "https://github.com/owner/repo/discussions/42",
        action: "created",
      },
    },
  ])(
    "leaves a dropped $ticketType event open to another delivery",
    async ({ create, content }) => {
      const { t } = await createRepositoryFixture({
        installation: reconciling,
      });
      const deliver = () =>
        t.mutation(
          create as typeof internal.tickets.internalMutation.createFromGithubIssue,
          {
            installationId: 123,
            githubRepositoryId: 456,
            repositoryFullName: "owner/repo",
            deliveryId: "delivery-1",
            githubState: "open",
            githubStateUpdatedAt: Date.parse("2026-12-01T00:00:00Z"),
            ...content,
          } as never,
        );

      expect(await deliver()).toBeNull();
      await endReconciliation(t);

      expect(await deliver()).not.toBeNull();
      expect(await deliver()).toBeNull();
    },
  );

  it("gives up after a bounded number of attempts", async () => {
    const { t, pendingJobs } = await createRepositoryFixture({
      installation: reconciling,
    });

    await t.action(async (ctx) => await handleOrDeferTicketEvent(ctx, opened));
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());

    expect(await pendingJobs()).toHaveLength(0);
    const runs = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(runs).toHaveLength(TICKET_EVENT_RETRY_DELAYS_MS.length);
    expect(
      await t.run((ctx) => ctx.db.query("tickets").collect()),
    ).toHaveLength(0);
  });

  it.each([
    { label: "a ready installation", installation: {}, repository: {} },
    {
      label: "a disconnected repository",
      installation: reconciling,
      repository: { isActive: false },
    },
  ])("does not defer for $label", async ({ installation, repository }) => {
    const { t, pendingJobs } = await createRepositoryFixture({
      installation,
      repository,
    });

    await t.action(async (ctx) => await handleOrDeferTicketEvent(ctx, opened));

    expect((await pendingJobs()).map((job) => job.name)).toEqual([
      "tickets/internalMutation:createFromGithubIssue",
    ]);
  });
});
