import { internalQuery, type QueryCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { v } from "convex/values";
import { readRepositoryAiAccessSnapshot } from "../repositories/aiReadiness";
import {
  getIncrementalIndexEligibility,
  hasIncrementalIndexWorkInProgress,
  usesRepositoryIndex,
} from "./readiness";
import { isCurrentFileMap, REMOVED_FILE_MAP_VERSION } from "./fileMaps";

interface RepositoryFilePageItem {
  path: string;
  url: string | null;
  language: string | undefined;
  size: number;
  isText: boolean;
  // Pending-only pages also list paths without chunkable content so their
  // previous chunks are removed.
  hasBlob?: boolean;
}

/** Whether every stored file map is current, so readers ignore generations. */
function usesPathFileMapLayout(repository: Doc<"repositories">): boolean {
  return repository.fileMapLayout === "path_v1";
}

/** The file maps AI may read for the repository's current generation. */
function queryCurrentFileMaps(
  ctx: QueryCtx,
  repository: Doc<"repositories">,
  indexVersion: number,
) {
  return usesPathFileMapLayout(repository)
    ? ctx.db
        .query("repoFileMap")
        .withIndex("by_repository_and_path", (q) =>
          q.eq("repositoryId", repository._id),
        )
        // A path that left the tree waits here for the generation's cleanup.
        .filter((q) => q.neq(q.field("indexVersion"), REMOVED_FILE_MAP_VERSION))
    : ctx.db
        .query("repoFileMap")
        .withIndex("by_index_version", (q) =>
          q.eq("repositoryId", repository._id).eq("indexVersion", indexVersion),
        );
}

interface RepositoryFilesPage {
  files: Array<RepositoryFilePageItem>;
  cursor: string | null;
  hasMore: boolean;
}

export type ActiveRepositoryRecoveryPage = {
  repositories: Array<
    Pick<
      Doc<"repositories">,
      | "_id"
      | "githubRepo"
      | "githubRepositoryId"
      | "isActive"
      | "updatedAt"
      | "indexVersion"
      | "indexStatus"
      | "ragStatus"
      | "indexProgressAt"
      | "indexRateLimitRetryAt"
      | "indexWatchdogToken"
      | "indexWatchdogScheduleId"
    >
  >;
  cursor: string | null;
  hasMore: boolean;
};

/** Read one bounded page for the watchdog-enrollment sweep. */
export const getActiveRepositoryRecoveryPage = internalQuery({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<ActiveRepositoryRecoveryPage> => {
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 25), 1), 50);
    if (args.cursor === undefined) {
      // Only repositories with index work in progress can need a watchdog,
      // so an idle deployment reads nothing here.
      const ranges = await Promise.all([
        ...(["pending", "indexing"] as const).map((indexStatus) =>
          ctx.db
            .query("repositories")
            .withIndex("by_active_and_index_status", (q) =>
              q.eq("isActive", true).eq("indexStatus", indexStatus),
            )
            .take(limit + 1),
        ),
        ...(["pending", "indexing"] as const).map((ragStatus) =>
          ctx.db
            .query("repositories")
            .withIndex("by_active_and_rag_status", (q) =>
              q.eq("isActive", true).eq("ragStatus", ragStatus),
            )
            .take(limit + 1),
        ),
      ]);
      if (ranges.every((range) => range.length <= limit)) {
        const seen = new Set<string>();
        const repositories = ranges
          .flat()
          .filter((repository) => {
            if (seen.has(repository._id)) return false;
            seen.add(repository._id);
            return hasIncrementalIndexWorkInProgress(repository);
          })
          .map(toRecoveryRepository);
        return { repositories, cursor: null, hasMore: false };
      }
      // Too many in-progress repositories for one bounded read: fall back to
      // the paginated sweep of every active repository.
    }
    const page = await ctx.db
      .query("repositories")
      .withIndex("by_active", (q) => q.eq("isActive", true))
      .paginate({
        numItems: limit,
        cursor: args.cursor ?? null,
      });

    return {
      repositories: page.page.map(toRecoveryRepository),
      cursor: page.isDone ? null : page.continueCursor,
      hasMore: !page.isDone,
    };
  },
});

