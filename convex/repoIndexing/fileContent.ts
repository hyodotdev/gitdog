import { v } from "convex/values";
import type { StorageActionWriter } from "convex/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalQuery, type QueryCtx } from "../_generated/server";
import { getAuthUserId } from "../_utils/auth";
import { isCurrentFileMap } from "./fileMaps";
import { canReadRepositoryFileCache } from "./query";

// Cached file content is returned by value, never as a storage URL: a URL
// needs no auth and outlives the access that fetched it. Indexing skips files
// of 1 MiB or more, so this cap only guards older blobs and keeps responses
// far below Convex's response limits.
export const FILE_CONTENT_MAX_BYTES = 1024 * 1024;

export type CachedFile = {
  filePath: string;
  sha256: string;
  language: Doc<"repoFileMap">["language"];
  size: number;
  isText: boolean;
  storageId: Id<"_storage">;
};

export type CachedFileContent = Omit<CachedFile, "storageId"> & {
  // Null for binary files.
  content: string | null;
  truncated: boolean;
};

export async function findCachedFile(
  ctx: Pick<QueryCtx, "db">,
  repositoryId: Id<"repositories">,
  filePath: string,
): Promise<CachedFile | null> {
  const fileMap = await ctx.db
    .query("repoFileMap")
    .withIndex("by_repository_and_path", (q) =>
      q.eq("repositoryId", repositoryId).eq("filePath", filePath),
    )
    .first();
  if (!fileMap || !isCurrentFileMap(fileMap)) return null;
  const blob = await ctx.db
    .query("repoFileBlobs")
    .withIndex("by_sha256", (q) => q.eq("sha256", fileMap.sha256))
    .first();
  if (!blob) return null;
  return {
    filePath: fileMap.filePath,
    sha256: fileMap.sha256,
    language: fileMap.language,
    size: fileMap.size,
    isText: fileMap.isText,
    storageId: blob.storageId,
  };
}

/** Read a file the caller was just authorized for. */
export async function readCachedFile(
  storage: Pick<StorageActionWriter, "get">,
  file: CachedFile | null,
): Promise<CachedFileContent | null> {
  if (!file) return null;
  const blob = await storage.get(file.storageId);
  if (!blob) return null;
  const { storageId: _storageId, ...metadata } = file;
  const truncated = file.isText && blob.size > FILE_CONTENT_MAX_BYTES;
  return {
    ...metadata,
    content: file.isText
      ? new TextDecoder().decode(
          await blob.slice(0, FILE_CONTENT_MAX_BYTES).arrayBuffer(),
        )
      : null,
    truncated,
  };
}

export const getReadableFile = internalQuery({
  args: {
    repositoryId: v.id("repositories"),
    filePath: v.string(),
  },
  handler: async (ctx, args): Promise<CachedFile | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const repo = await ctx.db.get(args.repositoryId);
    if (!repo || !(await canReadRepositoryFileCache(ctx, repo, userId))) {
      return null;
    }
    return await findCachedFile(ctx, repo._id, args.filePath);
  },
});

/**
 * Get one cached repository file. Access is checked on every call; files
 * larger than FILE_CONTENT_MAX_BYTES are cut there and marked truncated.
 */
export const getFileContent = action({
  args: {
    repositoryId: v.id("repositories"),
    filePath: v.string(),
  },
  handler: async (ctx, args): Promise<CachedFileContent | null> =>
    await readCachedFile(
      ctx.storage,
      await ctx.runQuery(
        internal.repoIndexing.fileContent.getReadableFile,
        args,
      ),
    ),
});
