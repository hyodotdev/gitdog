import { internalQuery } from "../_generated/server";
import { checkAccountTokenAllowance } from "../subscriptions/internalQuery";
import { v } from "convex/values";
import {
  LESSON_LOOKUP_PATHS,
  LESSONS_PER_FILE,
  lessonKeyRange,
  MAX_LESSONS,
} from "./lessons";
export const get = internalQuery({
  args: { actionId: v.id("ticketActions") },
  handler: async (ctx, args) => {
    const action = await ctx.db.get(args.actionId);
    if (!action || action.actionType !== "review") return null;
    const ticket = await ctx.db.get(action.ticketId);
    const repository = ticket?.repositoryId
      ? await ctx.db.get(ticket.repositoryId)
      : null;
    if (
      !ticket ||
      ticket.ticketType !== "pull_request" ||
      !repository ||
      repository.disconnectCleanupPending === true ||
      ticket.deletedAt !== undefined
    )
      return null;
    return { action, ticket, repository };
  },
});
export const getTicket = internalQuery({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (!ticket || ticket.deletedAt !== undefined) return null;
    const repository = ticket.repositoryId
      ? await ctx.db.get(ticket.repositoryId)
      : null;
    if (
      !repository ||
      repository.userId !== ticket.userId ||
      repository.disconnectCleanupPending === true
    )
      return null;
    return ticket;
  },
});

/** Which of these pull requests already have a review of any kind. */
export const reviewedNumbers = internalQuery({
  args: { repositoryId: v.id("repositories"), numbers: v.array(v.number()) },
  handler: async (ctx, args) => {
    const reviewed: number[] = [];
    for (const number of args.numbers.slice(0, 30)) {
      const ticket = await ctx.db
        .query("tickets")
        .withIndex("by_github_number", (q) =>
          q.eq("repositoryId", args.repositoryId).eq("githubNumber", number),
        )
        .first();
      if (!ticket || ticket.ticketType !== "pull_request") continue;
      if (ticket.pullRequestReviewed !== undefined) {
        reviewed.push(number);
        continue;
      }
      const review = await ctx.db
        .query("ticketActions")
        .withIndex("by_ticket", (q) => q.eq("ticketId", ticket._id))
        .filter((q) => q.eq(q.field("actionType"), "review"))
        .first();
      if (review) reviewed.push(number);
    }
    return reviewed;
  },
});

/** Whether the account has tokens left for a review on Gitdog's key. */
export const hasReviewAllowance = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) =>
    (await checkAccountTokenAllowance(ctx, args.userId)).allowed,
});

/**
 * Lessons from other pull requests about these exact files, at most a few:
 * each file's newest first, then each file's next, so one file's routine
 * answers cannot hide another file's decision. Each file is one index range
 * that holds only its own lessons, so a review of files without any reads no
 * documents.
 */
export const lessonsFor = internalQuery({
  args: {
    repositoryId: v.id("repositories"),
    paths: v.array(v.string()),
    ownSource: v.string(),
  },
  handler: async (ctx, args): Promise<string[]> => {
    const perFile: string[][] = [];
    for (const path of args.paths.slice(0, LESSON_LOOKUP_PATHS)) {
      const [from, to] = lessonKeyRange(path);
      // A file keeps at most this many, so all of them are read.
      const found = await ctx.db
        .query("repoLearnings")
        .withIndex("by_repository_and_idempotency", (q) =>
          q
            .eq("repositoryId", args.repositoryId)
            .gte("idempotencyKey", from)
            .lt("idempotencyKey", to),
        )
        .take(LESSONS_PER_FILE);
      const lessons = found
        .filter((l) => l.isTrusted && l.source !== args.ownSource)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((l) => l.content);
      if (lessons.length) perFile.push(lessons);
    }
    const shown: string[] = [];
    for (let rank = 0; shown.length < MAX_LESSONS; rank++) {
      const next = perFile.flatMap((lessons) => lessons[rank] ?? []);
      if (!next.length) break;
      shown.push(...next.slice(0, MAX_LESSONS - shown.length));
    }
    return shown;
  },
});
