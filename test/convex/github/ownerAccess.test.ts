import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import crons from "../../../convex/crons";
import * as githubHelpers from "../../../convex/github/helpers";
import {
  OWNER_ACCESS_CHECK_BATCH_SIZE,
  OWNER_ACCESS_CONFIRMATION_DELAY_MS,
  OWNER_ACCESS_REPOSITORY_PAGE_SIZE,
} from "../../../convex/github/ownerAccess";
import {
  handleInstallationEvent,
  handleOwnerMembershipEvent,
} from "../../../convex/github/webhook";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import {
  drainScheduledFunctions,
  runNextScheduledFunctions,
} from "../scheduling";

const modules = import.meta.glob("../../../convex/**/*.ts");

const INSTALLATION_ID = 7001;
const OWNER_ACCOUNT_ID = "4242";
const REPOSITORY = "acme/private-app";
const PAYROLL = "acme/payroll";
const DAY_MS = 24 * 60 * 60 * 1_000;
const originalFetch = globalThis.fetch;

type GitHubReply = { status: number; body?: unknown };
type GitHubReplies = {
  /** GET /user/{id} */
  owner?: GitHubReply;
  /** GET /repos/{repo}/collaborators/{login}/permission, by repository. */
  permission?: Record<string, GitHubReply>;
  /** GET /repositories/{id}: the current name, by repository ID. */
  names?: Record<string, string>;
  /** GET /installation/repositories */
  repositories?: GitHubReply;
};

let replies: GitHubReplies;
let requestedUrls: string[];
let nextDailyRunAt: number | undefined;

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
    names: { 9001: REPOSITORY, 9002: PAYROLL },
    repositories: {
      status: 200,
      body: { repositories: [{ id: 9001, full_name: REPOSITORY }] },
    },
  };
  requestedUrls = [];
  nextDailyRunAt = undefined;
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const permission = url.pathname.match(
      /^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/,
    );
    const repositoryId = url.pathname.match(/^\/repositories\/(\d+)$/)?.[1];
    switch (true) {
      case repositoryId !== undefined: {
        const full_name = replies.names?.[repositoryId!];
        return reply(
          full_name === undefined
            ? undefined
            : {
                status: 200,
                body: {
                  id: Number(repositoryId),
                  full_name,
                  stargazers_count: 0,
                },
              },
          url.pathname,
        );
      }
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
  { id: githubRepositoryId, full_name: githubRepo } = {
    id: 9001,
    full_name: REPOSITORY,
  },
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
      githubRepositoryId,
      githubRepo,
      githubRepoKey: githubRepo,
      name: githubRepo.split("/")[1],
      githubUrl: `https://github.com/${githubRepo}`,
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

const CONNECTED = [
  { id: 9001, full_name: REPOSITORY },
  { id: 9002, full_name: PAYROLL },
];

/** Two connected repositories: the owner can write to one, not to PAYROLL. */
async function setUp() {
  const t = convexTest(schema, modules);
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  const installationDocId = await insertInstallation(t, userId);
  const repositoryId = await insertRepository(t, userId, CONNECTED[0]);
  const payrollId = await insertRepository(t, userId, CONNECTED[1]);
  replies.repositories = { status: 200, body: { repositories: CONNECTED } };
  setOwnerPermission("write");
  setOwnerPermission("none", PAYROLL);
  const read = async () =>
    await t.run(async (ctx) => ({
      installation: (await ctx.db.get(installationDocId))!,
      repository: (await ctx.db.get(repositoryId))!,
      payroll: (await ctx.db.get(payrollId))!,
    }));
  return { t, userId, payrollId, read };
}

/** Let the check that is scheduled now run, but not the one an hour later. */
async function runScheduledCheck(t: ReturnType<typeof convexTest>) {
  await vi.advanceTimersByTimeAsync(10_000);
  await t.finishInProgressScheduledFunctions();
}

/** Run the cron, at exact 24-hour steps from its first run. */
async function runDailyCheck(t: ReturnType<typeof convexTest>) {
  nextDailyRunAt ??= Date.now();
  await vi.advanceTimersByTimeAsync(nextDailyRunAt - Date.now());
  await t.finishInProgressScheduledFunctions();
  nextDailyRunAt += DAY_MS;
  await t.mutation(internal.github.ownerAccess.checkDueInstallationOwners, {});
  await runScheduledCheck(t);
}

const MINUTE_MS = 60 * 1_000;

/** Let time pass, and every check that falls due in it run. */
async function passMinutes(t: ReturnType<typeof convexTest>, minutes: number) {
  await vi.advanceTimersByTimeAsync(minutes * MINUTE_MS);
  await runScheduledCheck(t);
}

/** Let the confirming check of a first denial run. */
async function runConfirmation(t: ReturnType<typeof convexTest>) {
  await vi.advanceTimersByTimeAsync(OWNER_ACCESS_CONFIRMATION_DELAY_MS);
  await runScheduledCheck(t);
}

async function pausePayroll(t: ReturnType<typeof convexTest>) {
  await runDailyCheck(t);
  await runConfirmation(t);
}

async function reconcile(
  t: ReturnType<typeof convexTest>,
  installationId = INSTALLATION_ID,
) {
  await t.mutation(
    internal.github.internalMutation.startRepositoryAccessReconciliation,
    { installationId, expectedAccessSuspendedAt: null },
  );
}

async function pendingFunctions(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((job) => job.state.kind === "pending")
      .map((job) => job.name),
  );
}

