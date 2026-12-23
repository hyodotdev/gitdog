import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import * as repositoryIdentity from "../../../convex/github/repositoryIdentity";
import { buildExecutionMarker } from "../../../convex/ticketActions/executionRecovery";
import {
  closeAndReopen,
  createTicketFixture,
  ORIGINAL,
} from "../ticketFixture";

const COMMENTS_URL =
  "https://api.github.com/repos/owner/repo/issues/42/comments";
const ISSUE_URL = "https://api.github.com/repos/owner/repo/issues/42";

type Reply = { status: number; body: unknown; headers?: HeadersInit };
const ok = (body: unknown): Reply => ({ status: 200, body });
const refused = (status: number, message: string, headers?: HeadersInit) => ({
  status,
  body: { message },
  headers,
});
const liveIssue = ok({ ...ORIGINAL, state: "open", html_url: "" });

const UNVERIFIED =
  "The ticket or comment was removed from GitHub before the external GitHub outcome could be verified";

const originalSlug = process.env.GITHUB_APP_SLUG;

beforeEach(() => {
  vi.useFakeTimers();
  process.env.GITHUB_APP_SLUG = "gitdogbot";
  vi.spyOn(
    repositoryIdentity,
    "resolveVerifiedRepositoryAccess",
  ).mockResolvedValue({
    owner: "owner",
    repo: "repo",
    token: "token",
  } as Awaited<
    ReturnType<typeof repositoryIdentity.resolveVerifiedRepositoryAccess>
  >);
});

afterEach(() => {
  if (originalSlug === undefined) delete process.env.GITHUB_APP_SLUG;
  else process.env.GITHUB_APP_SLUG = originalSlug;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Reconcile an approved answer whose first post had no known outcome. */
async function reconcile(
  ticketType: "issue" | "discussion",
  answer: (method: string, url: string, body: string) => Reply,
  followUp?: { actionType: "follow_up"; commentNodeId: string },
  beforeRecovery?: (
    fixture: Awaited<ReturnType<typeof createTicketFixture>>,
  ) => Promise<void>,
) {
  const fixture = await createTicketFixture(ticketType);
  if (followUp) {
    await fixture.t.run(async (ctx) => {
      const action = await ctx.db.get(fixture.answerId);
      await ctx.db.patch(fixture.answerId, {
        actionType: followUp.actionType,
        proposedChanges: {
          ...action?.proposedChanges,
          commentNodeId: followUp.commentNodeId,
        },
      });
    });
  }
  const claim = await fixture.t.mutation(
    internal.ticketActions.internalMutation.claimForExecution,
    {
      actionId: fixture.answerId,
      mode: "manual_approval",
      expectedProposalVersion: 0,
    },
  );
  if (!claim.claimed) throw new Error(claim.reason);
  await beforeRecovery?.(fixture);
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const reply = answer(
      init?.method ?? "GET",
      String(url),
      String(init?.body ?? ""),
    );
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.headers,
    });
  });
  await fixture.t.action(
    internal.ticketActions.internalAction.reconcileClaimedExecution,
    {
      actionId: fixture.answerId,
      expectedClaimedAt: claim.claimedAt,
      expectedProposalVersion: 0,
    },
  );
  return await fixture.t.run((ctx) => ctx.db.get(fixture.answerId));
}

