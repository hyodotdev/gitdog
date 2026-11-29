import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import crons from "../../../convex/crons";
import * as githubHelpers from "../../../convex/github/helpers";
import {
  OWNER_ACCESS_CHECK_BATCH_SIZE,
  OWNER_ACCESS_CHECK_INTERVAL_MS,
  OWNER_ACCESS_CONFIRMATION_DELAY_MS,
} from "../../../convex/github/ownerAccess";
import {
  handleInstallationEvent,
  handleOwnerMembershipEvent,
} from "../../../convex/github/webhook";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import { drainScheduledFunctions } from "../scheduling";

const modules = import.meta.glob("../../../convex/**/*.ts");

const INSTALLATION_ID = 7001;
const OWNER_ACCOUNT_ID = "4242";
const REPOSITORY = "acme/private-app";
const originalFetch = globalThis.fetch;

type GitHubReply = { status: number; body?: unknown };
type GitHubReplies = {
  /** GET /user/{id} */
  owner?: GitHubReply;
  /** GET /repos/{repo}/collaborators/{login}/permission, by repository. */
  permission?: Record<string, GitHubReply>;
  /** GET /installation/repositories */
  repositories?: GitHubReply;
};

let replies: GitHubReplies;
let requestedUrls: string[];

function setOwnerPermission(permission: string, repository = REPOSITORY) {
  replies.permission = {
    ...replies.permission,
    [repository]: { status: 200, body: { permission } },
  };
}

function reply(
  { status, body }: GitHubReply = { status: 404 },
  url: string,
): Response {
  requestedUrls.push(url);
  return Response.json(body ?? {}, { status });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(githubHelpers, "getInstallationToken").mockResolvedValue(
    "installation-token",
  );
  vi.spyOn(githubHelpers, "generateGitHubAppJWT").mockResolvedValue("app-jwt");
  replies = {
    owner: { status: 200, body: { login: "renamed-owner" } },
    repositories: {
      status: 200,
      body: { repositories: [{ id: 9001, full_name: REPOSITORY }] },
    },
  };
  requestedUrls = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const permission = url.pathname.match(
      /^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/,
    );
    switch (true) {
      case url.pathname === `/user/${OWNER_ACCOUNT_ID}`:
        return reply(replies.owner, url.pathname);
      case permission !== null:
        return reply(replies.permission?.[permission![1]], url.pathname);
      case url.pathname === "/installation/repositories":
        return reply(replies.repositories, url.pathname);
      default:
        return reply(undefined, url.pathname);
    }
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function insertInstallation(
  t: ReturnType<typeof convexTest>,
  userId: Id<"users">,
  options: {
    installationId?: number;
    targetType?: "Organization" | "User";
    ownerAccessCheckedAt?: number;
  } = {},
): Promise<Id<"githubInstallations">> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    return await ctx.db.insert("githubInstallations", {
      userId,
      installationId: options.installationId ?? INSTALLATION_ID,
      ownerGithubAccountId: OWNER_ACCOUNT_ID,
      ownershipVerifiedAt: now,
      ownerAccessCheckedAt: options.ownerAccessCheckedAt,
      accountLogin: "acme",
      accountType: options.targetType ?? "Organization",
      targetType: options.targetType ?? "Organization",
      permissions: { contents: "read" },
      createdAt: now,
      updatedAt: now,
    });
  });
}

async function insertRepository(
  t: ReturnType<typeof convexTest>,
  userId: Id<"users">,
): Promise<Id<"repositories">> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    return await ctx.db.insert("repositories", {
      indexSyncPending: false,
      indexProgressAt: now,
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      userId,
      installationId: INSTALLATION_ID,
      githubRepositoryId: 9001,
      githubRepo: REPOSITORY,
      githubRepoKey: REPOSITORY,
      name: "private-app",
      githubUrl: `https://github.com/${REPOSITORY}`,
      githubVisibility: "private",
      isActive: true,
      indexVersion: 1,
      indexStatus: "completed",
      ragStatus: "completed",
      settings: {
        issueAssistantEnabled: false,
        autoFormatIssue: false,
        autoAnswerQuestions: false,
        tagMaintainersForCodeChanges: false,
        requireApproval: true,
        discussionAssistantEnabled: false,
        autoFormatDiscussion: false,
        autoAnswerDiscussionQuestions: false,
        tagMaintainersForDiscussionCodeChanges: false,
        requireApprovalForDiscussions: true,
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
  });
}

async function setUp() {
  const t = convexTest(schema, modules);
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  const installationDocId = await insertInstallation(t, userId);
  const repositoryId = await insertRepository(t, userId);
  const read = async () =>
    await t.run(async (ctx) => ({
      installation: (await ctx.db.get(installationDocId))!,
      repository: (await ctx.db.get(repositoryId))!,
    }));
  return { t, userId, repositoryId, read };
}