describe("daily owner check", () => {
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
      ownerAccessCheckedAt: Date.now() - DAY_MS / 2,
    });

    await t.mutation(
      internal.github.ownerAccess.checkDueInstallationOwners,
      {},
    );

    expect(await pendingFunctions(t)).toEqual([]);
    expect(requestedUrls).toEqual([]);
  });

  it("asks about every connected repository under the owner's current login", async () => {
    const { t, read } = await setUp();
    setOwnerPermission("admin", PAYROLL);
    const before = await read();

    await runDailyCheck(t);

    const { installation, repository, payroll } = await read();
    expect(requestedUrls).toEqual([
      `/user/${OWNER_ACCOUNT_ID}`,
      `/repos/${REPOSITORY}/collaborators/renamed-owner/permission`,
      `/repos/${PAYROLL}/collaborators/renamed-owner/permission`,
    ]);
    expect(installation.ownerAccessCheckedAt).toBeDefined();
    // Writable repositories are not even written to.
    expect({ repository, payroll }).toEqual({
      repository: before.repository,
      payroll: before.payroll,
    });
  });

  it("pauses only the denied repository after a second check, and restores it", async () => {
    const { t, userId, payrollId, read } = await setUp();
    const before = await read();

    await runDailyCheck(t);
    let state = await read();
    expect(state.payroll.ownerAccessDeniedAt).toBeDefined();
    expect(state.payroll.isActive).toBe(true);
    expect(await pendingFunctions(t)).toEqual([
      "github/ownerAccess:checkInstallationOwner",
    ]);

    await runConfirmation(t);
    state = await read();
    expect(state.payroll).toMatchObject({
      isActive: false,
      isActiveBeforeAccessRevocation: true,
    });
    expect(state.payroll.githubAccessRevokedAt).toBeDefined();
    expect(state.repository).toEqual(before.repository);
    expect(
      await (
        await asUser(t, userId)
      ).query(api.repoIndexing.query.getFileList, { repositoryId: payrollId }),
    ).toEqual([]);

    // The next run is a day after the first one, not after the confirmation.
    setOwnerPermission("admin", PAYROLL);
    await runDailyCheck(t);
    state = await read();
    expect(state.payroll.isActive).toBe(true);
    expect(state.payroll.githubAccessRevokedAt).toBeUndefined();
    expect(state.payroll.ownerAccessDeniedAt).toBeUndefined();
  });

  it("never pauses the installation, whatever the owner is denied", async () => {
    const { t, userId, read } = await setUp();
    setOwnerPermission("none");
    // Nothing is connected here, and the first repository is only readable.
    await insertInstallation(t, userId, {
      installationId: INSTALLATION_ID + 1,
    });

    for (let day = 0; day < 3; day++) {
      await runDailyCheck(t);
      await runConfirmation(t);
    }

    const { repository, payroll } = await read();
    expect(repository.isActive).toBe(false);
    expect(payroll.isActive).toBe(false);
    expect(requestedUrls).not.toContain("/installation/repositories");
    const installations = await (
      await asUser(t, userId)
    ).query(api.github.query.getUserInstallations, {});
    expect(installations).toHaveLength(2);
    expect(
      installations.map((installation) => installation.reconciliationPending),
    ).toEqual([false, false]);
  });

  it("does not count a second denial that arrives before the confirmation delay", async () => {
    const { t, read } = await setUp();
    await runDailyCheck(t);
    vi.advanceTimersByTime(OWNER_ACCESS_CONFIRMATION_DELAY_MS - 60_000);
    await t.mutation(internal.github.ownerAccess.checkInstallationOwner, {
      installationId: INSTALLATION_ID,
      githubAccountId: OWNER_ACCOUNT_ID,
    });
    await runScheduledCheck(t);

    // The second one reads the denied repository's current name first.
    expect(requestedUrls).toHaveLength(7);
    expect((await read()).payroll.isActive).toBe(true);
  });

  it("confirms a denial by ID, in case a rename was missed", async () => {
    const { t, read } = await setUp();
    replies.names = { ...replies.names, 9002: "acme/salaries" };
    setOwnerPermission("write", "acme/salaries");

    await runDailyCheck(t);
    expect((await read()).payroll.ownerAccessDeniedAt).toBeDefined();
    await runConfirmation(t);

    const { payroll } = await read();
    expect(payroll.isActive).toBe(true);
    expect(payroll.ownerAccessDeniedAt).toBeUndefined();
  });

  it("forgets a single denial once GitHub grants access again", async () => {
    const { t, read } = await setUp();
    await runDailyCheck(t);
    setOwnerPermission("write", PAYROLL);
    await runConfirmation(t);

    const { payroll } = await read();
    expect(payroll.ownerAccessDeniedAt).toBeUndefined();
    expect(payroll.isActive).toBe(true);
  });

  it.each([
    ["a GitHub server error", { status: 500 }],
    ["a rate limit", { status: 429 }],
    ["a plain refusal", { status: 403 }],
    ["a missing repository", { status: 404 }],
    ["an unrecognized permission", { status: 200, body: { permission: "" } }],
  ])("never pauses on %s, even after a denial", async (_name, answer) => {
    const { t, read } = await setUp();
    await runDailyCheck(t);
    replies.permission = { ...replies.permission, [PAYROLL]: answer };
    await runConfirmation(t);
    for (let day = 0; day < 2; day++) await runDailyCheck(t);

    expect((await read()).payroll.isActive).toBe(true);
    expect(
      requestedUrls.filter((url) => url.includes(PAYROLL)).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it("never pauses, and stays due, when the installation token cannot be minted", async () => {
    const { t, read } = await setUp();
    const before = await read();
    vi.spyOn(githubHelpers, "getInstallationToken").mockRejectedValue(
      new Error("GitHub installation token request failed (HTTP 403)"),
    );

    for (let day = 0; day < 3; day++) await runDailyCheck(t);

    expect(await read()).toEqual(before);
  });

  it("does not turn a repository its owner had paused back on", async () => {
    const { t, payrollId, read } = await setUp();
    await t.run(async (ctx) => ctx.db.patch(payrollId, { isActive: false }));
    await pausePayroll(t);
    expect((await read()).payroll.githubAccessRevokedAt).toBeDefined();

    setOwnerPermission("write", PAYROLL);
    await runDailyCheck(t);

    const { payroll } = await read();
    expect(payroll.githubAccessRevokedAt).toBeUndefined();
    expect(payroll.isActive).toBe(false);
  });

  it("asks by ID about a repository its owner had paused before a rename", async () => {
    const { t, payrollId, read } = await setUp();
    await t.run(async (ctx) => ctx.db.patch(payrollId, { isActive: false }));
    replies.names = { ...replies.names, 9002: "acme/salaries" };
    setOwnerPermission("write", "acme/salaries");

    await pausePayroll(t);

    expect((await read()).payroll.githubAccessRevokedAt).toBeUndefined();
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

  it("reaches and restores repositories in bounded pages without a reconciliation", async () => {
    const { t, userId, read } = await setUp();
    const count = OWNER_ACCESS_REPOSITORY_PAGE_SIZE * 3;
    const ids: Array<Id<"repositories">> = [];
    for (let index = 0; index < count; index++) {
      const githubRepo = `acme/repo-${index}`;
      setOwnerPermission("read", githubRepo);
      replies.names = { ...replies.names, [9100 + index]: githubRepo };
      ids.push(
        await insertRepository(t, userId, {
          id: 9100 + index,
          full_name: githubRepo,
        }),
      );
    }
    const readActive = async () =>
      await t.run(async (ctx) =>
        (await Promise.all(ids.map((id) => ctx.db.get(id)))).filter(
          (repository) => repository!.isActive,
        ),
      );

    await runDailyCheck(t);
    // Four pages: one login lookup each, one request per repository.
    expect(requestedUrls).toHaveLength(4 + count + 2);
    await runConfirmation(t);
    expect(await readActive()).toHaveLength(0);

    for (let index = 0; index < count; index++) {
      setOwnerPermission("write", `acme/repo-${index}`);
    }
    await runDailyCheck(t);
    expect(await readActive()).toHaveLength(count);
    expect(
      (await read()).installation.repositoryAccessReconciliationEpoch,
    ).toBeUndefined();
  });

  it("checks at once when GitHub reports a change for the bound owner only", async () => {
    const { t, read } = await setUp();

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

    expect((await read()).payroll.ownerAccessDeniedAt).toBeDefined();
  });
});

describe("restoring a paused repository of an organization", () => {
  it("asks by the repository's ID, not by a name another repository took over", async () => {
    const { t, read } = await setUp();
    await pausePayroll(t);
    replies.names = { ...replies.names, 9002: "acme/payroll-old" };
    setOwnerPermission("none", "acme/payroll-old");
    setOwnerPermission("admin", PAYROLL);

    await runDailyCheck(t);
    expect((await read()).payroll.isActive).toBe(false);

    setOwnerPermission("write", "acme/payroll-old");
    await runDailyCheck(t);
    expect((await read()).payroll).toMatchObject({
      isActive: true,
      githubRepo: "acme/payroll-old",
      githubRepositoryId: 9002,
    });
  });

  it("learns nothing about it while the owner is denied", async () => {
    const { t, read } = await setUp();
    await pausePayroll(t);
    const { payroll: before } = await read();
    replies.repositories = {
      status: 200,
      body: {
        repositories: [
          CONNECTED[0],
          {
            id: 9002,
            full_name: "acme/layoffs",
            visibility: "public",
            license: { key: "mit", spdx_id: "MIT" },
          },
        ],
      },
    };
    replies.names = { ...replies.names, 9002: "acme/layoffs" };
    setOwnerPermission("none", "acme/layoffs");

    await reconcile(t);
    await drainScheduledFunctions(t);

    const { payroll } = await read();
    expect(payroll.githubAccessReconciliationEpoch).toBeDefined();
    expect(payroll).toMatchObject({
      isActive: false,
      githubRepo: before.githubRepo,
      name: before.name,
      githubUrl: before.githubUrl,
      githubVisibility: before.githubVisibility,
    });
    expect(payroll.licenseKey).toBeUndefined();
  });

  it.each(["removed and added again", "uninstalled and installed again"])(
    "never comes back without asking when it was %s",
    async (how) => {
      const { t, userId, payrollId } = await setUp();
      let installationId = INSTALLATION_ID;
      if (how.startsWith("removed")) {
        await t.mutation(
          internal.repositories.internalMutation
            .pauseRepositoryAfterAccessRemoval,
          { installationId, githubRepositoryId: 9002 },
        );
      } else {
        await t.mutation(
          internal.github.internalMutation.beginInstallationAccessRemoval,
          { installationId, deleteInstallationAfterPause: true },
        );
        await drainScheduledFunctions(t);
        installationId += 1;
        await insertInstallation(t, userId, { installationId });
      }
      await reconcile(t, installationId);

      const readPayroll = async () =>
        (await t.run(async (ctx) => ctx.db.get(payrollId)))!;
      do {
        expect((await readPayroll()).isActive).toBe(false);
      } while (await runNextScheduledFunctions(t));
      const { repository } = await t.run(async (ctx) => ({
        repository: await ctx.db
          .query("repositories")
          .withIndex("by_installation", (q) =>
            q.eq("installationId", installationId),
          )
          .first(),
      }));
      expect(repository).toMatchObject({
        githubRepo: REPOSITORY,
        isActive: true,
      });

      // With access it is back as soon as the reconciliation ends.
      setOwnerPermission("write", PAYROLL);
      await reconcile(t, installationId);
      await drainScheduledFunctions(t);
      expect((await readPayroll()).isActive).toBe(true);
    },
  );

  it.each([
    ["the repository", { permission: { [PAYROLL]: { status: 403 } } }],
    ["the owner", { owner: { status: 403 } }],
  ])(
    "asks again within minutes when GitHub did not answer about %s",
    async (_name, outage: GitHubReplies) => {
      const { t, read } = await setUp();
      setOwnerPermission("write", PAYROLL);
      await runDailyCheck(t);
      await t.mutation(
        internal.repositories.internalMutation
          .pauseRepositoryAfterAccessRemoval,
        { installationId: INSTALLATION_ID, githubRepositoryId: 9002 },
      );
      const working = replies;
      replies = { ...replies, ...outage };
      await reconcile(t);
      await runScheduledCheck(t);
      let state = await read();
      expect(state.payroll.isActive).toBe(false);
      // The next daily run asks too, although the last answer is recent.
      expect(state.installation.ownerAccessCheckedAt).toBeUndefined();

      replies = working;
      await passMinutes(t, 5);
      state = await read();
      expect(state.payroll.isActive).toBe(true);
      expect(state.installation.ownerAccessCheckedAt).toBeDefined();
      expect(await pendingFunctions(t)).not.toContain(
        "github/ownerAccess:checkInstallationOwner",
      );
    },
  );

  it("goes on with the other pages when one is not answered", async () => {
    const { t, userId, read } = await setUp();
    const count = OWNER_ACCESS_REPOSITORY_PAGE_SIZE * 2;
    let lastId: Id<"repositories">;
    for (let index = 0; index < count; index++) {
      const githubRepo = `acme/repo-${index}`;
      setOwnerPermission("read", githubRepo);
      replies.names = { ...replies.names, [9100 + index]: githubRepo };
      lastId = await insertRepository(t, userId, {
        id: 9100 + index,
        full_name: githubRepo,
      });
    }
    const isLastActive = async () =>
      (await t.run(async (ctx) => ctx.db.get(lastId)))!.isActive;
    await pausePayroll(t);
    expect(await isLastActive()).toBe(false);

    setOwnerPermission("write", PAYROLL);
    setOwnerPermission("write", `acme/repo-${count - 1}`);
    vi.mocked(githubHelpers.getInstallationToken).mockRejectedValueOnce(
      new Error("GitHub installation token request failed (HTTP 502)"),
    );
    await runDailyCheck(t);
    expect((await read()).payroll.isActive).toBe(false);
    expect(await isLastActive()).toBe(true);

    await passMinutes(t, 5);
    expect((await read()).payroll.isActive).toBe(true);
  });

  it("stops asking again after three retries, until the next daily run", async () => {
    const { t } = await setUp();
    await pausePayroll(t);
    replies.permission = { ...replies.permission, [PAYROLL]: { status: 403 } };
    const countSweeps = () =>
      requestedUrls.filter((url) => url === `/user/${OWNER_ACCOUNT_ID}`).length;
    await runDailyCheck(t);
    requestedUrls = [];

    await passMinutes(t, 5);
    expect(countSweeps()).toBe(1);
    await passMinutes(t, 30);
    expect(countSweeps()).toBe(2);
    await passMinutes(t, 120);
    expect(countSweeps()).toBe(3);
    expect(await pendingFunctions(t)).toEqual([]);

    await runDailyCheck(t);
    expect(countSweeps()).toBe(4);
  });

  it("runs one chain of retries beside a confirmation", async () => {
    const { t } = await setUp();
    await pausePayroll(t);
    replies.permission = { ...replies.permission, [PAYROLL]: { status: 403 } };
    setOwnerPermission("none");
    requestedUrls = [];

    await runDailyCheck(t);
    for (let hour = 0; hour < 6; hour++) await passMinutes(t, 60);

    // The run, its confirmation and three retries.
    expect(
      requestedUrls.filter((url) => url === `/user/${OWNER_ACCOUNT_ID}`),
    ).toHaveLength(5);
  });

  it("does not ask about a repository that left the installation", async () => {
    const { t, read } = await setUp();
    replies.repositories = {
      status: 200,
      body: { repositories: [CONNECTED[0]] },
    };
    setOwnerPermission("admin", PAYROLL);
    await reconcile(t);
    await drainScheduledFunctions(t);
    requestedUrls = [];

    await runDailyCheck(t);

    expect(requestedUrls.join()).not.toMatch(/payroll|9002/);
    expect((await read()).payroll.isActive).toBe(false);
  });

  it("comes back by itself after a transfer to the owner's personal account", async () => {
    const { t, userId, read } = await setUp();
    await pausePayroll(t);
    await insertInstallation(t, userId, {
      installationId: INSTALLATION_ID + 1,
      targetType: "User",
    });
    replies.repositories = {
      status: 200,
      body: { repositories: [{ id: 9002, full_name: "owner/payroll" }] },
    };

    await reconcile(t, INSTALLATION_ID + 1);
    await drainScheduledFunctions(t);

    const { payroll } = await read();
    expect(payroll).toMatchObject({
      isActive: true,
      installationId: INSTALLATION_ID + 1,
      githubRepo: "owner/payroll",
    });
    expect(payroll.ownerAccessDeniedAt).toBeUndefined();
  });
});

describe("installations paused by the former installation-wide check", () => {
  async function setUpPaused() {
    const setup = await setUp();
    const { installation } = await setup.read();
    await setup.t.mutation(
      internal.github.internalMutation.beginInstallationAccessRemoval,
      { installationId: INSTALLATION_ID, deleteInstallationAfterPause: false },
    );
    await drainScheduledFunctions(setup.t);
    await setup.t.run(async (ctx) =>
      ctx.db.patch(installation._id, {
        ownerAccessDeniedAt: 1,
        ownerAccessRevokedAt: 2,
      }),
    );
    expect((await setup.read()).repository.isActive).toBe(false);
    return setup;
  }

  it("are released by the next run, with only the writable repositories", async () => {
    const { t, read } = await setUpPaused();

    await runDailyCheck(t);
    await drainScheduledFunctions(t);

    const { installation, repository, payroll } = await read();
    expect(installation.accessSuspendedAt).toBeUndefined();
    expect(installation.ownerAccessRevokedAt).toBeUndefined();
    expect(installation.ownerAccessDeniedAt).toBeUndefined();
    expect(installation.repositoryAccessReconciliationPhase).toBeUndefined();
    expect(repository.isActive).toBe(true);
    expect(payroll.isActive).toBe(false);
  });

  it("are released by an unsuspend event too", async () => {
    const { t, read } = await setUpPaused();

    await t.action(async (ctx) => {
      await handleInstallationEvent(ctx, {
        action: "unsuspend",
        installation: { id: INSTALLATION_ID },
      });
    });
    await drainScheduledFunctions(t);

    const { installation, repository, payroll } = await read();
    expect(installation.ownerAccessRevokedAt).toBeUndefined();
    expect(repository.isActive).toBe(true);
    expect(payroll.isActive).toBe(false);
  });

  it("stay paused until GitHub answers", async () => {
    const { t, read } = await setUpPaused();
    const before = await read();
    replies.owner = { status: 500 };

    await runDailyCheck(t);
    expect(await read()).toEqual(before);

    replies.owner = { status: 200, body: { login: "renamed-owner" } };
    await runDailyCheck(t);
    await drainScheduledFunctions(t);
    expect((await read()).repository.isActive).toBe(true);
  });
});