function toRecoveryRepository(
  repository: Doc<"repositories">,
): ActiveRepositoryRecoveryPage["repositories"][number] {
  return {
    _id: repository._id,
    githubRepo: repository.githubRepo,
    githubRepositoryId: repository.githubRepositoryId,
    isActive: repository.isActive,
    updatedAt: repository.updatedAt,
    indexVersion: repository.indexVersion,
    indexStatus: repository.indexStatus,
    ragStatus: repository.ragStatus,
    indexProgressAt: repository.indexProgressAt,
    ...(repository.indexRateLimitRetryAt === undefined
      ? {}
      : { indexRateLimitRetryAt: repository.indexRateLimitRetryAt }),
    ...(repository.indexWatchdogToken === undefined
      ? {}
      : { indexWatchdogToken: repository.indexWatchdogToken }),
    ...(repository.indexWatchdogScheduleId === undefined
      ? {}
      : { indexWatchdogScheduleId: repository.indexWatchdogScheduleId }),
  };
}

/** Read one exact bounded page after validating repository generation ownership. */
export const getIndexTreeSnapshotPage = internalQuery({
  args: {
    repositoryId: v.id("repositories"),
    expectedIndexVersion: v.number(),
    snapshotId: v.id("repoTreeSnapshots"),
    pageIndex: v.number(),
    // The last path of the page before, when the caller already read it.
    previousPath: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!Number.isSafeInteger(args.pageIndex) || args.pageIndex < 0) {
      return null;
    }

    const [repository, snapshot] = await Promise.all([
      ctx.db.get(args.repositoryId),
      ctx.db.get(args.snapshotId),
    ]);
    if (
      !repository ||
      !snapshot ||
      repository.indexVersion !== args.expectedIndexVersion ||
      repository.indexStatus !== "indexing" ||
      repository.indexTreeSnapshotId !== args.snapshotId ||
      snapshot.repositoryId !== args.repositoryId ||
      snapshot.indexVersion !== args.expectedIndexVersion ||
      snapshot.status !== "ready"
    ) {
      return null;
    }

    if (snapshot.totalPages === 0) {
      return args.pageIndex === 0
        ? {
            snapshotId: snapshot._id,
            defaultBranch: snapshot.defaultBranch,
            commitSha: snapshot.commitSha,
            treeSha: snapshot.treeSha,
            totalFiles: 0,
            totalPages: 0,
            pageIndex: 0,
            files: [],
            pathOrdered: snapshot.pathOrdered === true,
          }
        : null;
    }
    if (args.pageIndex >= snapshot.totalPages) {
      return null;
    }

    const readPage = (pageIndex: number) =>
      ctx.db
        .query("repoTreeSnapshotPages")
        .withIndex("by_snapshot_and_page", (q) =>
          q.eq("snapshotId", args.snapshotId).eq("pageIndex", pageIndex),
        )
        .first();
    const page = await readPage(args.pageIndex);
    if (!page) {
      return null;
    }
    // A path-ordered page is compared with the stored maps after the last
    // path of the page before it.
    let previousPath: string | undefined;
    if (snapshot.pathOrdered === true && args.pageIndex > 0) {
      previousPath = args.previousPath;
      if (previousPath === undefined) {
        const previousPage = await readPage(args.pageIndex - 1);
        previousPath = previousPage?.files[previousPage.files.length - 1]?.path;
      }
      if (previousPath === undefined) {
        return null;
      }
    }

    return {
      snapshotId: snapshot._id,
      defaultBranch: snapshot.defaultBranch,
      commitSha: snapshot.commitSha,
      treeSha: snapshot.treeSha,
      totalFiles: snapshot.totalFiles,
      totalPages: snapshot.totalPages,
      pageIndex: page.pageIndex,
      files: page.files,
      pathOrdered: snapshot.pathOrdered === true,
      previousPath,
    };
  },
});

/** Read a bounded cleanup-recovery batch without scanning live manifests. */
export const getDeletingTreeSnapshots = internalQuery({
  args: {
    staleBefore: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 25), 1), 50);
    return await ctx.db
      .query("repoTreeSnapshots")
      .withIndex("by_status_and_updated_at", (q) =>
        q.eq("status", "deleting").lt("updatedAt", args.staleBefore),
      )
      .take(limit);
  },
});

/**
 * Get repository file metadata for AI context (returns URLs, not content)
 * Use getRepositoryFilesWithContent action to get actual content.
 *
 * NOTE: when `filePaths` is omitted the no-filter branch uses `.take(limit)`,
 * defaulting to 50 if `args.limit` is unset. Callers that need broader
 * coverage (e.g. listing or AI guide discovery) MUST pass an explicit limit.
 */
