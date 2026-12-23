import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { RAG_OLD_CHUNK_CLEANUP_BATCH_SIZE } from "../../../convex/ragV2/chunkBudget";
import schema from "../../../convex/schema";
import { RAG_CHUNKER_VERSION } from "../../../convex/ragV2/chunkPaths";
import {
  FILE_MAP_RANGE_SCAN_LIMIT,
  OLD_INDEXING_LOG_CLEANUP_BATCH_SIZE,
  REFERENCED_BLOB_RECHECK_MS,
} from "../../../convex/repoIndexing/mutation";
import { REMOVED_FILE_MAP_VERSION } from "../../../convex/repoIndexing/fileMaps";

const modules = import.meta.glob("../../../convex/**/*.ts");
type Backend = ReturnType<typeof convexTest>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function insertIndexingRepository(t: Backend) {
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
      isActive: true,
      indexVersion: 4,
      indexStatus: "indexing",
      indexProgressAt: now,
      indexIdentityVerifiedVersion: 4,
      indexIdentityVerifiedInstallationId: 101,
      indexIdentityVerifiedGithubRepositoryId: 1001,
      indexIdentityVerifiedGithubRepo: "owner/repo",
      ragStatus: "pending",
      ragTotalChunks: 0,
      ragIndexedChunks: 0,
      ragFailedChunks: 0,
      ragChunkLayout: "path_v1",
      ragChunkerVersion: RAG_CHUNKER_VERSION,
      indexSyncPending: false,
      settings: {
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
      },
      monthlyActions: 0,
      lastResetAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return { userId, repositoryId };
  });
}

async function insertFileMap(
  t: Backend,
  repositoryId: Id<"repositories">,
  filePath: string,
  sha256: string,
  indexVersion = 3,
) {
  return await t.run(async (ctx) => {
    const now = Date.now();
    return await ctx.db.insert("repoFileMap", {
      repositoryId,
      filePath,
      sha256,
      language: "typescript",
      size: 10,
      isText: true,
      indexVersion,
      createdAt: now,
      updatedAt: now,
    });
  });
}

async function insertChunk(
  t: Backend,
  repositoryId: Id<"repositories">,
  path: string,
) {
  await t.run(async (ctx) => {
    const now = Date.now();
    await ctx.db.insert("repoChunks", {
      repositoryId,
      repositoryIndexKey: `${repositoryId}:3`,
      chunkId: `${path}#1#1`,
      path,
      language: "typescript",
      code: "x",
      startLine: 1,
      endLine: 1,
      symbols: [],
      searchableText: "x",
      contentHash: "h",
      indexVersion: 3,
      createdAt: now,
      updatedAt: now,
    });
  });
}

function publication(userId: Id<"users">, repositoryId: Id<"repositories">) {
  return {
    repositoryId,
    expectedUserId: userId,
    expectedInstallationId: 101,
    expectedGithubRepositoryId: 1001,
    expectedGithubRepo: "owner/repo",
    expectedIndexVersion: 4,
  };
}

function treeFile(filePath: string, sha256: string) {
  return { filePath, sha256, language: "typescript", size: 10, isText: true };
}

async function readFileMaps(t: Backend, repositoryId: Id<"repositories">) {
  return await t.run((ctx) =>
    ctx.db
      .query("repoFileMap")
      .withIndex("by_repository_and_path", (q) =>
        q.eq("repositoryId", repositoryId),
      )
      .collect(),
  );
}

async function cancelScheduledFunctions(t: Backend) {
  await t.run(async (ctx) => {
    for (const job of await ctx.db.system
      .query("_scheduled_functions")
      .take(100)) {
      if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
    }
  });
}

