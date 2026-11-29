import { mutation } from "../_generated/server";
import { v } from "convex/values";
import { requireAdmin } from "./utils";

export const updateAiLogStatus = mutation({
  args: {
    logId: v.id("aiLogs"),
    status: v.union(
      v.literal("success"),
      v.literal("failed"),
      v.literal("pending_approval"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("request_changes"),
    ),
    userFeedback: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    const log = await ctx.db.get(args.logId);
    if (!log) {
      throw new Error("log not found");
    }

    const updates: Record<string, unknown> = {
      status: args.status,
    };

    if (args.userFeedback !== undefined) {
      updates.userFeedback = args.userFeedback;
    }

    if (args.status === "request_changes") {
      updates.requestChangesCount = (log.requestChangesCount ?? 0) + 1;
    }

    await ctx.db.patch(args.logId, updates);

    return { success: true };
  },
});

export const deleteAiLog = mutation({
  args: {
    logId: v.id("aiLogs"),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    const log = await ctx.db.get(args.logId);
    if (!log) {
      throw new Error("log not found");
    }

    await ctx.db.delete(args.logId);

    return { success: true };
  },
});