export const getRepositoryFiles = internalQuery({
  args: {
    repositoryId: v.id("repositories"),
    filePaths: v.optional(v.array(v.string())),
    limit: v.optional(v.number()),
    indexVersion: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const access = await readRepositoryAiAccessSnapshot(
      ctx,
      args.repositoryId,
      args.indexVersion,
    );
    if (!access) {
      return [];
    }

    const limit = args.limit || 50;
    const indexVersion = access.indexVersion;

    // When specific paths are requested, look each one up directly via the
    // by_repository_and_path index. This avoids the previous 1000-cap collect,
    // which silently dropped requested paths in repos with many blobbed files.
    // Cap at MAX_PATH_LOOKUPS to keep the per-invocation DB work bounded even
    // if a future caller passes a huge array. Deduplicate first and log a
    // warning on truncation so silent partial results are debuggable.
    const MAX_PATH_LOOKUPS = 100;
    let fileMaps: Array<Doc<"repoFileMap">>;
    if (args.filePaths) {
      const uniquePaths = Array.from(new Set(args.filePaths));
      if (uniquePaths.length > MAX_PATH_LOOKUPS) {
        console.warn(
          `[getRepositoryFiles] Truncating ${uniquePaths.length} unique paths to ${MAX_PATH_LOOKUPS} for repository ${args.repositoryId}`,
        );
      }
      const pathsToLookup = uniquePaths.slice(0, MAX_PATH_LOOKUPS);
      const pathLayout = usesPathFileMapLayout(access.repository);
      const results = await Promise.all(
        pathsToLookup.map((filePath) => {
          return pathLayout
            ? ctx.db
                .query("repoFileMap")
                .withIndex("by_repository_and_path", (q) =>
                  q
                    .eq("repositoryId", args.repositoryId)
                    .eq("filePath", filePath),
                )
                .first()
            : ctx.db
                .query("repoFileMap")
                .withIndex("by_repository_version_and_path", (q) =>
                  q
                    .eq("repositoryId", args.repositoryId)
                    .eq("indexVersion", indexVersion)
                    .eq("filePath", filePath),
                )
                .first();
        }),
      );
      fileMaps = results.filter(
        (fm): fm is Doc<"repoFileMap"> => fm !== null && isCurrentFileMap(fm),
      );
    } else {
      // Use .take(limit) so the limit is enforced at the database level
      // rather than collecting all repo files into memory and slicing.
      fileMaps = await queryCurrentFileMaps(
        ctx,
        access.repository,
        indexVersion,
      ).take(limit);
    }

    // Get file blobs URLs for each file
    const filesWithUrls = await Promise.all(
      fileMaps.map(async (fileMap) => {
        // Get blob by sha256
        const blob = await ctx.db
          .query("repoFileBlobs")
          .withIndex("by_sha256", (q) => q.eq("sha256", fileMap.sha256))
          .first();

        if (!blob) {
          return null;
        }

        // Get storage URL
        const url = await ctx.storage.getUrl(blob.storageId);

        return {
          path: fileMap.filePath,
          url,
          language: fileMap.language,
          size: fileMap.size,
        };
      }),
    );

    // Filter out null results (files without blobs)
    const validFiles = filesWithUrls.filter((f) => f !== null) as Array<{
      path: string;
      url: string | null;
      language: string | undefined;
      size: number;
    }>;

    return validFiles;
  },
});

/**
 * Get one cursor page of blob-backed repository files for RAG indexing.
 *
 * Unlike getRepositoryFiles, this is meant for full repository scans and does
 * not impose a fixed top-level limit across the whole repository.
 */
