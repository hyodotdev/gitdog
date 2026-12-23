import { mutation } from "../_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "../_utils/auth";
import { userError } from "../_utils/userError";
import { resumeInitialProcessing } from "./internalMutation";

/**
 * Soft delete a ticket
 */
export const softDelete = mutation({
  args: {
    id: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      userError("UNAUTHORIZED", "Not authenticated");
    }

    const ticket = await ctx.db.get(args.id);
    if (!ticket || ticket.githubLifecycleOnly === true) {
      userError("NOT_FOUND", "Ticket not found");
    }

    if (ticket.userId !== userId) {
      userError("FORBIDDEN", "Not authorized to delete this ticket");
    }

    if (ticket.deletedAt) {
      userError("BAD_REQUEST", "Ticket already deleted");
    }

    await ctx.db.patch(args.id, {
      deletedAt: Date.now(),
    });

    return { success: true };
  },
});

/**
 * Restore a soft deleted ticket
 */
export const restore = mutation({
  args: {
    id: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      userError("UNAUTHORIZED", "Not authenticated");
    }

    const ticket = await ctx.db.get(args.id);
    if (!ticket || ticket.githubLifecycleOnly === true) {
      userError("NOT_FOUND", "Ticket not found");
    }

    if (ticket.userId !== userId) {
      userError("FORBIDDEN", "Not authorized to restore this ticket");
    }

    if (!ticket.deletedAt) {
      userError("BAD_REQUEST", "Ticket is not deleted");
    }

    await ctx.db.patch(args.id, {
      deletedAt: undefined,
    });
    const repository = ticket.repositoryId
      ? await ctx.db.get(ticket.repositoryId)
      : null;
    if (repository && repository.disconnectCleanupPending !== true)
      await resumeInitialProcessing(ctx, repository, ticket._id, {
        requestedByOwner: true,
      });

    return { success: true };
  },
});
