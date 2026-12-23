import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { buildFormattedGitdogBody } from "../../../convex/_utils/gitdogFormat";
import { attachExecutionMarker } from "../../../convex/ticketActions/executionRecovery";
import { createTicketFixture, ORIGINAL } from "../ticketFixture";

type Fixture = Awaited<ReturnType<typeof createTicketFixture>>;

const { claimForExecution, completeClaimedExecution, completeWithResults } =
  internal.ticketActions.internalMutation;

async function claim({ t }: Fixture, actionId: Id<"ticketActions">) {
  const action = await t.run((ctx) => ctx.db.get(actionId));
  return await t.mutation(claimForExecution, {
    actionId,
    mode: "manual_approval",
    expectedProposalVersion: action!.proposalVersion,
  });
}

/** Approve Gitdog's formatting up to the point where GitHub accepted it. */
async function approveFormat(fixture: Fixture) {
  const suggestedBody = "## Report\n\nOriginal body";
  const formatId = await fixture.t.run((ctx) =>
    ctx.db.insert("ticketActions", {
      ticketId: fixture.ticketId,
      actionType: "format",
      chatHistory: [],
      proposedChanges: {
        originalTitle: ORIGINAL.title,
        originalBody: ORIGINAL.body,
        suggestedTitle: "Clear title",
        suggestedBody,
        changesSummary: "Structured the report",
      },
      proposalVersion: 0,
      status: "pending_approval",
      createdAt: Date.now(),
    }),
  );
  const claimed = await claim(fixture, formatId);
  if (!claimed.claimed) throw new Error(claimed.reason);
  const formatted = {
    title: "Clear title",
    body: attachExecutionMarker(
      buildFormattedGitdogBody(suggestedBody, "Structured the report")!,
      claimed.idempotencyKey,
    ),
  };
  const complete = () =>
    fixture.t.mutation(completeClaimedExecution, {
      actionId: formatId,
      expectedClaimedAt: claimed.claimedAt,
      expectedProposalVersion: 0,
      result: { success: true, updatedIssue: true },
    });
  return { formatted, key: claimed.idempotencyKey, complete };
}

let revision = Date.parse("2026-12-01T00:00:00Z");
async function receiveEdit(
  { t }: Fixture,
  content: { title: string; body: string },
  trustedExecutionKey?: string,
) {
  revision += 1_000;
  await t.mutation(internal.tickets.internalMutation.createFromGithubIssue, {
    installationId: 123,
    githubRepositoryId: 456,
    repositoryFullName: "owner/repo",
    issueNumber: 42,
    issueTitle: content.title,
    issueBody: content.body,
    issueUrl: "https://github.com/owner/repo/issues/42",
    issueAuthor: "author",
    action: "edited",
    githubState: "open",
    githubStateUpdatedAt: revision,
    ...(trustedExecutionKey ? { trustedExecutionKey } : {}),
  });
}

/** What the workers ask when the ticket changed while they were generating. */
const isOwnFormat = ({ t, ticketId }: Fixture) =>
  t.query(internal.ticketActions.ownFormat.isOwnFormatOf, {
    ticketId,
    ...ORIGINAL,
  });

async function finishAnswer({ t, answerId }: Fixture) {
  await t.run((ctx) => ctx.db.patch(answerId, { status: "pending" }));
  await t.mutation(completeWithResults, {
    actionId: answerId,
    proposedChanges: {
      originalTitle: ORIGINAL.title,
      originalBody: ORIGINAL.body,
      suggestedResponse: "Grounded response",
      groundedIndexVersion: 7,
    },
    requireApproval: true,
  });
  return await t.run((ctx) => ctx.db.get(answerId));
}

describe("an answer on a ticket Gitdog formatted", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("can still be approved after the formatting webhook", async () => {
    const fixture = await createTicketFixture();
    const { formatted, key } = await approveFormat(fixture);

    await receiveEdit(fixture, formatted, key);

    const answer = await fixture.t.run((ctx) => ctx.db.get(fixture.answerId));
    expect(answer?.proposedChanges).toMatchObject({
      originalTitle: formatted.title,
      originalBody: formatted.body,
    });
    expect(await claim(fixture, fixture.answerId)).toMatchObject({
      claimed: true,
    });
  });

  it("can be approved before the formatting webhook arrives", async () => {
    const fixture = await createTicketFixture();
    const { formatted, key, complete } = await approveFormat(fixture);

    await complete();

    const answer = await fixture.t.run((ctx) => ctx.db.get(fixture.answerId));
    expect(answer?.proposedChanges).toMatchObject({
      originalTitle: formatted.title,
      originalBody: formatted.body,
    });
    expect(await claim(fixture, fixture.answerId)).toMatchObject({
      claimed: true,
    });
    await receiveEdit(fixture, formatted, key);
    expect(
      await fixture.t.run((ctx) => ctx.db.get(fixture.ticketId)),
    ).toMatchObject({ githubBody: formatted.body, aiInputVersion: 1 });
  });

  it("is kept when the formatting lands while it is generated", async () => {
    const fixture = await createTicketFixture();
    const { formatted, key } = await approveFormat(fixture);
    await receiveEdit(fixture, formatted, key);

    expect(await isOwnFormat(fixture)).toBe(true);
    expect(await finishAnswer(fixture)).toMatchObject({
      status: "pending_approval",
      proposedChanges: {
        originalTitle: formatted.title,
        originalBody: formatted.body,
      },
    });
  });

  it("is stale when a person edits the formatted ticket", async () => {
    const fixture = await createTicketFixture();
    const { formatted } = await approveFormat(fixture);
    // The person keeps Gitdog's marker in the text they edit.
    const edited = { ...formatted, body: `${formatted.body}\n\nMore detail` };
    await fixture.t.run((ctx) =>
      ctx.db.patch(fixture.ticketId, {
        githubTitle: edited.title,
        githubBody: edited.body,
      }),
    );

    expect(await claim(fixture, fixture.answerId)).toMatchObject({
      claimed: false,
    });
    expect(await isOwnFormat(fixture)).toBe(false);
    expect(await finishAnswer(fixture)).toMatchObject({
      status: "failed",
      errorMessage: "Ticket content changed during analysis",
    });
  });

  it("stays stale when a person edited the ticket before the formatting", async () => {
    const fixture = await createTicketFixture();
    const { formatted, key, complete } = await approveFormat(fixture);
    await fixture.t.run((ctx) =>
      ctx.db.patch(fixture.ticketId, { githubBody: "A person's edit" }),
    );

    await complete();
    expect(
      await fixture.t.run((ctx) => ctx.db.get(fixture.ticketId)),
    ).toMatchObject({ githubBody: "A person's edit" });
    await receiveEdit(fixture, formatted, key);

    expect(await claim(fixture, fixture.answerId)).toMatchObject({
      claimed: false,
    });
  });
});