export const getRepositoryFilesPage = internalQuery({
  args: {
    repositoryId: v.id("repositories"),
    indexVersion: v.number(),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    pendingOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<RepositoryFilesPage> => {
    const access = await readRepositoryAiAccessSnapshot(
      ctx,
      args.repositoryId,
      args.indexVersion,
    );
    if (!access) {
      return { files: [], cursor: null, hasMore: false };
    }

    const pageSize = args.limit ?? 100;

    if (args.pendingOnly === true) {
      // Only paths whose content changed since their chunks were written.
      const pending = await ctx.db
        .query("repoFileMap")
        .withIndex("by_repository_rag_pending_and_path", (q) =>
          q.eq("repositoryId", args.repositoryId).eq("ragPending", true),
        )
        .paginate({ numItems: pageSize, cursor: args.cursor ?? null });
      const files = await Promise.all(
        pending.page
          .filter((fileMap) =>
            usesPathFileMapLayout(access.repository)
              ? isCurrentFileMap(fileMap)
              : fileMap.indexVersion === args.indexVersion,
          )
          .map(async (fileMap): Promise<RepositoryFilePageItem> => {
            const blob = fileMap.isText
              ? await ctx.db
                  .query("repoFileBlobs")
                  .withIndex("by_sha256", (q) => q.eq("sha256", fileMap.sha256))
                  .first()
              : null;
            return {
              path: fileMap.filePath,
              url: blob ? await ctx.storage.getUrl(blob.storageId) : null,
              language: fileMap.language,
              size: fileMap.size,
              isText: fileMap.isText,
              hasBlob: blob !== null,
            };
          }),
      );
      return {
        files,
        cursor: pending.isDone ? null : pending.continueCursor,
        hasMore: !pending.isDone,
      };
    }

    const page = await queryCurrentFileMaps(
      ctx,
      access.repository,
      args.indexVersion,
    ).paginate({
      numItems: pageSize,
      cursor: args.cursor ?? null,
    });

    const filesWithUrls = await Promise.all(
      page.page.map(async (fileMap) => {
        if (fileMap.isText === false) {
          return null;
        }

        const blob = await ctx.db
          .query("repoFileBlobs")
          .withIndex("by_sha256", (q) => q.eq("sha256", fileMap.sha256))
          .first();

        if (!blob) {
          return null;
        }

        const url = await ctx.storage.getUrl(blob.storageId);

        return {
          path: fileMap.filePath,
          url,
          language: fileMap.language,
          size: fileMap.size,
          isText: fileMap.isText,
        };
      }),
    );

    return {
      files: filesWithUrls.filter((f) => f !== null) as Array<{
        path: string;
        url: string | null;
        language: string | undefined;
        size: number;
        isText: boolean;
      }>,
      cursor: page.isDone ? null : page.continueCursor,
      hasMore: !page.isDone,
    };
  },
});

/** Compact current-version path scan for directory exploration tools. */
export const getRepositoryFilePathsPage = internalQuery({
  args: {
    repositoryId: v.id("repositories"),
    indexVersion: v.number(),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const access = await readRepositoryAiAccessSnapshot(
      ctx,
      args.repositoryId,
      args.indexVersion,
    );
    if (!access) {
      return { paths: [], cursor: null, hasMore: false };
    }

    const page = await queryCurrentFileMaps(
      ctx,
      access.repository,
      args.indexVersion,
    ).paginate({
      numItems: Math.min(Math.max(args.limit ?? 64, 1), 100),
      cursor: args.cursor ?? null,
    });

    return {
      paths: page.page.map((file) => file.filePath),
      cursor: page.isDone ? null : page.continueCursor,
      hasMore: !page.isDone,
    };
  },
});

/** Cursor pagination prevents periodic synchronization from starving later repositories. */
export const getPeriodicSyncPage = internalQuery({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("repositories")
      .withIndex("by_active", (q) => q.eq("isActive", true))
      .paginate({ cursor: args.cursor ?? null, numItems: 10 });
    return {
      repositories: result.page
        .filter(
          (repo) =>
            // Checked here so an unused index costs no GitHub request either.
            usesRepositoryIndex(repo.settings) &&
            getIncrementalIndexEligibility(repo, {
              allowFailedIndexRecovery: true,
            }).allowed,
        )
        .map((repo) => ({
          _id: repo._id,
          githubRepo: repo.githubRepo,
          installationId: repo.installationId,
          githubRepositoryId: repo.githubRepositoryId,
          defaultBranch: repo.defaultBranch,
          // Only a completed, unfailed generation proves its commit is indexed.
          indexedSource:
            repo.indexStatus === "completed" &&
            repo.ragStatus === "completed" &&
            repo.indexSource?.indexVersion === repo.indexVersion
              ? {
                  commitSha: repo.indexSource.commitSha,
                  defaultBranch: repo.indexSource.defaultBranch,
                }
              : null,
        })),
      scanned: result.page.length,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});
