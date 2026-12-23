import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Doc, Id } from "../../../convex/_generated/dataModel";
import type { ActionCtx } from "../../../convex/_generated/server";
import * as githubHelpers from "../../../convex/github/helpers";
import { handleIssueCommentEvent } from "../../../convex/github/webhook";
import schema from "../../../convex/schema";
import { insertTicketScope } from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");

const repositoryId = "repository-id" as Id<"repositories">;
const ticketId = "ticket-id" as Id<"tickets">;
const requestedByUserId = "requester-id" as Id<"users">;

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const)
    vi.spyOn(console, method).mockImplementation(() => undefined);
  vi.spyOn(githubHelpers, "getRepositoryInstallationToken").mockResolvedValue(
    "scoped-token",
  );
  vi.spyOn(githubHelpers, "getRepositoryMaintainers").mockResolvedValue([
    "maintainer",
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Delivers a deleted comment and returns the learning work it started. */
async function deleteComment({
  user = { login: "gitdogbot[bot]", type: "Bot" },
  ticket = { _id: ticketId, repositoryId },
  suggestedResponse = "Unhelpful bot response",
  action = { _id: "action-id", proposedChanges: { suggestedResponse } },
}: {
  user?: { login: string; type: string };
  ticket?: object | null;
  suggestedResponse?: string;
  action?: object | null;
} = {}) {
  const runQuery = vi
    .fn()
    .mockResolvedValueOnce(requestedByUserId)
    .mockResolvedValueOnce(action);
  const runMutation = vi.fn().mockResolvedValue(ticket);
  const runAction = vi.fn().mockResolvedValue("learning-id");
  await handleIssueCommentEvent(
    { runQuery, runMutation, runAction } as unknown as ActionCtx,
    {
      action: "deleted",
      installation: { id: 123 },
      repository: { id: 456, full_name: "owner/repo" },
      issue: { number: 42, title: "Bug report" },
      comment: { id: 900, body: "Powered by gitdog.dev", user },
      sender: { id: 77, login: "maintainer", type: "User" },
    },
  );
  return { runQuery, learnings: runAction.mock.calls.map(([, args]) => args) };
}

describe("deleted Gitdog comments", () => {
  it("become a private correction for the repository", async () => {
    const { learnings } = await deleteComment();

    expect(learnings).toEqual([
      expect.objectContaining({
        repositoryId,
        ticketId,
        requestedByUserId,
        sourceType: "correction",
        source: "github.com/owner/repo/issues/42#deleted-comment-900",
        embeddingDataProvenance: "private_user_input",
      }),
    ]);
    expect(learnings[0].content).toContain("NEGATIVE FEEDBACK");
    expect(learnings[0].content).toContain(
      'started with: "Unhelpful bot response"',
    );
  });

  it.each([
    [300, "a".repeat(300)],
    [301, `${"a".repeat(300)}...`],
  ])("quote a response of %i characters", async (length, quoted) => {
    const { learnings } = await deleteComment({
      suggestedResponse: "a".repeat(length),
    });
    expect(learnings[0].content).toContain(`started with: "${quoted}"`);
  });

  it.each([
    ["a user with the App's login", "gitdogbot[bot]", "User"],
    ["an App without the [bot] suffix", "gitdogbot", "Bot"],
    ["dependabot", "dependabot[bot]", "Bot"],
    ["another bot quoting Gitdog", "some-other-bot[bot]", "Bot"],
  ])("ignore %s", async (_label, login, type) => {
    const { runQuery, learnings } = await deleteComment({
      user: { login, type },
    });
    expect(runQuery).not.toHaveBeenCalled();
    expect(learnings).toEqual([]);
  });

  it.each([
    ["ticket", { ticket: null }],
    ["action", { action: null }],
  ])("record nothing without a matching %s", async (_label, missing) => {
    const { learnings } = await deleteComment(missing);
    expect(learnings).toEqual([]);
  });
});

describe("finding the action behind a comment", () => {
  it.each([12345, "DC_kwDOABCDEF"])(
    "matches comment %s on its own ticket once posted",
    async (commentId) => {
      const t = convexTest(schema, modules);
      const scope = await t.run(async (ctx) => ctx.db.insert("users", {}));
      const { ticketActionId } = await insertTicketScope(t, scope);
      const find = async (
        ticket: Id<"tickets">,
        comment: number | string,
      ): Promise<Doc<"ticketActions"> | null> =>
        await t.query(
          internal.ticketActions.internalQuery.findByGithubCommentId,
          { ticketId: ticket, commentId: comment },
        );
      const { postedOn, otherTicket } = await t.run(async (ctx) => {
        const action = (await ctx.db.get(ticketActionId))!;
        const { _id, _creationTime, ...ticket } = (await ctx.db.get(
          action.ticketId,
        ))!;
        void _creationTime;
        await ctx.db.patch(ticketActionId, {
          executionResult: { commentId, success: true },
        });
        return {
          postedOn: _id,
          otherTicket: await ctx.db.insert("tickets", {
            ...ticket,
            githubNumber: 43,
          }),
        };
      });

      await expect(find(postedOn, commentId)).resolves.toBeNull();
      await t.run(async (ctx) =>
        ctx.db.patch(ticketActionId, { status: "completed" }),
      );
      await expect(find(postedOn, commentId)).resolves.toMatchObject({
        _id: ticketActionId,
      });
      await expect(find(postedOn, 99999)).resolves.toBeNull();
      await expect(find(otherTicket, commentId)).resolves.toBeNull();
    },
  );
});
