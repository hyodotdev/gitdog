import { query, type QueryCtx } from "../_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "../_utils/auth";
import { MAX_COLLECT_LIMIT, paginatedCollect } from "../_utils/pagination";
import type { Doc, Id } from "../_generated/dataModel";
import { hasContent, toPublicTicketAction } from "../ticketActions/query";

export function toPublicTicket(ticket: Doc<"tickets">) {
  const {
    githubLifecycleOnly,
    githubInitialProcessingPending,
    githubInitialProcessingGeneration,
    githubInitialProcessingAiInputVersion,
    githubInitialProcessingExpiresAt,
    githubInitialProcessingLeaseUntil,
    githubInitialProcessingScheduleId,
    githubStateAttestationPending,
    firstRunCutShort,
    uncountedRestarts,
    ...publicTicket
  } = ticket;
  void githubLifecycleOnly;
  void githubInitialProcessingPending;
  void githubInitialProcessingGeneration;
  void githubInitialProcessingAiInputVersion;
  void githubInitialProcessingExpiresAt;
  void githubInitialProcessingLeaseUntil;
  void githubInitialProcessingScheduleId;
  void githubStateAttestationPending;
  void firstRunCutShort;
  void uncountedRestarts;
  return publicTicket;
}

const PENDING_ACTIONS_PER_TICKET = 100;
// Most tickets one query reads when no index covers its filter. Pending
// approvals probe each open ticket once, so this also stays well under the
// number of index ranges a single query may read.
const FILTERED_TICKET_SCAN_LIMIT = 1000;

/** The user's tickets, newest first, narrowed by index where one exists. */
function ticketsByNewest(
  ctx: Pick<QueryCtx, "db">,
  userId: Id<"users">,
  filters: { githubRepo?: string; status?: Doc<"tickets">["status"] },
) {
  const { githubRepo, status } = filters;
  const tickets = ctx.db.query("tickets");
  if (githubRepo && status) {
    return tickets
      .withIndex("by_user_repo_and_status", (q) =>
        q
          .eq("userId", userId)
          .eq("githubRepo", githubRepo)
          .eq("status", status),
      )
      .order("desc");
  }
  if (githubRepo) {
    return tickets
      .withIndex("by_user_and_repo", (q) =>
        q.eq("userId", userId).eq("githubRepo", githubRepo),
      )
      .order("desc");
  }
  if (status) {
    return tickets
      .withIndex("by_user_and_status", (q) =>
        q.eq("userId", userId).eq("status", status),
      )
      .order("desc");
  }
  return tickets
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .order("desc");
}

type TicketListArgs = {
  githubRepo?: string;
  // Project API keys also pin the repository row, not only its name.
  repositoryId?: Id<"repositories">;
  status?: Doc<"tickets">["status"];
  ticketType?: Doc<"tickets">["ticketType"];
  search?: string;
  limit?: number;
  offset?: number;
};

/** The filters no index covers; soft-deleted tickets never match. */
function matchesTicketFilters(
  ticket: Doc<"tickets">,
  filters: Pick<TicketListArgs, "repositoryId" | "ticketType" | "search">,
): boolean {
  if (ticket.deletedAt || ticket.githubLifecycleOnly === true) return false;
  if (filters.repositoryId && ticket.repositoryId !== filters.repositoryId)
    return false;
  if (filters.ticketType && ticket.ticketType !== filters.ticketType)
    return false;
  if (!filters.search) return true;
  const search = filters.search.toLowerCase();
  return (
    ticket.githubTitle.toLowerCase().includes(search) ||
    ticket.githubRepo.toLowerCase().includes(search) ||
    ticket.githubNumber.toString().includes(search)
  );
}

function pendingApprovalActions(
  ctx: Pick<QueryCtx, "db">,
  ticketId: Id<"tickets">,
) {
  return ctx.db
    .query("ticketActions")
    .withIndex("by_ticket_and_status", (q) =>
      q.eq("ticketId", ticketId).eq("status", "pending_approval"),
    );
}

/**
 * The user's tickets, newest first. Reading stops one match past the
 * requested page, so the result says whether more tickets exist instead of
 * counting them all. scanLimited says that older tickets were left unread
 * before the page was full.
 */
