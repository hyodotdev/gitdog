import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import schema from "../../../convex/schema";
import * as githubHelpers from "../../../convex/github/helpers";
import { asUser } from "../../helpers/auth";
import { runNextScheduledFunctions } from "../scheduling";

const modules = import.meta.glob("../../../convex/**/*.ts");
type Backend = ReturnType<typeof convexTest>;

const originalFetch = globalThis.fetch;
const assistantsOn = {
  issueAssistantEnabled: true,
  autoFormatIssue: true,
  autoAnswerQuestions: true,
  tagMaintainersForCodeChanges: true,
  discussionAssistantEnabled: true,
  autoFormatDiscussion: true,
  autoAnswerDiscussionQuestions: true,
  tagMaintainersForDiscussionCodeChanges: true,
  requireApproval: false,
  requireApprovalForDiscussions: false,
};
const assistantsOff = {
  ...assistantsOn,
  issueAssistantEnabled: false,
  discussionAssistantEnabled: false,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function insertIndexedRepository(
  t: Backend,
  settings: typeof assistantsOn,
) {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const userId = await ctx.db.insert("users", {});
    await ctx.db.insert("githubInstallations", {
      userId,
      installationId: 101,
      ownerGithubAccountId: "5001",
      ownershipVerifiedAt: now,
      accountLogin: "owner",
      accountType: "Organization",
      targetType: "Organization",
      createdAt: now,
      updatedAt: now,
    });
    const repositoryId = await ctx.db.insert("repositories", {
      userId,
      installationId: 101,
      githubRepositoryId: 1001,
      githubRepo: "owner/repo",
      githubRepoKey: "owner/repo",
      name: "repo",
      githubUrl: "https://github.com/owner/repo",
      defaultBranch: "main",
      isActive: true,
      indexVersion: 4,
      indexStatus: "completed",
      indexProgressAt: now,
      ragStatus: "completed",
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      indexSyncPending: false,
      settings,
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return { userId, repositoryId };
  });
}

function push(t: Backend) {
  return t.action(
    internal.repoIndexing.internalAction.triggerIncrementalIndex,
    {
      repositoryFullName: "owner/repo",
      installationId: 101,
      githubRepositoryId: 1001,
      reason: "push",
      source: { commitSha: "b".repeat(40), defaultBranch: "main" },
    },
  );
}

async function readState(t: Backend, repositoryId: Id<"repositories">) {
  return await t.run(async (ctx) => ({
    repository: (await ctx.db.get(repositoryId))!,
    logs: await ctx.db
      .query("repoIndexingLogs")
      .withIndex("by_repository", (q) => q.eq("repositoryId", repositoryId))
      .collect(),
    indexRuns: (
      await ctx.db.system.query("_scheduled_functions").collect()
    ).filter((job) => job.name === "repoIndexing/action:indexRepository"),
  }));
}

async function cancelScheduledFunctions(t: Backend) {
  await t.run(async (ctx) => {
    for (const job of await ctx.db.system
      .query("_scheduled_functions")
      .collect()) {
      if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
    }
  });
}

describe("indexing while no assistant uses the index", () => {
  it("defers pushes without starting a generation", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexedRepository(t, assistantsOff);

    expect(await push(t)).toEqual({
      success: false,
      error: "no assistant uses the repository index",
    });
    const first = await readState(t, repositoryId);
    expect(first.repository).toMatchObject({
      indexVersion: 4,
      indexStatus: "completed",
      ragStatus: "completed",
      indexSyncPending: false,
      indexSyncDeferred: true,
    });
    expect(first.logs.map((log) => log.message)).toEqual([
      "New commits are not indexed while the issue and discussion assistants are off",
    ]);
    expect(first.indexRuns).toHaveLength(0);

    // Later pushes find the marker and write nothing.
    await push(t);
    expect((await readState(t, repositoryId)).logs).toHaveLength(1);
  });

  it("indexes pushes while either assistant is on", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexedRepository(t, {
      ...assistantsOff,
      discussionAssistantEnabled: true,
    });

    expect(await push(t)).toEqual({ success: true, newVersion: 5 });
    const state = await readState(t, repositoryId);
    expect(state.repository.indexSyncDeferred).toBeUndefined();
    expect(state.indexRuns).toHaveLength(1);
    await cancelScheduledFunctions(t);
  });

  it("still runs a sync the owner asks for", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexedRepository(t, assistantsOff);

    expect(
      await t.mutation(internal.repoIndexing.mutation.prepareIncrementalIndex, {
        repositoryId,
        fullRebuild: true,
      }),
    ).toMatchObject({ success: true, newVersion: 5 });
    await cancelScheduledFunctions(t);
  });

  it("indexes the deferred pushes when an assistant is turned on", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexedRepository(
      t,
      assistantsOff,
    );
    await push(t);

    const owner = await asUser(t, userId);
    await owner.mutation(api.repositories.mutation.updateSettings, {
      repositoryId,
      settings: { ...assistantsOff, issueAssistantEnabled: true },
    });
    await runNextScheduledFunctions(t);

    const state = await readState(t, repositoryId);
    expect(state.repository).toMatchObject({
      indexVersion: 5,
      indexStatus: "pending",
      ragStatus: "pending",
    });
    expect(state.indexRuns).toHaveLength(1);

    // The generation that reads the tree consumes the marker.
    await t.mutation(internal.repoIndexing.mutation.updateIndexingStatus, {
      repositoryId,
      status: "indexing",
      expectedIndexVersion: 5,
    });
    expect(
      (await readState(t, repositoryId)).repository.indexSyncDeferred,
    ).toBeUndefined();
    await cancelScheduledFunctions(t);
  });

  it("does not index on enable when no push was deferred", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexedRepository(
      t,
      assistantsOff,
    );

    const owner = await asUser(t, userId);
    await owner.mutation(api.repositories.mutation.updateSettings, {
      repositoryId,
      settings: assistantsOn,
    });

    const scheduled = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(scheduled).toHaveLength(0);
    expect((await readState(t, repositoryId)).repository.indexVersion).toBe(4);
  });

  it("leaves the repository out of the periodic sync without asking GitHub", async () => {
    const t = convexTest(schema, modules);
    await insertIndexedRepository(t, assistantsOff);
    const tokens = vi.spyOn(githubHelpers, "getRepositoryInstallationToken");
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect(
      await t.action(
        internal.repoIndexing.internalAction.dailySyncAllRepositories,
        {},
      ),
    ).toEqual({ total: 1, scheduled: 0, skipped: 1, hasMore: false });
    expect(tokens).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pushes after a failed file index", () => {
  it("start one incremental attempt per push", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexedRepository(t, assistantsOn);
    const failIndex = () =>
      t.run((ctx) =>
        ctx.db.patch(repositoryId, {
          indexStatus: "failed",
          ragStatus: "pending",
        }),
      );
    await failIndex();

    expect(await push(t)).toEqual({ success: true, newVersion: 5 });
    const retried = await readState(t, repositoryId);
    expect(retried.repository.ragFullRebuildRequested).toBeUndefined();
    expect(retried.indexRuns).toHaveLength(1);

    await cancelScheduledFunctions(t);
    await failIndex();
    expect((await readState(t, repositoryId)).indexRuns).toHaveLength(1);
    expect(await push(t)).toEqual({ success: true, newVersion: 6 });
    expect((await readState(t, repositoryId)).indexRuns).toHaveLength(2);
    await cancelScheduledFunctions(t);
  });
});