describe("path-ordered file map diff", () => {
  it("writes nothing for unchanged maps and reports changed and new paths", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "a/same.ts", "sha-same");
    await insertFileMap(t, repositoryId, "b/edited.ts", "sha-old");
    const before = await readFileMaps(t, repositoryId);

    const result = await t.mutation(
      internal.repoIndexing.mutation.diffFileMapRange,
      {
        ...publication(userId, repositoryId),
        files: [
          treeFile("a/added.ts", "sha-added"),
          treeFile("a/same.ts", "sha-same"),
          treeFile("b/edited.ts", "sha-new"),
        ],
        toEnd: true,
      },
    );

    expect(result).toEqual({ changedPaths: ["a/added.ts", "b/edited.ts"] });
    expect(await readFileMaps(t, repositoryId)).toEqual(before);
  });

  it("marks only the stored paths of its range that left the tree", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    for (const path of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]) {
      await insertFileMap(t, repositoryId, path, `sha-${path}`);
    }

    // The page covers (a.ts, e.ts]: c.ts and d.ts are gone, a.ts and f.ts
    // belong to the pages around it.
    const result = await t.mutation(
      internal.repoIndexing.mutation.diffFileMapRange,
      {
        ...publication(userId, repositoryId),
        afterPath: "a.ts",
        files: [treeFile("b.ts", "sha-b.ts"), treeFile("e.ts", "sha-e.ts")],
        toEnd: false,
      },
    );

    expect(result).toEqual({ changedPaths: [] });
    expect(
      (await readFileMaps(t, repositoryId)).map((map) => [
        map.filePath,
        map.indexVersion,
      ]),
    ).toEqual([
      ["a.ts", 3],
      ["b.ts", 3],
      ["c.ts", REMOVED_FILE_MAP_VERSION],
      ["d.ts", REMOVED_FILE_MAP_VERSION],
      ["e.ts", 3],
      ["f.ts", 3],
    ]);
  });

  it("marks every stored path after the last page of the tree", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "kept.ts", "sha-kept");
    await insertFileMap(t, repositoryId, "z/removed.ts", "sha-removed");

    await t.mutation(internal.repoIndexing.mutation.diffFileMapRange, {
      ...publication(userId, repositoryId),
      files: [treeFile("kept.ts", "sha-kept")],
      toEnd: true,
    });
    expect(
      (await readFileMaps(t, repositoryId)).map((map) => map.indexVersion),
    ).toEqual([3, REMOVED_FILE_MAP_VERSION]);

    // An empty tree removes everything that is stored.
    await t.mutation(internal.repoIndexing.mutation.diffFileMapRange, {
      ...publication(userId, repositoryId),
      files: [],
      toEnd: true,
    });
    expect(
      (await readFileMaps(t, repositoryId)).map((map) => map.indexVersion),
    ).toEqual([REMOVED_FILE_MAP_VERSION, REMOVED_FILE_MAP_VERSION]);
  });

  it("restores a path that an unfinished generation marked as removed", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    const mapId = await insertFileMap(
      t,
      repositoryId,
      "back.ts",
      "sha-back",
      REMOVED_FILE_MAP_VERSION,
    );

    const result = await t.mutation(
      internal.repoIndexing.mutation.diffFileMapRange,
      {
        ...publication(userId, repositoryId),
        files: [treeFile("back.ts", "sha-back")],
        toEnd: true,
      },
    );

    expect(result).toEqual({ changedPaths: [] });
    expect(await t.run((ctx) => ctx.db.get(mapId))).toMatchObject({
      indexVersion: 4,
    });
  });

  it("rejects files that are not in path order", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    const mapId = await insertFileMap(t, repositoryId, "a.ts", "sha-a");

    await expect(
      t.mutation(internal.repoIndexing.mutation.diffFileMapRange, {
        ...publication(userId, repositoryId),
        files: [treeFile("b.ts", "sha-b"), treeFile("a.ts", "sha-a")],
        toEnd: true,
      }),
    ).rejects.toThrow("not in path order");
    await expect(
      t.mutation(internal.repoIndexing.mutation.diffFileMapRange, {
        ...publication(userId, repositoryId),
        afterPath: "b.ts",
        files: [treeFile("a.ts", "sha-a")],
        toEnd: true,
      }),
    ).rejects.toThrow("not in path order");
    expect(await t.run((ctx) => ctx.db.get(mapId))).toMatchObject({
      indexVersion: 3,
    });
  });

  it("refuses path-ordered work for a generation it does not own", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    const mapId = await insertFileMap(t, repositoryId, "gone.ts", "sha-gone");

    expect(
      await t.mutation(internal.repoIndexing.mutation.diffFileMapRange, {
        ...publication(userId, repositoryId),
        expectedIndexVersion: 3,
        files: [],
        toEnd: true,
      }),
    ).toBe("stale");
    expect(await t.run((ctx) => ctx.db.get(mapId))).toMatchObject({
      indexVersion: 3,
    });
  });

  it("resumes a range that holds more maps than one transaction scans", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    const removedCount = FILE_MAP_RANGE_SCAN_LIMIT + 3;
    const removedPath = (index: number) =>
      `removed/${String(index).padStart(4, "0")}.ts`;
    await t.run(async (ctx) => {
      const now = Date.now();
      for (let index = 0; index < removedCount; index++) {
        await ctx.db.insert("repoFileMap", {
          repositoryId,
          filePath: removedPath(index),
          sha256: `sha-${index}`,
          size: 10,
          isText: true,
          indexVersion: 3,
          createdAt: now,
          updatedAt: now,
        });
      }
    });
    await insertFileMap(t, repositoryId, "a/same.ts", "sha-same");
    await insertFileMap(t, repositoryId, "z/same.ts", "sha-same");
    const files = [
      treeFile("a/same.ts", "sha-same"),
      treeFile("z/added.ts", "sha-added"),
      treeFile("z/same.ts", "sha-same"),
    ];

    const first = await t.mutation(
      internal.repoIndexing.mutation.diffFileMapRange,
      { ...publication(userId, repositoryId), files, toEnd: true },
    );
    // The scan ended inside the removed paths, one map after a/same.ts.
    expect(first).toEqual({
      changedPaths: [],
      resumeAfter: removedPath(FILE_MAP_RANGE_SCAN_LIMIT - 2),
    });

    const second = await t.mutation(
      internal.repoIndexing.mutation.diffFileMapRange,
      {
        ...publication(userId, repositoryId),
        afterPath: removedPath(FILE_MAP_RANGE_SCAN_LIMIT - 2),
        files: files.slice(1),
        toEnd: true,
      },
    );
    expect(second).toEqual({ changedPaths: ["z/added.ts"] });

    const maps = await readFileMaps(t, repositoryId);
    expect(
      maps.filter((map) => map.indexVersion === REMOVED_FILE_MAP_VERSION),
    ).toHaveLength(removedCount);
    expect(
      maps
        .filter((map) => map.indexVersion !== REMOVED_FILE_MAP_VERSION)
        .map((map) => map.filePath),
    ).toEqual(["a/same.ts", "z/same.ts"]);
  });

  it("deletes only the marked maps at cleanup and publishes the path layout", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "kept.ts", "sha-kept", 2);
    await insertFileMap(
      t,
      repositoryId,
      "removed.ts",
      "sha-removed",
      REMOVED_FILE_MAP_VERSION,
    );
    await insertChunk(t, repositoryId, "kept.ts");
    await insertChunk(t, repositoryId, "removed.ts");

    const result = await t.mutation(
      internal.repoIndexing.mutation.continueFileMapCleanup,
      {
        repositoryId,
        expectedIndexVersion: 4,
        totalFiles: 1,
        pathOrdered: true,
      },
    );
    expect(result).toMatchObject({ accepted: true, completed: true });

    const state = await t.run(async (ctx) => ({
      repository: await ctx.db.get(repositoryId),
      chunks: await ctx.db
        .query("repoChunks")
        .withIndex("by_repository", (q) => q.eq("repositoryId", repositoryId))
        .collect(),
    }));
    expect(state.repository).toMatchObject({
      indexStatus: "completed",
      fileMapLayout: "path_v1",
    });
    expect(
      (await readFileMaps(t, repositoryId)).map((map) => [
        map.filePath,
        map.indexVersion,
      ]),
    ).toEqual([["kept.ts", 2]]);
    expect(state.chunks.map((chunk) => chunk.path)).toEqual(["kept.ts"]);
    await cancelScheduledFunctions(t);
  });

  it("reads maps of every generation only once the path layout is published", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "old.ts", "sha-old", 2);
    await insertFileMap(t, repositoryId, "new.ts", "sha-new", 4);
    await t.run(async (ctx) => {
      for (const map of await ctx.db.query("repoFileMap").collect()) {
        await ctx.db.patch(map._id, { ragPending: true });
      }
    });
    const read = async () => ({
      paths: (
        await t.query(
          internal.repoIndexing.internalQuery.getRepositoryFilePathsPage,
          { repositoryId, indexVersion: 4 },
        )
      ).paths,
      pending: (
        await t.query(
          internal.repoIndexing.internalQuery.getRepositoryFilesPage,
          { repositoryId, indexVersion: 4, pendingOnly: true },
        )
      ).files.map((file) => file.path),
    });

    expect(await read()).toEqual({ paths: ["new.ts"], pending: ["new.ts"] });

    await t.run((ctx) =>
      ctx.db.patch(repositoryId, { fileMapLayout: "path_v1" }),
    );
    expect(await read()).toEqual({
      paths: ["new.ts", "old.ts"],
      pending: ["new.ts", "old.ts"],
    });
  });
});