export async function listTicketPage(
  ctx: Pick<QueryCtx, "db">,
  userId: Id<"users">,
  args: TicketListArgs,
) {
  const limit = args.limit ?? 20;
  const offset = args.offset ?? 0;

  const scanLimit =
    args.search || args.ticketType
      ? FILTERED_TICKET_SCAN_LIMIT
      : MAX_COLLECT_LIMIT;

  const matching: Doc<"tickets">[] = [];
  let scanned = 0;
  let scanLimited = false;
  for await (const ticket of ticketsByNewest(ctx, userId, args)) {
    if (scanned++ >= scanLimit) {
      scanLimited = true;
      break;
    }
    if (matchesTicketFilters(ticket, args)) matching.push(ticket);
    if (matching.length > offset + limit) break;
  }

  // Only pending approvals are counted. Reading every action of a listed
  // ticket would re-run this query on each progress update of a review.
  const items = await Promise.all(
    matching.slice(offset, offset + limit).map(async (ticket) => {
      const pendingActions = await pendingApprovalActions(ctx, ticket._id).take(
        PENDING_ACTIONS_PER_TICKET,
      );
      return {
        ...toPublicTicket(ticket),
        pendingActionCount: pendingActions.length,
      };
    }),
  );

  return { items, hasMore: matching.length > offset + limit, scanLimited };
}

/** List tickets for the current user (see listTicketPage). */
export const list = query({
  args: {
    githubRepo: v.optional(v.string()),
    status: v.optional(v.union(v.literal("open"), v.literal("closed"))),
    ticketType: v.optional(
      v.union(
        v.literal("issue"),
        v.literal("discussion"),
        v.literal("pull_request"),
      ),
    ),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return { items: [], hasMore: false, scanLimited: false };
    }
    return await listTicketPage(ctx, userId, args);
  },
});

/**
 * Get a single ticket by ID with its actions. The ID comes from the page URL,
 * so a malformed one is "not found" rather than a validation error.
 */
export const getById = query({
  args: {
    id: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return null;
    }

    const ticketId = ctx.db.normalizeId("tickets", args.id);
    const ticket = ticketId === null ? null : await ctx.db.get(ticketId);
    if (
      !ticket ||
      ticket.userId !== userId ||
      ticket.deletedAt ||
      ticket.githubLifecycleOnly === true
    ) {
      return null;
    }

    const actions = await paginatedCollect(
      ctx.db
        .query("ticketActions")
        .withIndex("by_ticket", (q) => q.eq("ticketId", ticket._id))
        .order("asc"),
    );

    return {
      ...toPublicTicket(ticket),
      actions: actions.filter(hasContent).map(toPublicTicketAction),
    };
  },
});

/**
 * The user's open tickets that wait for an approval, newest first. With
 * scanLimited, older open tickets were not checked and total is a minimum.
 */
export async function listPendingApprovalPage(
  ctx: Pick<QueryCtx, "db">,
  userId: Id<"users">,
  args: Omit<TicketListArgs, "status">,
) {
  const limit = args.limit ?? 20;
  const offset = args.offset ?? 0;

  const openTickets = await ticketsByNewest(ctx, userId, {
    githubRepo: args.githubRepo,
    status: "open",
  }).take(FILTERED_TICKET_SCAN_LIMIT + 1);
  const scanLimited = openTickets.length > FILTERED_TICKET_SCAN_LIMIT;
  const candidates = openTickets
    .slice(0, FILTERED_TICKET_SCAN_LIMIT)
    .filter((ticket) => matchesTicketFilters(ticket, args));

  // One existence check per open ticket; the pending actions themselves
  // are only loaded for the requested page.
  const hasPendingApproval = await Promise.all(
    candidates.map(
      async (ticket) =>
        (await pendingApprovalActions(ctx, ticket._id).first()) !== null,
    ),
  );
  const pendingTickets = candidates.filter(
    (_, index) => hasPendingApproval[index],
  );

  const items = await Promise.all(
    pendingTickets.slice(offset, offset + limit).map(async (ticket) => {
      const pendingActions = await pendingApprovalActions(ctx, ticket._id).take(
        PENDING_ACTIONS_PER_TICKET,
      );
      return {
        ...toPublicTicket(ticket),
        pendingActions: pendingActions.map(toPublicTicketAction),
      };
    }),
  );

  return { items, total: pendingTickets.length, scanLimited };
}

/**
 * Get open tickets with pending approval actions
 */
export const listPendingApproval = query({
  args: {
    githubRepo: v.optional(v.string()),
    ticketType: v.optional(
      v.union(
        v.literal("issue"),
        v.literal("discussion"),
        v.literal("pull_request"),
      ),
    ),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return { items: [], total: 0, scanLimited: false };
    }
    return await listPendingApprovalPage(ctx, userId, args);
  },
});
