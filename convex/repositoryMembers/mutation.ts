import { mutation } from "../_generated/server";
import { getAuthUserId } from "../_utils/auth";
import { v } from "convex/values";
import { checkRepositoryAccess } from "../_utils/accessControl";
import { userError } from "../_utils/userError";

export const remove = mutation({
  args: {
    memberId: v.id("repositoryMembers"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      userError("UNAUTHORIZED", "Not authenticated");
    }

    const member = await ctx.db.get(args.memberId);
    if (!member) {
      userError("NOT_FOUND", "Member not found");
    }

    // Check if current user is owner
    const access = await checkRepositoryAccess(
      ctx,
      member.repositoryId,
      userId,
    );
    if (!access.isOwner) {
      userError("FORBIDDEN", "Only repository owner can remove members");
    }

    await ctx.db.delete(args.memberId);

    return args.memberId;
  },
});

export const leave = mutation({
  args: {
    repositoryId: v.id("repositories"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      userError("UNAUTHORIZED", "Not authenticated");
    }

    // Owner cannot leave (they must transfer ownership or delete the repository)
    const repository = await ctx.db.get(args.repositoryId);
    if (repository?.userId === userId) {
      userError("OWNER_CANNOT_LEAVE", "Owner cannot leave the repository");
    }

    // Leaving needs only the membership itself: it must work after the
    // owner's plan or the repository's GitHub access has lapsed.
    const member = await ctx.db
      .query("repositoryMembers")
      .withIndex("by_repository_and_user", (q) =>
        q.eq("repositoryId", args.repositoryId).eq("userId", userId),
      )
      .first();
    if (!member) {
      userError("NOT_FOUND", "You are not a member of this repository");
    }
    await ctx.db.delete(member._id);

    return args.repositoryId;
  },
});
