import { query } from "../_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "../_utils/auth";
import { getTrustedLearningRepositoryKey } from "./trust";

const MAX_COUNTED_LEARNINGS = 1000;

/**
 * Count trusted learnings that are visible to repository search, up to
 * MAX_COUNTED_LEARNINGS.
 */
export const countByRepository = query({
  args: {
    repositoryId: v.id("repositories"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return 0;
    }

    // Verify user has access to this repository
    const repo = await ctx.db.get(args.repositoryId);
    if (
      !repo ||
      repo.disconnectCleanupPending === true ||
      repo.userId !== userId
    ) {
      return 0;
    }

    const learnings = await ctx.db
      .query("repoLearnings")
      .withIndex("by_repository_trust_key", (q) =>
        q.eq(
          "repositoryTrustKey",
          getTrustedLearningRepositoryKey(args.repositoryId),
        ),
      )
      .take(MAX_COUNTED_LEARNINGS);

    return learnings.length;
  },
});