describe("unchanged file reuse", () => {
  it("moves unchanged maps to the new generation and reports changed paths", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    const sameId = await insertFileMap(t, repositoryId, "same.ts", "sha-same");
    await insertFileMap(t, repositoryId, "edited.ts", "sha-old");

    const result = await t.mutation(
      internal.repoIndexing.mutation.reuseUnchangedFileMaps,
      {
        ...publication(userId, repositoryId),
        files: [
          {
            filePath: "same.ts",
            sha256: "sha-same",
            language: "typescript",
            size: 10,
            isText: true,
          },
          {
            filePath: "edited.ts",
            sha256: "sha-new",
            language: "typescript",
            size: 10,
            isText: true,
          },
          {
            filePath: "added.ts",
            sha256: "sha-added",
            language: "typescript",
            size: 10,
            isText: true,
          },
        ],
      },
    );

    expect(result).toEqual({ changedPaths: ["edited.ts", "added.ts"] });
    const same = await t.run((ctx) => ctx.db.get(sameId));
    expect(same).toMatchObject({ indexVersion: 4, sha256: "sha-same" });
    expect(same?.ragPending).toBeUndefined();
  });

  it("refuses work for a generation it does not own", async () => {
    const t = convexTest(schema, modules);
    const { userId, repositoryId } = await insertIndexingRepository(t);
    const mapId = await insertFileMap(t, repositoryId, "same.ts", "sha-same");
    const result = await t.mutation(
      internal.repoIndexing.mutation.reuseUnchangedFileMaps,
      {
        ...publication(userId, repositoryId),
        expectedIndexVersion: 3,
        files: [
          {
            filePath: "same.ts",
            sha256: "sha-same",
            language: "typescript",
            size: 10,
            isText: true,
          },
        ],
      },
    );
    expect(result).toBe("stale");
    expect(await t.run((ctx) => ctx.db.get(mapId))).toMatchObject({
      indexVersion: 3,
    });
  });

  it("flags only new or edited paths for re-chunking", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "edited.ts", "sha-old");
    for (const [filePath, sha256] of [
      ["edited.ts", "sha-new"],
      ["added.bin", "sha-bin"],
    ]) {
      await t.mutation(internal.repoIndexing.mutation.mapFile, {
        repositoryId,
        filePath,
        sha256,
        size: 10,
        isText: false,
        indexVersion: 4,
      });
    }
    const maps = await t.run((ctx) =>
      ctx.db
        .query("repoFileMap")
        .withIndex("by_repository", (q) => q.eq("repositoryId", repositoryId))
        .collect(),
    );
    expect(maps.map((map) => [map.filePath, map.ragPending]).sort()).toEqual([
      ["added.bin", true],
      ["edited.ts", true],
    ]);
  });

  it("removes the chunks of paths that left the tree with their map rows", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "kept.ts", "sha-kept", 4);
    await insertFileMap(t, repositoryId, "removed.ts", "sha-removed", 3);
    await insertChunk(t, repositoryId, "kept.ts");
    await insertChunk(t, repositoryId, "removed.ts");

    const result = await t.mutation(
      internal.repoIndexing.mutation.continueFileMapCleanup,
      { repositoryId, expectedIndexVersion: 4, totalFiles: 1 },
    );
    expect(result).toMatchObject({ accepted: true, completed: true });

    const state = await t.run(async (ctx) => ({
      maps: await ctx.db
        .query("repoFileMap")
        .withIndex("by_repository", (q) => q.eq("repositoryId", repositoryId))
        .collect(),
      chunks: await ctx.db
        .query("repoChunks")
        .withIndex("by_repository", (q) => q.eq("repositoryId", repositoryId))
        .collect(),
    }));
    expect(state.maps.map((map) => map.filePath)).toEqual(["kept.ts"]);
    expect(state.chunks.map((chunk) => chunk.path)).toEqual(["kept.ts"]);
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system
        .query("_scheduled_functions")
        .take(100)) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  });

  it("logs cleanup progress only when another 2,000 entries are gone", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    // One path whose chunks need more than one pass deletes no entry yet.
    await insertFileMap(t, repositoryId, "a-large.ts", "sha-large", 3);
    for (let index = 0; index <= RAG_OLD_CHUNK_CLEANUP_BATCH_SIZE; index++) {
      await insertChunk(t, repositoryId, "a-large.ts");
    }
    for (let index = 0; index < 110; index++) {
      await insertFileMap(t, repositoryId, `b-${index}.ts`, "sha", 3);
    }
    const cleanUp = async (deletedTotal: number) => {
      const result = await t.mutation(
        internal.repoIndexing.mutation.continueFileMapCleanup,
        { repositoryId, expectedIndexVersion: 4, totalFiles: 0, deletedTotal },
      );
      expect(result).toMatchObject({ accepted: true, hasMore: true });
      await cancelScheduledFunctions(t);
      return await t.run(async (ctx) =>
        (await ctx.db.query("repoIndexingLogs").collect()).map(
          (log) => log.message,
        ),
      );
    };

    expect(await cleanUp(0)).toEqual([]);
    expect(await cleanUp(1950)).toEqual([
      "Cleaning up previous index data... 2050 stale entries removed",
    ]);
  });

  it("deletes the logs of earlier generations when a generation completes", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    const earlierLogs = OLD_INDEXING_LOG_CLEANUP_BATCH_SIZE + 5;
    await t.run(async (ctx) => {
      const insertLog = (indexVersion: number, message: string) =>
        ctx.db.insert("repoIndexingLogs", {
          repositoryId,
          indexVersion,
          level: "info",
          message,
          createdAt: Date.now(),
        });
      for (let index = 0; index < earlierLogs; index++) {
        await insertLog(index % 4, `earlier ${index}`);
      }
      await insertLog(4, "current");
    });
    const readLogs = () =>
      t.run((ctx) =>
        ctx.db
          .query("repoIndexingLogs")
          .withIndex("by_repository", (q) => q.eq("repositoryId", repositoryId))
          .collect(),
      );

    await t.mutation(internal.repoIndexing.mutation.continueFileMapCleanup, {
      repositoryId,
      expectedIndexVersion: 4,
      totalFiles: 0,
    });
    const afterCompletion = await readLogs();
    expect(afterCompletion.filter((log) => log.indexVersion < 4)).toHaveLength(
      5,
    );
    expect(
      afterCompletion
        .filter((log) => log.indexVersion === 4)
        .map((log) => log.message),
    ).toEqual([
      "current",
      "Cleanup completed; repository indexing finished with 0 files",
    ]);
    const continuation = await t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).find(
        (job) => job.name === "repoIndexing/mutation:cleanupOldIndexingLogs",
      ),
    );
    expect(continuation?.args).toEqual([
      { repositoryId, beforeIndexVersion: 4 },
    ]);

    expect(
      await t.mutation(internal.repoIndexing.mutation.cleanupOldIndexingLogs, {
        repositoryId,
        beforeIndexVersion: 4,
      }),
    ).toBe(5);
    expect((await readLogs()).map((log) => log.indexVersion)).toEqual([4, 4]);
    await cancelScheduledFunctions(t);
  });

  it("marks an owner-requested sync as a full chunk rebuild", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await t.run((ctx) =>
      ctx.db.patch(repositoryId, {
        indexStatus: "completed",
        ragStatus: "completed",
      }),
    );
    const prepared = await t.mutation(
      internal.repoIndexing.mutation.prepareIncrementalIndex,
      { repositoryId, fullRebuild: true },
    );
    expect(prepared.success).toBe(true);
    expect(await t.run((ctx) => ctx.db.get(repositoryId))).toMatchObject({
      ragFullRebuildRequested: true,
    });
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system
        .query("_scheduled_functions")
        .take(100)) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  });

  it("evicts every stale blob of a cleanup run in one mutation", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "kept.ts", "sha-kept", 4);
    const storageIds = await t.run(async (ctx) => {
      const old = Date.now() - 8 * 24 * 60 * 60 * 1_000;
      const ids = [];
      for (const sha256 of ["sha-kept", "sha-gone-1", "sha-gone-2"]) {
        const storageId = await ctx.storage.store(new Blob([sha256]));
        ids.push(storageId);
        await ctx.db.insert("repoFileBlobs", {
          sha256,
          storageId,
          size: sha256.length,
          createdAt: old,
          lastAccessedAt: old,
          accessCount: 1,
        });
      }
      await ctx.db.insert("repoFileBlobs", {
        sha256: "sha-recent",
        storageId: await ctx.storage.store(new Blob(["recent"])),
        size: 6,
        createdAt: old,
        lastAccessedAt: Date.now(),
        accessCount: 1,
      });
      return ids;
    });

    expect(
      await t.action(
        internal.repoIndexing.internalAction.cleanupOldFileCache,
        {},
      ),
    ).toEqual({ checked: 3, deleted: 2 });

    const state = await t.run(async (ctx) => ({
      blobs: (await ctx.db.query("repoFileBlobs").collect()).map(
        (blob) => blob.sha256,
      ),
      urls: await Promise.all(
        storageIds.map((storageId) => ctx.storage.getUrl(storageId)),
      ),
    }));
    expect(state.blobs.sort()).toEqual(["sha-kept", "sha-recent"]);
    expect(state.urls).toEqual([expect.any(String), null, null]);
  });

  it("rechecks a referenced stale blob only after a long interval", async () => {
    const t = convexTest(schema, modules);
    const { repositoryId } = await insertIndexingRepository(t);
    await insertFileMap(t, repositoryId, "kept.ts", "sha-kept", 4);
    const blobId = await t.run(async (ctx) => {
      const old = Date.now() - 8 * 24 * 60 * 60 * 1_000;
      return await ctx.db.insert("repoFileBlobs", {
        sha256: "sha-kept",
        storageId: await ctx.storage.store(new Blob(["x"])),
        size: 1,
        createdAt: old,
        lastAccessedAt: old,
        accessCount: 1,
      });
    });
    const threshold = Date.now() - 7 * 24 * 60 * 60 * 1_000;
    expect(
      await t.mutation(internal.repoIndexing.mutation.deleteStaleFileBlobs, {
        threshold,
      }),
    ).toEqual({ checked: 1, deleted: 0 });
    const blob = await t.run((ctx) => ctx.db.get(blobId));
    expect(blob?.lastAccessedAt).toBeGreaterThanOrEqual(
      Date.now() + REFERENCED_BLOB_RECHECK_MS - 1_000,
    );
    expect(
      await t.mutation(internal.repoIndexing.mutation.deleteStaleFileBlobs, {
        threshold,
      }),
    ).toEqual({ checked: 0, deleted: 0 });
  });
});