describe("a claimed answer GitHub refuses", () => {
  it.each([
    refused(403, "Repository was archived so is read-only."),
    refused(410, "Issues are disabled for this repo"),
    refused(422, "Validation Failed"),
  ])("ends when the comment is refused with $status", async (refusal) => {
    const action = await reconcile("issue", (method, url) => {
      if (method === "POST") return refusal;
      return url.startsWith(COMMENTS_URL) ? ok([]) : liveIssue;
    });

    expect(action).toMatchObject({
      status: "failed",
      errorMessage: `Failed to add issue comment (HTTP ${refusal.status})`,
    });
  });

  it("ends when the issue is gone and no comment was found", async () => {
    const action = await reconcile("issue", (_method, url) =>
      url.startsWith(COMMENTS_URL) ? ok([]) : refused(404, "Not Found"),
    );

    expect(action).toMatchObject({ status: "failed" });
  });

  it("ends when GitHub forbids a discussion comment", async () => {
    const action = await reconcile("discussion", (_method, url, body) => {
      expect(url).toBe("https://api.github.com/graphql");
      if (body.includes("addDiscussionComment"))
        return ok({
          data: { addDiscussionComment: null },
          errors: [{ type: "FORBIDDEN", message: "Discussion is locked" }],
        });
      return ok({
        data: {
          repository: {
            discussion: {
              ...ORIGINAL,
              id: "D_1",
              closed: false,
              comments: {
                nodes: [],
                pageInfo: { hasPreviousPage: false, startCursor: null },
              },
            },
          },
        },
      });
    });

    expect(action).toMatchObject({
      status: "failed",
      errorMessage: "Unable to add discussion comment",
    });
  });

  it.each([
    refused(502, "Bad gateway"),
    refused(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" }),
    refused(403, "You have exceeded a secondary rate limit"),
  ])("retries a temporary answer: $body.message", async (failure) => {
    const action = await reconcile("issue", (method, url) => {
      if (method === "POST") return failure;
      return url.startsWith(COMMENTS_URL) ? ok([]) : liveIssue;
    });

    expect(action).toMatchObject({ status: "approved" });
    expect(action?.executionRecoveryScheduleId).toBeDefined();
  });

  it.each([
    refused(403, "Resource not accessible by integration"),
    refused(422, "Validation Failed"),
    refused(502, "Bad gateway"),
  ])(
    "retries while a $status keeps it from looking for the comment",
    async (failure) => {
      const action = await reconcile("issue", (_method, url) => {
        expect(url).not.toBe(ISSUE_URL);
        return failure;
      });

      expect(action).toMatchObject({ status: "approved" });
      expect(action?.executionRecoveryScheduleId).toBeDefined();
    },
  );

  it.each([refused(404, "Not Found"), refused(410, "This issue was deleted")])(
    "ends as unverified when the issue is gone with $status",
    async (gone) => {
      const action = await reconcile("issue", () => gone);

      expect(action).toMatchObject({
        status: "failed",
        errorMessage: UNVERIFIED,
      });
    },
  );

  it.each([
    { type: "NOT_FOUND", status: "failed", errorMessage: UNVERIFIED },
    { type: "FORBIDDEN", status: "approved" },
    { type: undefined, status: "approved" },
  ])(
    "leaves a discussion $status when its search answers $type",
    async ({ type, ...expected }) => {
      const action = await reconcile("discussion", () =>
        ok({
          data: { repository: { discussion: null } },
          errors: [{ type, message: "Could not resolve to a Discussion" }],
        }),
      );

      expect(action).toMatchObject(expected);
    },
  );

  it("ends as unverified when the answered comment is gone", async () => {
    const action = await reconcile(
      "discussion",
      () => ok({ data: { node: null } }),
      { actionType: "follow_up", commentNodeId: "DC_1" },
    );

    expect(action).toMatchObject({
      status: "failed",
      errorMessage: UNVERIFIED,
    });
  });
});

describe("a claimed answer whose ticket or repository changed meanwhile", () => {
  type Fixture = Awaited<ReturnType<typeof createTicketFixture>>;
  const remove = ({ t, ticketId }: Fixture) =>
    t.run((ctx) => ctx.db.patch(ticketId, { deletedAt: 1 }));
  const format = {
    originalTitle: ORIGINAL.title,
    originalBody: ORIGINAL.body,
    suggestedTitle: "Formatted title",
    suggestedBody: "Formatted body",
  };

  it("posts nothing on a deleted ticket", async () => {
    const written = vi.fn();
    const action = await reconcile(
      "issue",
      (method, url) => {
        if (method !== "GET") written();
        return url.startsWith(COMMENTS_URL) ? ok([]) : liveIssue;
      },
      undefined,
      remove,
    );
    expect(written).not.toHaveBeenCalled();
    expect(action).toMatchObject({
      status: "failed",
      errorMessage: "Ticket was deleted",
    });
  });

  it("formats nothing on a deleted ticket", async () => {
    const written = vi.fn();
    const action = await reconcile(
      "issue",
      (method) => {
        if (method !== "GET") written();
        return liveIssue;
      },
      undefined,
      async (fixture) => {
        await fixture.t.run((ctx) =>
          ctx.db.patch(fixture.answerId, {
            actionType: "format",
            proposedChanges: format,
          }),
        );
        await remove(fixture);
      },
    );
    expect(written).not.toHaveBeenCalled();
    expect(action).toMatchObject({ status: "failed" });
  });

  it("still records a reply that was posted before the deletion", async () => {
    let marker = "";
    const action = await reconcile(
      "issue",
      () =>
        ok([
          {
            id: 5,
            body: marker,
            user: { login: "gitdogbot[bot]", type: "Bot" },
          },
        ]),
      undefined,
      async (fixture) => {
        const claimed = await fixture.t.run((ctx) =>
          ctx.db.get(fixture.answerId),
        );
        marker = buildExecutionMarker(claimed!.executionIdempotencyKey!);
        await remove(fixture);
      },
    );
    expect(action).toMatchObject({
      status: "completed",
      executionResult: { commentId: 5 },
    });
  });

  it.each(["answer", "format"] as const)(
    "waits with the %s while GitHub's state is checked",
    async (actionType) => {
      const written = vi.fn();
      const action = await reconcile(
        "issue",
        (method, url) => {
          if (method !== "GET") written();
          return url.startsWith(COMMENTS_URL) ? ok([]) : liveIssue;
        },
        undefined,
        ({ t, ticketId, answerId }) =>
          t.run(async (ctx) => {
            await ctx.db.patch(ticketId, {
              status: "closed",
              githubStateAttestationPending: true,
            });
            if (actionType === "format")
              await ctx.db.patch(answerId, {
                actionType,
                proposedChanges: format,
              });
          }),
      );
      expect(written).not.toHaveBeenCalled();
      expect(action).toMatchObject({ status: "approved" });
      expect(action?.executionRecoveryScheduleId).toBeDefined();
    },
  );

  it("starts an unposted answer over once the closed issue reopens", async () => {
    let fixture!: Fixture;
    const action = await reconcile(
      "issue",
      (_, url) =>
        url.startsWith(COMMENTS_URL)
          ? ok([])
          : ok({ ...ORIGINAL, state: "closed", html_url: "" }),
      undefined,
      async (created) => {
        fixture = created;
      },
    );
    expect(action).toMatchObject({ status: "failed" });
    expect(await closeAndReopen(fixture)).toHaveLength(1);
  });

  it.each([{ isActive: false }, { githubAccessRevokedAt: 1 }])(
    "waits while the repository has %o",
    async (change) => {
      let paused: (() => Promise<void>) | undefined;
      const written = vi.fn();
      // The change lands after access was verified, before the write.
      const access = vi.mocked(
        repositoryIdentity.resolveVerifiedRepositoryAccess,
      );
      access.mockImplementation(async () => {
        await paused?.();
        return { owner: "owner", repo: "repo", token: "token" } as never;
      });
      const action = await reconcile(
        "issue",
        (method, url) => {
          if (method !== "GET") written();
          return url.startsWith(COMMENTS_URL) ? ok([]) : liveIssue;
        },
        undefined,
        async ({ t, repositoryId }) => {
          paused = () => t.run((ctx) => ctx.db.patch(repositoryId, change));
        },
      );
      expect(written).not.toHaveBeenCalled();
      expect(action).toMatchObject({ status: "approved" });
      expect(action?.executionRecoveryScheduleId).toBeDefined();
    },
  );
});