/** Let the check that is scheduled now run, but not the one an hour later. */
async function runScheduledCheck(t: ReturnType<typeof convexTest>) {
  await vi.advanceTimersByTimeAsync(10_000);
  await t.finishInProgressScheduledFunctions();
}

async function runDailyCheck(t: ReturnType<typeof convexTest>) {
  await t.mutation(internal.github.ownerAccess.checkDueInstallationOwners, {});
  await runScheduledCheck(t);
}

async function pendingFunctions(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((job) => job.state.kind === "pending")
      .map((job) => job.name),
  );
}

describe("organization installation owner re-verification", () => {
  it("runs daily as a mutation that schedules nothing when no check is due", async () => {
    expect(crons.crons["check-installation-owner-access"]).toMatchObject({
      name: "github/ownerAccess:checkDueInstallationOwners",
      schedule: { type: "daily" },
    });

    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    // A personal installation is its owner's own account.
    await insertInstallation(t, userId, { targetType: "User" });
    await insertInstallation(t, userId, {
      installationId: INSTALLATION_ID + 1,
      ownerAccessCheckedAt: Date.now() - OWNER_ACCESS_CHECK_INTERVAL_MS / 2,
    });

    await t.mutation(
      internal.github.ownerAccess.checkDueInstallationOwners,
      {},
    );

    expect(await pendingFunctions(t)).toEqual([]);
    expect(requestedUrls).toEqual([]);
  });

  it("records a successful check against the owner's current login", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("admin");
    const before = (await read()).installation.ownershipVerifiedAt;
    vi.advanceTimersByTime(5_000);

    await runDailyCheck(t);

    const { installation, repository } = await read();
    expect(requestedUrls).toEqual([
      `/user/${OWNER_ACCOUNT_ID}`,
      `/repos/${REPOSITORY}/collaborators/renamed-owner/permission`,
    ]);
    expect(installation.ownershipVerifiedAt).toBeGreaterThan(before);
    expect(installation.ownerAccessCheckedAt).toBe(
      installation.ownershipVerifiedAt,
    );
    expect(installation.accessSuspendedAt).toBeUndefined();
    expect(repository.isActive).toBe(true);

    // Checked today, so the next run within the day skips it.
    requestedUrls = [];
    await runDailyCheck(t);
    expect(requestedUrls).toEqual([]);
  });

  it("pauses the installation only after a second check confirms the owner lost access", async () => {
    const { t, userId, repositoryId, read } = await setUp();
    setOwnerPermission("none");

    await runDailyCheck(t);

    let state = await read();
    expect(state.installation.ownerAccessDeniedAt).toBeDefined();
    expect(state.installation.ownerAccessRevokedAt).toBeUndefined();
    expect(state.installation.accessSuspendedAt).toBeUndefined();
    expect(state.repository.isActive).toBe(true);
    expect(await pendingFunctions(t)).toEqual([
      "github/ownerAccess:verifyInstallationOwners",
    ]);

    // The confirmation check runs an hour later and pauses every repository.
    await drainScheduledFunctions(t);

    state = await read();
    expect(state.installation.ownerAccessRevokedAt).toBeDefined();
    expect(state.installation.accessSuspendedAt).toBeDefined();
    expect(state.repository).toMatchObject({
      isActive: false,
      isActiveBeforeAccessRevocation: true,
      githubRepo: REPOSITORY,
    });
    expect(state.repository.githubAccessRevokedAt).toBeDefined();

    const asOwner = await asUser(t, userId);
    expect(
      await asOwner.query(api.repoIndexing.query.getFileList, {
        repositoryId,
      }),
    ).toEqual([]);
  });

  it("does not count a second denial that arrives before the confirmation delay", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("read");
    const results = [
      {
        installationId: INSTALLATION_ID,
        ownerGithubAccountId: OWNER_ACCOUNT_ID,
        access: "denied" as const,
      },
    ];

    await t.mutation(
      internal.github.ownerAccess.recordInstallationOwnerAccess,
      { results },
    );
    vi.advanceTimersByTime(OWNER_ACCESS_CONFIRMATION_DELAY_MS - 1_000);
    await t.mutation(
      internal.github.ownerAccess.recordInstallationOwnerAccess,
      { results },
    );

    expect((await read()).installation.accessSuspendedAt).toBeUndefined();
  });

  it.each([
    ["a GitHub server error", { status: 500 }],
    ["a rate limit", { status: 429 }],
    ["a missing repository", { status: 404 }],
    ["an unrecognized permission", { status: 200, body: { permission: "" } }],
  ])("never pauses on %s", async (_name, permissionReply) => {
    const { t, read } = await setUp();
    replies.permission = { [REPOSITORY]: permissionReply };
    replies.repositories = { status: 500 };
    const before = (await read()).installation;

    for (let day = 0; day < 3; day++) {
      await runDailyCheck(t);
      await drainScheduledFunctions(t);
      vi.advanceTimersByTime(24 * 60 * 60 * 1_000);
    }

    // Unanswered checks change nothing, so the installation stays due.
    expect((await read()).installation).toEqual(before);
    expect((await read()).repository.isActive).toBe(true);
  });

  it("never pauses when the installation token cannot be minted", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("none");
    vi.spyOn(githubHelpers, "getInstallationToken").mockRejectedValue(
      new Error("GitHub installation token request failed (HTTP 403)"),
    );

    for (let day = 0; day < 3; day++) {
      await runDailyCheck(t);
      await drainScheduledFunctions(t);
      vi.advanceTimersByTime(24 * 60 * 60 * 1_000);
    }

    const { installation } = await read();
    expect(installation.ownerAccessDeniedAt).toBeUndefined();
    expect(installation.accessSuspendedAt).toBeUndefined();
  });

  it("forgets a single denial once GitHub grants access again", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("none");
    await runDailyCheck(t);
    expect((await read()).installation.ownerAccessDeniedAt).toBeDefined();

    setOwnerPermission("write");
    await drainScheduledFunctions(t);

    const { installation, repository } = await read();
    expect(installation.ownerAccessDeniedAt).toBeUndefined();
    expect(installation.accessSuspendedAt).toBeUndefined();
    expect(repository.isActive).toBe(true);
  });

  it("stays paused through an unsuspend event and restores itself when access returns", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("none");
    await runDailyCheck(t);
    await drainScheduledFunctions(t);
    expect((await read()).repository.isActive).toBe(false);

    await t.action(async (ctx) => {
      await handleInstallationEvent(ctx, {
        action: "unsuspend",
        installation: { id: INSTALLATION_ID },
      });
    });
    await drainScheduledFunctions(t);
    expect((await read()).installation.accessSuspendedAt).toBeDefined();
    expect((await read()).repository.isActive).toBe(false);

    setOwnerPermission("admin");
    vi.advanceTimersByTime(24 * 60 * 60 * 1_000);
    await runDailyCheck(t);
    await drainScheduledFunctions(t);

    const { installation, repository } = await read();
    expect(installation.ownerAccessRevokedAt).toBeUndefined();
    expect(installation.ownerAccessDeniedAt).toBeUndefined();
    expect(installation.accessSuspendedAt).toBeUndefined();
    expect(repository.isActive).toBe(true);
    expect(repository.githubAccessRevokedAt).toBeUndefined();
  });

  it("asks about another installation repository when the connected one is gone", async () => {
    const { t, read } = await setUp();
    replies.repositories = {
      status: 200,
      body: { repositories: [{ id: 9002, full_name: "acme/other" }] },
    };
    setOwnerPermission("write", "acme/other");
    const before = (await read()).installation.ownershipVerifiedAt;
    vi.advanceTimersByTime(5_000);

    await runDailyCheck(t);

    expect(requestedUrls).toEqual([
      `/user/${OWNER_ACCOUNT_ID}`,
      `/repos/${REPOSITORY}/collaborators/renamed-owner/permission`,
      "/installation/repositories",
      "/repos/acme/other/collaborators/renamed-owner/permission",
    ]);
    expect((await read()).installation.ownershipVerifiedAt).toBeGreaterThan(
      before,
    );
  });

  it("checks every due installation across bounded pages", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const count = OWNER_ACCESS_CHECK_BATCH_SIZE + 3;
    for (let index = 0; index < count; index++) {
      await insertInstallation(t, userId, {
        installationId: INSTALLATION_ID + index,
      });
    }
    setOwnerPermission("admin");
    vi.advanceTimersByTime(5_000);

    await t.mutation(
      internal.github.ownerAccess.checkDueInstallationOwners,
      {},
    );
    await drainScheduledFunctions(t);

    const checked = await t.run(async (ctx) =>
      (await ctx.db.query("githubInstallations").collect()).filter(
        (installation) => installation.ownerAccessCheckedAt !== undefined,
      ),
    );
    expect(checked).toHaveLength(count);
  });

  it("checks at once when GitHub reports a change for the bound owner only", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("none");

    await t.action(async (ctx) => {
      await handleOwnerMembershipEvent(ctx, {
        action: "member_removed",
        installation: { id: INSTALLATION_ID },
        membership: { user: { id: 1 } },
      });
      await handleOwnerMembershipEvent(ctx, {
        action: "removed",
        installation: { id: INSTALLATION_ID + 50 },
        member: { id: Number(OWNER_ACCOUNT_ID) },
      });
    });
    expect(await pendingFunctions(t)).toEqual([]);

    await t.action(async (ctx) => {
      await handleOwnerMembershipEvent(ctx, {
        action: "member_removed",
        installation: { id: INSTALLATION_ID },
        membership: { user: { id: Number(OWNER_ACCOUNT_ID) } },
      });
    });
    await runScheduledCheck(t);

    expect((await read()).installation.ownerAccessDeniedAt).toBeDefined();
  });
});
