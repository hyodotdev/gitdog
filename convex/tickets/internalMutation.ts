import { internalMutation, MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { v } from "convex/values";
import { Doc, Id } from "../_generated/dataModel";
import { getRepositoryAiReadiness } from "../repositories/aiReadiness";
import {
  getExactGitHubInstallation,
  isGitHubInstallationReady,
} from "../github/installationAccess";
import {
  readRepositoriesByInstallationAndGitHubRepositoryId,
  resolveUniquePreferredRepositoryIdentity,
} from "../repositories/immutableIdentity";
import { getRepositoryNameQuarantineFullName } from "../repositories/nameIdentity";
import { restartConversation } from "../_ai/chatBilling";
import { isConversation } from "../ticketActions/internalQuery";
import { applyOwnFormat, findOwnFormat } from "../ticketActions/ownFormat";
import { claimRestart, RESTART_LIMIT_MESSAGE } from "../ticketActions/restarts";
import { claimWebhookDelivery } from "../githubTriggers/deliveries";
import {
  ASSISTANT_TRIGGER_PAUSED_MESSAGE,
  claimAssistantTrigger,
} from "../githubTriggers/limits";

export const INITIAL_TICKET_PROCESSING_LEASE_MS = 10 * 60 * 1_000;
export const INITIAL_TICKET_PROCESSING_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const INITIAL_TICKET_PROCESSING_RECOVERY_LIMIT = 50;
const TICKET_STATE_ATTESTATION_LEASE_MS = 10 * 60 * 1_000;
const TICKET_STATE_ATTESTATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const TICKET_STATE_ATTESTATION_RECOVERY_LIMIT = 50;

async function applyTrustedFormatExecutionEdit(
  ctx: MutationCtx,
  args: {
    ticket: Doc<"tickets">;
    executionKey: string;
    title: string;
    body: string | undefined;
    author: string | undefined;
    githubRepo: string;
  },
): Promise<boolean> {
  const format = await findOwnFormat(ctx, args.ticket._id, {
    title: args.title,
    body: args.body ?? "",
  });
  if (!format || format.action.executionIdempotencyKey !== args.executionKey)
    return false;
  const { action } = format;

  await applyOwnFormat(ctx, action);
  await ctx.db.patch(args.ticket._id, {
    githubRepo: args.githubRepo,
    githubTitle: args.title,
    githubBody: args.body,
    githubAuthor: args.author,
  });
  if (action.status === "approved") {
    for (const scheduleId of [
      action.resultRecoveryScheduleId,
      action.pendingGenerationScheduleId,
      action.autoExecutionRecoveryScheduleId,
      action.executionRecoveryScheduleId,
    ]) {
      if (!scheduleId) continue;
      const scheduled = await ctx.db.system.get(scheduleId);
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(scheduleId);
      }
    }
    await ctx.db.patch(action._id, {
      status: "completed",
      executionResult: {
        success: true,
        updatedIssue: true,
        updatedTitle: true,
        updatedBody: true,
        reconciledFromWebhook: true,
      },
      completedAt: Date.now(),
      resultCheckpointKey: undefined,
      resultCheckpointExpiresAt: undefined,
      resultRecoveryLeaseUntil: undefined,
      resultRecoveryScheduleId: undefined,
      pendingGenerationTarget: undefined,
      pendingGenerationExpiresAt: undefined,
      pendingGenerationScheduleId: undefined,
      pendingGenerationLeaseUntil: undefined,
      providerRetryStartedAt: undefined,
      autoExecutionRecoveryExpiresAt: undefined,
      autoExecutionRecoveryLeaseUntil: undefined,
      autoExecutionRecoveryScheduleId: undefined,
      executionRecoveryReconcileOnly: undefined,
      executionRecoveryReconcileDeadlineAt: undefined,
      executionRecoveryExpiresAt: undefined,
      executionRecoveryLeaseUntil: undefined,
      executionRecoveryScheduleId: undefined,
    });
  }
  return true;
}

/** Resolve a signed webhook repository by immutable ID. */
async function findRepositoryForWebhook(
  ctx: MutationCtx,
  installationId: number,
  githubRepositoryId: number,
): Promise<Doc<"repositories"> | null> {
  const installation = await getExactGitHubInstallation(ctx, installationId);
  if (!isGitHubInstallationReady(installation)) {
    return null;
  }

  const identityMatches =
    await readRepositoriesByInstallationAndGitHubRepositoryId(
      ctx,
      installationId,
      githubRepositoryId,
    );
  const repository = resolveUniquePreferredRepositoryIdentity(
    identityMatches,
    (candidate) =>
      candidate.userId === installation.userId &&
      candidate.installationId === installationId &&
      candidate.githubRepositoryId === githubRepositoryId &&
      candidate.isActive === true &&
      candidate.disconnectCleanupPending !== true &&
      candidate.githubAccessRevokedAt === undefined &&
      candidate.githubInstallationReconnectRequired !== true,
  ).repository;

  if (
    !repository ||
    repository.installationId !== installationId ||
    repository.userId !== installation.userId ||
    repository.isActive !== true ||
    repository.disconnectCleanupPending === true ||
    repository.githubAccessRevokedAt !== undefined ||
    repository.githubRepositoryId !== githubRepositoryId
  ) {
    console.log("Repository was not available for webhook routing");
    return null;
  }

  return repository;
}

/** Resolve a ticket only through a signed, immutable repository identity. */
export const getByGithubNumberFromWebhook = internalMutation({
  args: {
    installationId: v.number(),
    githubRepositoryId: v.number(),
    repositoryFullName: v.string(),
    githubNumber: v.number(),
    ticketType: v.union(v.literal("issue"), v.literal("discussion")),
  },
  handler: async (ctx, args) => {
    const repository = await findRepositoryForWebhook(
      ctx,
      args.installationId,
      args.githubRepositoryId,
    );
    if (!repository) {
      return null;
    }
    const tickets = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", args.githubNumber),
      )
      .take(3);
    return (
      tickets.find(
        (ticket) =>
          ticket.ticketType === args.ticketType &&
          ticket.githubLifecycleOnly !== true,
      ) ?? null
    );
  },
});

/**
 * Create a new ticket
 */
export const create = internalMutation({
  args: {
    repositoryId: v.optional(v.id("repositories")),
    userId: v.id("users"),
    githubRepo: v.string(),
    ticketType: v.union(v.literal("issue"), v.literal("discussion")),
    githubNumber: v.number(),
    githubTitle: v.string(),
    githubBody: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();

    const ticketId = await ctx.db.insert("tickets", {
      repositoryId: args.repositoryId,
      userId: args.userId,
      githubRepo: args.githubRepo,
      ticketType: args.ticketType,
      githubNumber: args.githubNumber,
      githubTitle: args.githubTitle,
      githubBody: args.githubBody,
      aiInputVersion: 1,
      status: "open",
      createdAt: now,
    });

    return ticketId;
  },
});

const TICKET_RENAME_BATCH = 25;

/**
 * Give a renamed repository's tickets its current name. Ticket lists filter
 * by that name, and tickets of a disconnected repository have nothing else.
 */
export const renameRepositoryTickets = internalMutation({
  args: {
    repositoryId: v.id("repositories"),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args): Promise<void> => {
    const repository = await ctx.db.get(args.repositoryId);
    if (
      !repository ||
      repository.githubRepo === getRepositoryNameQuarantineFullName(repository)
    )
      return;
    const tickets = await ctx.db
      .query("tickets")
      .withIndex("by_repository", (q) => q.eq("repositoryId", repository._id))
      .paginate({ numItems: TICKET_RENAME_BATCH, cursor: args.cursor ?? null });
    for (const ticket of tickets.page)
      if (ticket.githubRepo !== repository.githubRepo)
        await ctx.db.patch(ticket._id, { githubRepo: repository.githubRepo });
    if (!tickets.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.tickets.internalMutation.renameRepositoryTickets,
        { repositoryId: repository._id, cursor: tickets.continueCursor },
      );
  },
});

/**
 * Close a ticket
 */
export const close = internalMutation({
  args: {
    ticketId: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.ticketId, {
      status: "closed",
      closedAt: Date.now(),
    });
  },
});

/**
 * Reopen a ticket
 */
export const reopen = internalMutation({
  args: {
    ticketId: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.ticketId, {
      status: "open",
      closedAt: undefined,
    });
  },
});

async function scheduleNewTicketProcessing(
  ctx: MutationCtx,
  args: {
    repository: Doc<"repositories">;
    ticketId: Id<"tickets">;
    title: string;
    body?: string;
    label: string;
    delayMs?: number;
    processingStage?: "start" | "answer";
    expectedIndexVersion?: number;
    readinessRetryAttempt?: number;
    readinessStartedAt?: number;
    readinessProgressAt?: number;
    readinessProgressKey?: string;
    initialProcessingGeneration?: number;
  },
): Promise<void> {
  const ticket = await ctx.db.get(args.ticketId);
  if (
    !ticket ||
    ticket.ticketType === "pull_request" ||
    ticket.deletedAt !== undefined
  )
    return;
  const readiness = getRepositoryAiReadiness(args.repository);
  if (readiness.state !== "ready") {
    console.log(
      `[tickets] Persisted ${args.label}; AI processing will wait: ${readiness.reason}`,
    );
  }
  if (
    args.initialProcessingGeneration !== undefined &&
    (ticket.githubInitialProcessingPending !== true ||
      ticket.githubInitialProcessingGeneration !==
        args.initialProcessingGeneration ||
      ticket.githubInitialProcessingAiInputVersion !== ticket.aiInputVersion)
  ) {
    return;
  }
  const ticketType = ticket.ticketType;
  const pendingStateAttestation = await ctx.db
    .query("ticketStateAttestationJobs")
    .withIndex("by_target", (q) =>
      q
        .eq("installationId", args.repository.installationId)
        .eq("githubRepositoryId", args.repository.githubRepositoryId)
        .eq("ticketType", ticketType)
        .eq("githubNumber", ticket.githubNumber),
    )
    .unique();
  if (pendingStateAttestation?.status === "pending") {
    if (!pendingStateAttestation.resumeInitialProcessing) {
      await ctx.db.patch(pendingStateAttestation._id, {
        resumeInitialProcessing: true,
        updatedAt: Date.now(),
      });
    }
    if (ticket.githubInitialProcessingScheduleId) {
      const scheduled = await ctx.db.system.get(
        ticket.githubInitialProcessingScheduleId,
      );
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(ticket.githubInitialProcessingScheduleId);
      }
    }
    await ctx.db.patch(ticket._id, {
      githubStateAttestationPending: true,
      githubInitialProcessingPending: true,
      githubInitialProcessingGeneration:
        ticket.githubStateAttestationPending === true
          ? ticket.githubInitialProcessingGeneration
          : (ticket.githubInitialProcessingGeneration ?? 0) + 1,
      githubInitialProcessingAiInputVersion: ticket.aiInputVersion,
      githubInitialProcessingExpiresAt: undefined,
      githubInitialProcessingLeaseUntil: undefined,
      githubInitialProcessingScheduleId: undefined,
      firstRunCutShort: undefined,
    });
    return;
  }

  if (ticket.githubInitialProcessingScheduleId) {
    const scheduled = await ctx.db.system.get(
      ticket.githubInitialProcessingScheduleId,
    );
    if (
      args.initialProcessingGeneration === undefined &&
      ticket.githubInitialProcessingPending === true &&
      ticket.githubInitialProcessingAiInputVersion === ticket.aiInputVersion &&
      (scheduled?.state.kind === "pending" ||
        scheduled?.state.kind === "inProgress")
    ) {
      return;
    }
    if (scheduled?.state.kind === "pending") {
      await ctx.scheduler.cancel(ticket.githubInitialProcessingScheduleId);
    }
  }

  const now = Date.now();
  const generation =
    args.initialProcessingGeneration ??
    (ticket.githubInitialProcessingGeneration ?? 0) + 1;
  const scheduleId = await ctx.scheduler.runAfter(
    args.delayMs ?? 0,
    internal.tickets.internalAction.processNewTicket,
    {
      ticketId: args.ticketId,
      repositoryId: args.repository._id,
      issueTitle: args.title,
      issueBody: args.body || "",
      expectedAiInputVersion: ticket.aiInputVersion,
      expectedIndexVersion: args.expectedIndexVersion ?? readiness.indexVersion,
      processingStage: args.processingStage ?? "start",
      readinessRetryAttempt: args.readinessRetryAttempt,
      readinessStartedAt: args.readinessStartedAt,
      readinessProgressAt: args.readinessProgressAt,
      readinessProgressKey: args.readinessProgressKey,
      initialProcessingGeneration: generation,
    },
  );
  await ctx.db.patch(args.ticketId, {
    githubInitialProcessingPending: true,
    githubInitialProcessingGeneration: generation,
    githubInitialProcessingAiInputVersion: ticket.aiInputVersion,
    githubInitialProcessingExpiresAt:
      args.initialProcessingGeneration === undefined
        ? now + INITIAL_TICKET_PROCESSING_TTL_MS
        : (ticket.githubInitialProcessingExpiresAt ??
          now + INITIAL_TICKET_PROCESSING_TTL_MS),
    githubInitialProcessingLeaseUntil:
      now + (args.delayMs ?? 0) + INITIAL_TICKET_PROCESSING_LEASE_MS,
    githubInitialProcessingScheduleId: scheduleId,
    firstRunCutShort: undefined,
  });
  console.log("Scheduled AI processing for ticket:", args.ticketId);
}

export const refreshInitialTicketProcessingLease = internalMutation({
  args: {
    ticketId: v.id("tickets"),
    expectedAiInputVersion: v.number(),
    initialProcessingGeneration: v.number(),
  },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (
      !ticket ||
      ticket.githubInitialProcessingPending !== true ||
      ticket.githubStateAttestationPending === true ||
      ticket.githubInitialProcessingGeneration !==
        args.initialProcessingGeneration ||
      ticket.githubInitialProcessingAiInputVersion !==
        args.expectedAiInputVersion ||
      ticket.aiInputVersion !== args.expectedAiInputVersion
    ) {
      return false;
    }
    await ctx.db.patch(ticket._id, {
      githubInitialProcessingLeaseUntil:
        Date.now() + INITIAL_TICKET_PROCESSING_LEASE_MS,
    });
    return true;
  },
});

export const clearInitialTicketProcessing = internalMutation({
  args: {
    ticketId: v.id("tickets"),
    expectedAiInputVersion: v.number(),
    initialProcessingGeneration: v.number(),
    preserveForReopen: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (
      !ticket ||
      ticket.githubInitialProcessingPending !== true ||
      ticket.githubInitialProcessingGeneration !==
        args.initialProcessingGeneration ||
      ticket.githubInitialProcessingAiInputVersion !==
        args.expectedAiInputVersion ||
      ticket.aiInputVersion !== args.expectedAiInputVersion
    ) {
      return false;
    }
    if (ticket.githubInitialProcessingScheduleId) {
      const scheduled = await ctx.db.system.get(
        ticket.githubInitialProcessingScheduleId,
      );
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(ticket.githubInitialProcessingScheduleId);
      }
    }
    await ctx.db.patch(ticket._id, {
      githubInitialProcessingPending: args.preserveForReopen ? true : undefined,
      githubInitialProcessingGeneration: args.preserveForReopen
        ? args.initialProcessingGeneration
        : undefined,
      githubInitialProcessingAiInputVersion: args.preserveForReopen
        ? ticket.aiInputVersion
        : undefined,
      githubInitialProcessingExpiresAt: undefined,
      githubInitialProcessingLeaseUntil: undefined,
      githubInitialProcessingScheduleId: undefined,
    });
    return true;
  },
});

/** Atomically end an initial claim with one visible terminal action. */
export const completeInitialTicketProcessingWithFailure = internalMutation({
  args: {
    ticketId: v.id("tickets"),
    expectedAiInputVersion: v.number(),
    initialProcessingGeneration: v.number(),
    errorMessage: v.string(),
  },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (
      !ticket ||
      ticket.githubInitialProcessingPending !== true ||
      ticket.githubInitialProcessingGeneration !==
        args.initialProcessingGeneration ||
      ticket.githubInitialProcessingAiInputVersion !==
        args.expectedAiInputVersion ||
      ticket.aiInputVersion !== args.expectedAiInputVersion
    ) {
      return null;
    }
    const now = Date.now();
    const actionId = await ctx.db.insert("ticketActions", {
      ticketId: ticket._id,
      actionType: "answer",
      chatHistory: [
        {
          role: "assistant" as const,
          content: args.errorMessage,
          timestamp: now,
        },
      ],
      proposedChanges: { suggestedResponse: args.errorMessage },
      proposalVersion: 1,
      status: "failed",
      errorMessage: args.errorMessage,
      createdAt: now,
      completedAt: now,
    });
    if (ticket.githubInitialProcessingScheduleId) {
      const scheduled = await ctx.db.system.get(
        ticket.githubInitialProcessingScheduleId,
      );
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(ticket.githubInitialProcessingScheduleId);
      }
    }
    await ctx.db.patch(ticket._id, {
      githubInitialProcessingPending: undefined,
      githubInitialProcessingGeneration: undefined,
      githubInitialProcessingAiInputVersion: undefined,
      githubInitialProcessingExpiresAt: undefined,
      githubInitialProcessingLeaseUntil: undefined,
      githubInitialProcessingScheduleId: undefined,
    });
    return actionId;
  },
});

/** Persist readiness continuation scheduling in the same transaction. */
export const scheduleInitialTicketProcessingContinuation = internalMutation({
  args: {
    ticketId: v.id("tickets"),
    repositoryId: v.id("repositories"),
    expectedAiInputVersion: v.number(),
    initialProcessingGeneration: v.number(),
    expectedIndexVersion: v.number(),
    processingStage: v.union(v.literal("start"), v.literal("answer")),
    delayMs: v.number(),
    readinessRetryAttempt: v.number(),
    readinessStartedAt: v.number(),
    readinessProgressAt: v.number(),
    readinessProgressKey: v.string(),
  },
  handler: async (ctx, args) => {
    const [ticket, repository] = await Promise.all([
      ctx.db.get(args.ticketId),
      ctx.db.get(args.repositoryId),
    ]);
    if (
      !ticket ||
      !repository ||
      ticket.repositoryId !== repository._id ||
      ticket.status !== "open" ||
      ticket.githubInitialProcessingPending !== true ||
      ticket.githubStateAttestationPending === true ||
      ticket.githubInitialProcessingGeneration !==
        args.initialProcessingGeneration ||
      ticket.githubInitialProcessingAiInputVersion !==
        args.expectedAiInputVersion ||
      ticket.aiInputVersion !== args.expectedAiInputVersion
    ) {
      return false;
    }
    await scheduleNewTicketProcessing(ctx, {
      repository,
      ticketId: ticket._id,
      title: ticket.githubTitle,
      body: ticket.githubBody,
      label: `${ticket.ticketType} #${ticket.githubNumber}`,
      delayMs: Math.max(0, args.delayMs),
      processingStage: args.processingStage,
      expectedIndexVersion: args.expectedIndexVersion,
      readinessRetryAttempt: args.readinessRetryAttempt,
      readinessStartedAt: args.readinessStartedAt,
      readinessProgressAt: args.readinessProgressAt,
      readinessProgressKey: args.readinessProgressKey,
      initialProcessingGeneration: args.initialProcessingGeneration,
    });
    return true;
  },
});

/** Recover an open ticket when its initial scheduler worker disappeared. */
export const recoverInitialTicketProcessing = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query("tickets")
      .withIndex("by_initial_processing_expiration", (q) =>
        q
          .eq("githubInitialProcessingPending", true)
          .gt("githubInitialProcessingExpiresAt", 0)
          .lte("githubInitialProcessingExpiresAt", now),
      )
      .take(INITIAL_TICKET_PROCESSING_RECOVERY_LIMIT);
    let failed = 0;
    for (const ticket of expired) {
      if (
        ticket.status !== "open" ||
        ticket.githubLifecycleOnly === true ||
        ticket.deletedAt !== undefined
      ) {
        await ctx.db.patch(ticket._id, {
          githubInitialProcessingExpiresAt: undefined,
          githubInitialProcessingLeaseUntil: undefined,
          githubInitialProcessingScheduleId: undefined,
        });
        continue;
      }
      const recent = await ctx.db
        .query("ticketActions")
        .withIndex("by_ticket", (q) => q.eq("ticketId", ticket._id))
        .order("desc")
        .take(20);
      const errorMessage =
        "Initial ticket processing expired before an AI action was created";
      if (
        !recent.some(
          (action) =>
            action.status === "failed" && action.errorMessage === errorMessage,
        )
      ) {
        await ctx.db.insert("ticketActions", {
          ticketId: ticket._id,
          actionType: "answer",
          chatHistory: [],
          proposalVersion: 0,
          status: "failed",
          errorMessage,
          createdAt: now,
          completedAt: now,
        });
      }
      await ctx.db.patch(ticket._id, {
        githubInitialProcessingPending: undefined,
        githubInitialProcessingGeneration: undefined,
        githubInitialProcessingAiInputVersion: undefined,
        githubInitialProcessingExpiresAt: undefined,
        githubInitialProcessingLeaseUntil: undefined,
        githubInitialProcessingScheduleId: undefined,
      });
      failed += 1;
    }

    const due = await ctx.db
      .query("tickets")
      .withIndex("by_initial_processing_lease", (q) =>
        q
          .eq("githubInitialProcessingPending", true)
          .gt("githubInitialProcessingLeaseUntil", 0)
          .lte("githubInitialProcessingLeaseUntil", now),
      )
      .take(INITIAL_TICKET_PROCESSING_RECOVERY_LIMIT);
    let scheduled = 0;
    for (const ticket of due) {
      if (
        ticket.status !== "open" ||
        ticket.githubLifecycleOnly === true ||
        ticket.deletedAt !== undefined ||
        !ticket.repositoryId
      ) {
        await ctx.db.patch(ticket._id, {
          githubInitialProcessingExpiresAt: undefined,
          githubInitialProcessingLeaseUntil: undefined,
          githubInitialProcessingScheduleId: undefined,
        });
        continue;
      }
      if (ticket.githubInitialProcessingScheduleId) {
        const tracked = await ctx.db.system.get(
          ticket.githubInitialProcessingScheduleId,
        );
        if (
          tracked?.state.kind === "pending" ||
          tracked?.state.kind === "inProgress"
        ) {
          continue;
        }
      }
      const repository = await ctx.db.get(ticket.repositoryId);
      if (!repository) {
        await ctx.db.patch(ticket._id, {
          githubInitialProcessingPending: undefined,
          githubInitialProcessingGeneration: undefined,
          githubInitialProcessingAiInputVersion: undefined,
          githubInitialProcessingExpiresAt: undefined,
          githubInitialProcessingLeaseUntil: undefined,
          githubInitialProcessingScheduleId: undefined,
        });
        continue;
      }
      await scheduleNewTicketProcessing(ctx, {
        repository,
        ticketId: ticket._id,
        title: ticket.githubTitle,
        body: ticket.githubBody,
        label: `${ticket.ticketType} #${ticket.githubNumber}`,
        initialProcessingGeneration: ticket.githubInitialProcessingGeneration,
      });
      scheduled += 1;
    }
    return { failed, scheduled };
  },
});

// Edits wait this long before the assistant runs again, so a burst of edits
// is answered once, for the latest content.
export const EDIT_REPROCESS_DELAY_MS = 90_000;

const UNPOSTED_STATUSES = ["pending", "pending_approval", "approved"];

/** End the ticket's unposted work after an edit; newest first. */
async function endTicketActions(
  ctx: MutationCtx,
  ticketId: Id<"tickets">,
): Promise<Doc<"ticketActions">[]> {
  const actions = await ctx.db
    .query("ticketActions")
    .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
    .order("desc")
    .take(100);
  const now = Date.now();
  const ended: Doc<"ticketActions">[] = [];
  for (const action of actions) {
    if (
      !UNPOSTED_STATUSES.includes(action.status) ||
      action.executionClaimedAt !== undefined ||
      action.executionResult !== undefined
    ) {
      continue;
    }
    for (const scheduleId of [
      action.resultRecoveryScheduleId,
      action.pendingGenerationScheduleId,
      action.autoExecutionRecoveryScheduleId,
      action.executionRecoveryScheduleId,
    ]) {
      if (!scheduleId) continue;
      const scheduled = await ctx.db.system.get(scheduleId);
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(scheduleId);
      }
    }
    await ctx.db.patch(action._id, {
      status: "failed",
      errorMessage: "Superseded by newer ticket content",
      completedAt: now,
      resultCheckpointKey: undefined,
      resultCheckpointExpiresAt: undefined,
      resultRecoveryLeaseUntil: undefined,
      resultRecoveryScheduleId: undefined,
      pendingGenerationTarget: undefined,
      pendingGenerationExpiresAt: undefined,
      pendingGenerationScheduleId: undefined,
      pendingGenerationLeaseUntil: undefined,
      providerRetryStartedAt: undefined,
      autoExecutionRecoveryExpiresAt: undefined,
      autoExecutionRecoveryLeaseUntil: undefined,
      autoExecutionRecoveryScheduleId: undefined,
      executionIdempotencyKey: undefined,
      executionRecoveryMode: undefined,
      executionRecoveryReconcileOnly: undefined,
      executionRecoveryReconcileDeadlineAt: undefined,
      executionRecoveryExpiresAt: undefined,
      executionRecoveryLeaseUntil: undefined,
      executionRecoveryScheduleId: undefined,
    });
    ended.push(action);
  }
  return ended;
}

/**
 * End the ticket's unposted work after its new content is stored. Only the
 * newest conversation starts over, so one edit never costs more than one, and
 * none does when the edit may not start paid work.
 */
async function retireTicketActionsForNewInput(
  ctx: MutationCtx,
  repository: Doc<"repositories">,
  ticketId: Id<"tickets">,
  mayStartWork = true,
): Promise<void> {
  const ended = await endTicketActions(ctx, ticketId);
  if (!mayStartWork) return;
  const newest = ended.find(isConversation);
  const ticket = await ctx.db.get(ticketId);
  if (newest && ticket?.status === "open" && ticket.deletedAt === undefined)
    await restartConversationAfterEdit(ctx, newest, ticket, repository);
}

/** Start an ended conversation over for the ticket's edited content. */
export async function restartConversationAfterEdit(
  ctx: MutationCtx,
  action: Doc<"ticketActions">,
  ticket: Doc<"tickets">,
  repository: Doc<"repositories">,
): Promise<void> {
  // The new action holds the comment, so a redelivery finds that one.
  await ctx.db.patch(action._id, { sourceCommentId: undefined });
  await restartConversation(
    ctx,
    action,
    ticket,
    repository,
    action.actionType === "follow_up"
      ? {
          kind: "follow_up",
          forceApproval: action.userFeedback === undefined ? undefined : true,
        }
      : { kind: "regenerate" },
    EDIT_REPROCESS_DELAY_MS,
  );
}

/** Whether the owner deleted this ticket; it then stays deleted. */
function isDeletedTicket(ticket: Doc<"tickets">): boolean {
  return ticket.deletedAt !== undefined && ticket.githubLifecycleOnly !== true;
}

/** Keep a deleted ticket's content current; restoring it starts the work. */
async function refreshDeletedTicket(
  ctx: MutationCtx,
  repository: Doc<"repositories">,
  ticket: Doc<"tickets">,
  content: {
    title: string;
    body: string | undefined;
    author: string | undefined;
    revision: number | undefined;
    status: "open" | "closed" | undefined;
  },
): Promise<void> {
  const contentChanged =
    ticket.githubTitle !== content.title ||
    (ticket.githubBody ?? "") !== (content.body ?? "");
  if (content.status !== undefined)
    await applyMonotonicGitHubTicketState(
      ctx,
      ticket,
      content.status,
      content.revision,
      undefined,
    );
  await ctx.db.patch(ticket._id, {
    githubRepo: repository.githubRepo,
    githubTitle: content.title,
    githubBody: content.body,
    githubAuthor: content.author,
    aiInputVersion: contentChanged
      ? ticket.aiInputVersion + 1
      : ticket.aiInputVersion,
    ...(contentChanged ? { githubInitialProcessingPending: true } : {}),
    ...(content.revision !== undefined
      ? { githubContentUpdatedAt: content.revision }
      : {}),
  });
  if (contentChanged)
    await retireTicketActionsForNewInput(ctx, repository, ticket._id);
}

/**
 * Start the first run that closing or deleting the ticket held back or cut
 * short. Without such work this does nothing, so it is safe to repeat.
 */
export async function resumeInitialProcessing(
  ctx: MutationCtx,
  repository: Doc<"repositories">,
  ticketId: Id<"tickets">,
  { requestedByOwner = false } = {},
): Promise<void> {
  const ticket = await ctx.db.get(ticketId);
  if (ticket?.status !== "open" || ticket.deletedAt !== undefined) return;
  if (ticket.githubInitialProcessingPending !== true) {
    if (ticket.firstRunCutShort !== true) return;
    if (!requestedByOwner && !(await claimRestart(ctx, ticketId))) {
      await recordSkippedRun(ctx, ticketId, RESTART_LIMIT_MESSAGE);
      return;
    }
  }
  await scheduleNewTicketProcessing(ctx, {
    repository,
    ticketId,
    title: ticket.githubTitle,
    body: ticket.githubBody,
    label: `${ticket.ticketType} #${ticket.githubNumber}`,
  });
}

async function getPendingInitialRun(
  ctx: MutationCtx,
  ticket: Doc<"tickets">,
): Promise<Id<"_scheduled_functions"> | undefined> {
  if (!ticket.githubInitialProcessingScheduleId) return undefined;
  const scheduled = await ctx.db.system.get(
    ticket.githubInitialProcessingScheduleId,
  );
  return scheduled?.state.kind === "pending" ? scheduled._id : undefined;
}

/**
 * Whether new ticket content may start assistant work for the GitHub user
 * who wrote it. Content that replaces a run that has not started yet, such as
 * a burst of edits, is not counted again; anything else counts.
 */
async function acceptContentTrigger(
  ctx: MutationCtx,
  args: {
    repository: Doc<"repositories">;
    ticket?: Doc<"tickets">;
    githubUserId?: number;
    authorAssociation?: string;
    source: "issue" | "discussion";
  },
): Promise<boolean> {
  if (args.githubUserId === undefined) return true;
  if (args.ticket && (await getPendingInitialRun(ctx, args.ticket)))
    return true;
  return await claimAssistantTrigger(ctx, {
    repository: args.repository,
    githubUserId: args.githubUserId,
    authorAssociation: args.authorAssociation,
    source: args.source,
  });
}

/** Stop initial processing for a paused user and say why on the ticket. */
async function recordAssistantTriggerPaused(
  ctx: MutationCtx,
  ticketId: Id<"tickets">,
): Promise<void> {
  const ticket = await ctx.db.get(ticketId);
  if (!ticket) return;
  await ctx.db.patch(ticket._id, {
    githubInitialProcessingPending: undefined,
    githubInitialProcessingGeneration: undefined,
    githubInitialProcessingAiInputVersion: undefined,
    githubInitialProcessingExpiresAt: undefined,
    githubInitialProcessingLeaseUntil: undefined,
    githubInitialProcessingScheduleId: undefined,
    firstRunCutShort: undefined,
  });
  await recordSkippedRun(ctx, ticket._id, ASSISTANT_TRIGGER_PAUSED_MESSAGE);
}

/** Show on the ticket why Gitdog started nothing, once in a row. */
async function recordSkippedRun(
  ctx: MutationCtx,
  ticketId: Id<"tickets">,
  reason: string,
): Promise<void> {
  const latest = await ctx.db
    .query("ticketActions")
    .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
    .order("desc")
    .first();
  if (latest?.status === "failed" && latest.errorMessage === reason) return;
  const now = Date.now();
  await ctx.db.insert("ticketActions", {
    ticketId,
    actionType: "answer",
    chatHistory: [],
    proposalVersion: 0,
    status: "failed",
    errorMessage: reason,
    createdAt: now,
    completedAt: now,
  });
}

/**
 * Create a ticket from a GitHub issue (triggered by webhook)
 */
export const createFromGithubIssue = internalMutation({
  args: {
    installationId: v.number(),
    githubRepositoryId: v.number(),
    repositoryFullName: v.string(),
    issueNumber: v.number(),
    issueTitle: v.string(),
    issueBody: v.optional(v.string()),
    issueUrl: v.string(),
    issueAuthor: v.optional(v.string()),
    action: v.string(),
    trustedExecutionKey: v.optional(v.string()),
    githubState: v.optional(v.union(v.literal("open"), v.literal("closed"))),
    githubStateUpdatedAt: v.optional(v.number()),
    deliveryId: v.optional(v.string()),
    // The GitHub user whose action sent this event.
    githubUserId: v.optional(v.number()),
    // GitHub's author_association for the issue or discussion author.
    authorAssociation: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    console.log("Creating or updating a GitHub issue ticket", {
      githubRepositoryId: args.githubRepositoryId,
      issueNumber: args.issueNumber,
      action: args.action,
    });

    const repository = await findRepositoryForWebhook(
      ctx,
      args.installationId,
      args.githubRepositoryId,
    );

    if (!repository) {
      return null;
    }
    // Claimed only now: an event dropped above can still be delivered again.
    if (!(await claimWebhookDelivery(ctx, args.deliveryId))) {
      console.log("Ignored a redelivered issue webhook");
      return null;
    }
    if (isValidGitHubStateRevision(args.githubStateUpdatedAt)) {
      await supersedePendingTicketStateAttestation(ctx, {
        installationId: args.installationId,
        githubRepositoryId: args.githubRepositoryId,
        repositoryFullName: args.repositoryFullName,
        githubNumber: args.issueNumber,
        ticketType: "issue",
      });
    }

    // Check if Issue Assistant is enabled
    if (
      !repository.settings.issueAssistantEnabled &&
      !args.trustedExecutionKey
    ) {
      console.log("Issue Assistant disabled for repository:", repository._id);
      return null;
    }

    // Find existing ticket using composite index
    // Note: issue and discussion can have the same number, so filter by ticketType
    const existingTickets = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", args.issueNumber),
      )
      .take(3);

    const existing = existingTickets.find((t) => t.ticketType === "issue");

    const desiredStatus =
      args.githubState ?? (args.action === "opened" ? "open" : undefined);

    if (existing) {
      if (
        args.trustedExecutionKey !== undefined &&
        isValidGitHubStateRevision(args.githubStateUpdatedAt) &&
        existing.githubStateUpdatedAt !== undefined &&
        args.githubStateUpdatedAt! < existing.githubStateUpdatedAt
      ) {
        console.log("Ignored stale issue content webhook");
        return existing._id;
      }
      const contentRevision = isValidGitHubStateRevision(
        args.githubStateUpdatedAt,
      )
        ? args.githubStateUpdatedAt
        : undefined;
      if (
        contentRevision !== undefined &&
        existing.githubContentUpdatedAt !== undefined &&
        contentRevision < existing.githubContentUpdatedAt
      ) {
        console.log("Ignored an older issue edit delivered late");
        return existing._id;
      }
      if (args.trustedExecutionKey) {
        if (desiredStatus !== undefined) {
          await applyMonotonicGitHubTicketState(
            ctx,
            existing,
            desiredStatus,
            args.githubStateUpdatedAt,
            undefined,
          );
        }
        const applied = await applyTrustedFormatExecutionEdit(ctx, {
          ticket: existing,
          executionKey: args.trustedExecutionKey,
          title: args.issueTitle,
          body: args.issueBody,
          author: args.issueAuthor,
          githubRepo: repository.githubRepo,
        });
        if (applied) {
          if (contentRevision !== undefined) {
            await ctx.db.patch(existing._id, {
              githubContentUpdatedAt: contentRevision,
            });
          }
          console.log("Applied trusted Gitdog issue formatting edit");
          return existing._id;
        }
        console.warn("Ignored unrecognized Gitdog issue formatting marker");
        return existing._id;
      }
      if (isDeletedTicket(existing)) {
        await refreshDeletedTicket(ctx, repository, existing, {
          title: args.issueTitle,
          body: args.issueBody,
          author: args.issueAuthor,
          revision: contentRevision,
          status: desiredStatus,
        });
        return existing._id;
      }
      const wasLifecycleOnly = existing.githubLifecycleOnly === true;
      const contentChanged =
        existing.githubTitle !== args.issueTitle ||
        (existing.githubBody ?? "") !== (args.issueBody ?? "");
      const triggerAccepted =
        !(wasLifecycleOnly || contentChanged) ||
        (await acceptContentTrigger(ctx, {
          repository,
          ticket: existing,
          githubUserId: args.githubUserId,
          authorAssociation: args.authorAssociation,
          source: "issue",
        }));
      let resultingStatus = existing.status;
      let stateNeedsAttestation = false;
      if (desiredStatus !== undefined) {
        const lifecycleResult = await applyMonotonicGitHubTicketState(
          ctx,
          existing,
          desiredStatus,
          args.githubStateUpdatedAt,
          undefined,
        );
        if (lifecycleResult === "applied") {
          resultingStatus = desiredStatus;
        } else if (lifecycleResult === "attest") {
          stateNeedsAttestation = true;
          await scheduleTicketStateAttestation(ctx, {
            installationId: args.installationId,
            githubRepositoryId: args.githubRepositoryId,
            repositoryFullName: args.repositoryFullName,
            githubNumber: args.issueNumber,
            ticketType: "issue",
            resumeInitialProcessing:
              triggerAccepted && (wasLifecycleOnly || contentChanged),
          });
        }
      } else if (args.action === "edited") {
        stateNeedsAttestation = true;
        await scheduleTicketStateAttestation(ctx, {
          installationId: args.installationId,
          githubRepositoryId: args.githubRepositoryId,
          repositoryFullName: args.repositoryFullName,
          githubNumber: args.issueNumber,
          ticketType: "issue",
          resumeInitialProcessing:
            triggerAccepted && (wasLifecycleOnly || contentChanged),
        });
      }

      const initialProcessingPending =
        triggerAccepted &&
        (existing.githubInitialProcessingPending === true ||
          wasLifecycleOnly ||
          contentChanged);
      await ctx.db.patch(existing._id, {
        githubRepo: repository.githubRepo,
        githubTitle: args.issueTitle,
        githubBody: args.issueBody,
        githubAuthor: args.issueAuthor,
        aiInputVersion: contentChanged
          ? existing.aiInputVersion + 1
          : existing.aiInputVersion,
        ...(contentRevision !== undefined
          ? { githubContentUpdatedAt: contentRevision }
          : {}),
        ...(wasLifecycleOnly
          ? { githubLifecycleOnly: undefined, deletedAt: undefined }
          : {}),
        ...(initialProcessingPending &&
        (resultingStatus !== "open" || stateNeedsAttestation)
          ? { githubInitialProcessingPending: true }
          : {}),
      });
      // A refused request leaves the existing answer in place.
      if (contentChanged && triggerAccepted) {
        await retireTicketActionsForNewInput(ctx, repository, existing._id);
      }
      if (
        initialProcessingPending &&
        resultingStatus === "open" &&
        !stateNeedsAttestation
      ) {
        await scheduleNewTicketProcessing(ctx, {
          repository,
          ticketId: existing._id,
          title: args.issueTitle,
          body: args.issueBody,
          label: `issue #${args.issueNumber}`,
          delayMs:
            contentChanged && args.action === "edited"
              ? EDIT_REPROCESS_DELAY_MS
              : undefined,
        });
      }
      if (!triggerAccepted) {
        await recordAssistantTriggerPaused(ctx, existing._id);
      }
      console.log("Updated existing ticket:", existing._id);
      return existing._id;
    }

    if (args.trustedExecutionKey) {
      console.warn("Ignored Gitdog formatting edit without an existing issue");
      return null;
    }

    if (
      args.action === "edited" &&
      (desiredStatus === undefined ||
        !isValidGitHubStateRevision(args.githubStateUpdatedAt))
    ) {
      await scheduleTicketStateAttestation(ctx, {
        installationId: args.installationId,
        githubRepositoryId: args.githubRepositoryId,
        repositoryFullName: args.repositoryFullName,
        githubNumber: args.issueNumber,
        ticketType: "issue",
      });
      return null;
    }

    // Create new ticket
    const now = Date.now();
    const initialStatus = desiredStatus ?? "open";
    const triggerAccepted = await acceptContentTrigger(ctx, {
      repository,
      githubUserId: args.githubUserId,
      authorAssociation: args.authorAssociation,
      source: "issue",
    });
    const ticketId = await ctx.db.insert("tickets", {
      repositoryId: repository._id,
      userId: repository.userId,
      githubRepo: repository.githubRepo,
      ticketType: "issue",
      githubNumber: args.issueNumber,
      githubTitle: args.issueTitle,
      githubBody: args.issueBody,
      githubAuthor: args.issueAuthor,
      aiInputVersion: 1,
      status: initialStatus,
      githubStateUpdatedAt: args.githubStateUpdatedAt,
      githubContentUpdatedAt: isValidGitHubStateRevision(
        args.githubStateUpdatedAt,
      )
        ? args.githubStateUpdatedAt
        : undefined,
      githubInitialProcessingPending:
        initialStatus === "closed" && triggerAccepted ? true : undefined,
      createdAt: now,
      closedAt: initialStatus === "closed" ? now : undefined,
    });

    console.log("Created new ticket:", ticketId);
    if (!triggerAccepted) {
      await recordAssistantTriggerPaused(ctx, ticketId);
    } else if (initialStatus === "open") {
      await scheduleNewTicketProcessing(ctx, {
        repository,
        ticketId,
        title: args.issueTitle,
        body: args.issueBody,
        label: `issue #${args.issueNumber}`,
      });
    }
    return ticketId;
  },
});

/**
 * Close a ticket by GitHub number (triggered by webhook)
 */
async function applyMonotonicGitHubTicketState(
  ctx: MutationCtx,
  ticket: Doc<"tickets">,
  desiredStatus: "open" | "closed",
  githubStateUpdatedAt: number | undefined,
  githubStateAttestedAt: number | undefined,
): Promise<"applied" | "ignored" | "attest"> {
  if (
    githubStateUpdatedAt === undefined ||
    !Number.isSafeInteger(githubStateUpdatedAt) ||
    githubStateUpdatedAt <= 0
  ) {
    return "attest";
  }
  const attestedAt =
    githubStateAttestedAt !== undefined &&
    Number.isSafeInteger(githubStateAttestedAt) &&
    githubStateAttestedAt > 0
      ? githubStateAttestedAt
      : undefined;
  const storedRevision = ticket.githubStateUpdatedAt;
  if (storedRevision !== undefined && githubStateUpdatedAt < storedRevision) {
    return "ignored";
  }
  if (storedRevision === githubStateUpdatedAt) {
    if (ticket.status === desiredStatus) {
      if (
        attestedAt !== undefined &&
        attestedAt > (ticket.githubStateAttestedAt ?? 0)
      ) {
        await ctx.db.patch(ticket._id, {
          githubStateAttestedAt: attestedAt,
        });
      }
      return "ignored";
    }
    if (attestedAt === undefined) {
      return "attest";
    }
    if (attestedAt <= (ticket.githubStateAttestedAt ?? 0)) {
      return "ignored";
    }
  }

  await ctx.db.patch(ticket._id, {
    status: desiredStatus,
    closedAt:
      desiredStatus === "closed" ? (ticket.closedAt ?? Date.now()) : undefined,
    githubStateUpdatedAt,
    githubStateAttestedAt: attestedAt,
  });
  return "applied";
}

/**
 * Ask GitHub for the ticket's state. A first run that has not started waits
 * for the answer; work in progress goes on, and only its write waits.
 */
export async function scheduleTicketStateAttestation(
  ctx: MutationCtx,
  args: {
    installationId: number;
    githubRepositoryId: number;
    repositoryFullName: string;
    githubNumber: number;
    ticketType: "issue" | "discussion";
    resumeInitialProcessing?: boolean;
  },
): Promise<void> {
  const existing = await ctx.db
    .query("ticketStateAttestationJobs")
    .withIndex("by_target", (q) =>
      q
        .eq("installationId", args.installationId)
        .eq("githubRepositoryId", args.githubRepositoryId)
        .eq("ticketType", args.ticketType)
        .eq("githubNumber", args.githubNumber),
    )
    .unique();
  let shouldResumeInitialProcessing =
    existing?.resumeInitialProcessing === true ||
    args.resumeInitialProcessing === true;
  const repository = await findRepositoryForWebhook(
    ctx,
    args.installationId,
    args.githubRepositoryId,
  );
  if (repository) {
    const candidates = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", args.githubNumber),
      )
      .take(3);
    const ticket = candidates.find(
      (candidate) => candidate.ticketType === args.ticketType,
    );
    if (ticket) {
      if (ticket.githubInitialProcessingScheduleId) {
        const scheduled = await ctx.db.system.get(
          ticket.githubInitialProcessingScheduleId,
        );
        if (scheduled?.state.kind === "pending") {
          await ctx.scheduler.cancel(ticket.githubInitialProcessingScheduleId);
        }
      }
      shouldResumeInitialProcessing =
        shouldResumeInitialProcessing ||
        ticket.githubInitialProcessingPending === true ||
        ticket.githubLifecycleOnly === true;
      await ctx.db.patch(ticket._id, {
        githubStateAttestationPending: true,
        githubInitialProcessingPending: shouldResumeInitialProcessing
          ? true
          : undefined,
        githubInitialProcessingGeneration:
          (ticket.githubInitialProcessingGeneration ?? 0) + 1,
        githubInitialProcessingAiInputVersion: ticket.aiInputVersion,
        githubInitialProcessingExpiresAt: undefined,
        githubInitialProcessingLeaseUntil: undefined,
        githubInitialProcessingScheduleId: undefined,
      });
    } else {
      shouldResumeInitialProcessing = true;
    }
  } else {
    shouldResumeInitialProcessing = true;
  }
  if (existing?.scheduleId) {
    const scheduled = await ctx.db.system.get(existing.scheduleId);
    if (scheduled?.state.kind === "pending") {
      await ctx.scheduler.cancel(existing.scheduleId);
    }
  }
  const now = Date.now();
  const generation = (existing?.generation ?? 0) + 1;
  const jobId = existing
    ? existing._id
    : await ctx.db.insert("ticketStateAttestationJobs", {
        ...args,
        generation,
        status: "pending",
        retryCount: 0,
        resumeInitialProcessing: shouldResumeInitialProcessing,
        nextAttemptAt: now + TICKET_STATE_ATTESTATION_LEASE_MS,
        expiresAt: now + TICKET_STATE_ATTESTATION_TTL_MS,
        createdAt: now,
        updatedAt: now,
      });
  const scheduleId = await ctx.scheduler.runAfter(
    0,
    internal.github.action.reconcileTicketWebhookState,
    { jobId, expectedGeneration: generation },
  );
  await ctx.db.patch(jobId, {
    ...args,
    generation,
    status: "pending",
    retryCount: 0,
    resumeInitialProcessing: shouldResumeInitialProcessing,
    nextAttemptAt: now + TICKET_STATE_ATTESTATION_LEASE_MS,
    expiresAt: now + TICKET_STATE_ATTESTATION_TTL_MS,
    scheduleId,
    lastError: undefined,
    updatedAt: now,
    completedAt: undefined,
  });
}

async function retireSatisfiedTicketStateAttestation(
  ctx: MutationCtx,
  args: {
    installationId: number;
    githubRepositoryId: number;
    githubNumber: number;
    ticketType: "issue" | "discussion";
  },
): Promise<void> {
  const job = await ctx.db
    .query("ticketStateAttestationJobs")
    .withIndex("by_target", (q) =>
      q
        .eq("installationId", args.installationId)
        .eq("githubRepositoryId", args.githubRepositoryId)
        .eq("ticketType", args.ticketType)
        .eq("githubNumber", args.githubNumber),
    )
    .unique();
  if (!job) return;
  if (job.scheduleId) {
    const scheduled = await ctx.db.system.get(job.scheduleId);
    if (scheduled?.state.kind === "pending") {
      await ctx.scheduler.cancel(job.scheduleId);
    }
  }
  await ctx.db.delete(job._id);
  const repository = await findRepositoryForWebhook(
    ctx,
    args.installationId,
    args.githubRepositoryId,
  );
  if (!repository) return;
  const tickets = await ctx.db
    .query("tickets")
    .withIndex("by_github_number", (q) =>
      q
        .eq("repositoryId", repository._id)
        .eq("githubNumber", args.githubNumber),
    )
    .take(3);
  const ticket = tickets.find(
    (candidate) => candidate.ticketType === args.ticketType,
  );
  if (ticket?.githubStateAttestationPending === true) {
    await ctx.db.patch(ticket._id, {
      githubStateAttestationPending: undefined,
    });
  }
}

async function supersedePendingTicketStateAttestation(
  ctx: MutationCtx,
  args: {
    installationId: number;
    githubRepositoryId: number;
    repositoryFullName: string;
    githubNumber: number;
    ticketType: "issue" | "discussion";
  },
): Promise<boolean> {
  const job = await ctx.db
    .query("ticketStateAttestationJobs")
    .withIndex("by_target", (q) =>
      q
        .eq("installationId", args.installationId)
        .eq("githubRepositoryId", args.githubRepositoryId)
        .eq("ticketType", args.ticketType)
        .eq("githubNumber", args.githubNumber),
    )
    .unique();
  if (job?.status !== "pending") return false;
  await scheduleTicketStateAttestation(ctx, {
    installationId: args.installationId,
    githubRepositoryId: args.githubRepositoryId,
    repositoryFullName: args.repositoryFullName,
    githubNumber: args.githubNumber,
    ticketType: args.ticketType,
    resumeInitialProcessing: job.resumeInitialProcessing,
  });
  return true;
}

export const claimTicketStateAttestation = internalMutation({
  args: {
    jobId: v.id("ticketStateAttestationJobs"),
    expectedGeneration: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (
      !job ||
      job.status !== "pending" ||
      job.generation !== args.expectedGeneration ||
      job.expiresAt <= Date.now()
    ) {
      return null;
    }
    await ctx.db.patch(job._id, {
      nextAttemptAt: Date.now() + TICKET_STATE_ATTESTATION_LEASE_MS,
      updatedAt: Date.now(),
    });
    return job;
  },
});

export const scheduleTicketStateAttestationRetry = internalMutation({
  args: {
    jobId: v.id("ticketStateAttestationJobs"),
    expectedGeneration: v.number(),
    retryCount: v.number(),
    delayMs: v.number(),
    errorMessage: v.string(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (
      !job ||
      job.status !== "pending" ||
      job.generation !== args.expectedGeneration ||
      job.expiresAt <= Date.now()
    ) {
      return false;
    }
    // A paused repository can come back; a disconnected one cannot.
    const repositories = (
      await ctx.db
        .query("repositories")
        .withIndex("by_github_repository_id", (q) =>
          q.eq("githubRepositoryId", job.githubRepositoryId),
        )
        .take(20)
    ).filter((repository) => repository.disconnectCleanupPending !== true);
    if (repositories.length === 0) {
      await ctx.db.delete(job._id);
      return false;
    }
    // Reinstalling the app gives the repository a new installation.
    const installationId = repositories.some(
      (repository) => repository.installationId === job.installationId,
    )
      ? job.installationId
      : (resolveUniquePreferredRepositoryIdentity(repositories).repository
          ?.installationId ?? job.installationId);
    if (installationId !== job.installationId) {
      const newer = await ctx.db
        .query("ticketStateAttestationJobs")
        .withIndex("by_target", (q) =>
          q
            .eq("installationId", installationId)
            .eq("githubRepositoryId", job.githubRepositoryId)
            .eq("ticketType", job.ticketType)
            .eq("githubNumber", job.githubNumber),
        )
        .unique();
      if (newer) {
        await ctx.db.delete(job._id);
        return false;
      }
    }
    if (job.scheduleId) {
      const scheduled = await ctx.db.system.get(job.scheduleId);
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(job.scheduleId);
      }
    }
    const now = Date.now();
    const delayMs = Math.max(0, args.delayMs);
    const scheduleId = await ctx.scheduler.runAfter(
      delayMs,
      internal.github.action.reconcileTicketWebhookState,
      { jobId: job._id, expectedGeneration: args.expectedGeneration },
    );
    await ctx.db.patch(job._id, {
      installationId,
      retryCount: Math.max(0, Math.floor(args.retryCount)),
      nextAttemptAt: now + delayMs + TICKET_STATE_ATTESTATION_LEASE_MS,
      scheduleId,
      lastError: args.errorMessage.slice(0, 500),
      updatedAt: now,
    });
    return true;
  },
});

/** CAS the attestation generation and apply the live GitHub snapshot atomically. */
export const applyTicketStateAttestation = internalMutation({
  args: {
    jobId: v.id("ticketStateAttestationJobs"),
    expectedGeneration: v.number(),
    githubState: v.union(v.literal("open"), v.literal("closed")),
    githubStateUpdatedAt: v.number(),
    githubStateAttestedAt: v.number(),
    githubTitle: v.string(),
    githubBody: v.optional(v.string()),
    githubAuthor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (
      !job ||
      job.status !== "pending" ||
      job.generation !== args.expectedGeneration ||
      job.expiresAt <= Date.now()
    ) {
      return false;
    }
    const repository = await findRepositoryForWebhook(
      ctx,
      job.installationId,
      job.githubRepositoryId,
    );
    if (!repository)
      throw new Error("Repository is unavailable for attestation");

    const candidates = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", job.githubNumber),
      )
      .take(3);
    const existing = candidates.find(
      (candidate) => candidate.ticketType === job.ticketType,
    );
    let ticketId: Id<"tickets">;
    if (!existing) {
      const now = Date.now();
      ticketId = await ctx.db.insert("tickets", {
        repositoryId: repository._id,
        userId: repository.userId,
        githubRepo: repository.githubRepo,
        ticketType: job.ticketType,
        githubNumber: job.githubNumber,
        githubTitle: args.githubTitle,
        githubBody: args.githubBody,
        githubAuthor: args.githubAuthor,
        aiInputVersion: 1,
        status: args.githubState,
        githubStateUpdatedAt: args.githubStateUpdatedAt,
        githubStateAttestedAt: args.githubStateAttestedAt,
        githubInitialProcessingPending: true,
        createdAt: now,
        closedAt: args.githubState === "closed" ? now : undefined,
      });
    } else {
      const contentChanged =
        existing.githubTitle !== args.githubTitle ||
        (existing.githubBody ?? "") !== (args.githubBody ?? "");
      // A run that still has to start covers the new content too, and only
      // the owner can start one on a deleted ticket.
      const runWaits =
        job.resumeInitialProcessing ||
        existing.githubInitialProcessingPending === true ||
        existing.githubLifecycleOnly === true;
      const mayStartWork =
        runWaits ||
        (contentChanged &&
          (isDeletedTicket(existing) ||
            (await claimRestart(ctx, existing._id))));
      await applyMonotonicGitHubTicketState(
        ctx,
        existing,
        args.githubState,
        args.githubStateUpdatedAt,
        args.githubStateAttestedAt,
      );
      ticketId = existing._id;
      await ctx.db.patch(existing._id, {
        githubRepo: repository.githubRepo,
        githubTitle: args.githubTitle,
        githubBody: args.githubBody,
        githubAuthor: args.githubAuthor,
        aiInputVersion: contentChanged
          ? existing.aiInputVersion + 1
          : existing.aiInputVersion,
        githubLifecycleOnly: undefined,
        deletedAt: isDeletedTicket(existing) ? existing.deletedAt : undefined,
        githubStateAttestationPending: undefined,
        githubInitialProcessingPending: mayStartWork ? true : undefined,
        githubInitialProcessingGeneration: mayStartWork
          ? existing.githubInitialProcessingGeneration
          : undefined,
        githubInitialProcessingAiInputVersion: mayStartWork
          ? contentChanged
            ? existing.aiInputVersion + 1
            : existing.aiInputVersion
          : undefined,
        githubInitialProcessingExpiresAt: undefined,
        githubInitialProcessingLeaseUntil: undefined,
        githubInitialProcessingScheduleId: undefined,
      });
      if (contentChanged)
        await retireTicketActionsForNewInput(
          ctx,
          repository,
          existing._id,
          mayStartWork,
        );
      if (contentChanged && !mayStartWork)
        await recordSkippedRun(ctx, existing._id, RESTART_LIMIT_MESSAGE);
    }

    if (job.scheduleId) {
      const scheduled = await ctx.db.system.get(job.scheduleId);
      if (scheduled?.state.kind === "pending") {
        await ctx.scheduler.cancel(job.scheduleId);
      }
    }
    await ctx.db.delete(job._id);
    await resumeInitialProcessing(ctx, repository, ticketId);
    return true;
  },
});

/** Start a check over: at once, with quick retries. */
async function restartTicketStateAttestation(
  ctx: MutationCtx,
  job: Doc<"ticketStateAttestationJobs">,
): Promise<void> {
  if (job.scheduleId) {
    const scheduled = await ctx.db.system.get(job.scheduleId);
    if (scheduled?.state.kind === "pending") {
      await ctx.scheduler.cancel(job.scheduleId);
    }
  }
  const now = Date.now();
  const generation = job.generation + 1;
  const scheduleId = await ctx.scheduler.runAfter(
    0,
    internal.github.action.reconcileTicketWebhookState,
    { jobId: job._id, expectedGeneration: generation },
  );
  await ctx.db.patch(job._id, {
    generation,
    retryCount: 0,
    nextAttemptAt: now + TICKET_STATE_ATTESTATION_LEASE_MS,
    expiresAt: now + TICKET_STATE_ATTESTATION_TTL_MS,
    scheduleId,
    updatedAt: now,
  });
}

/** Run a resumed repository's waiting checks now; paused, they slowed down. */
export async function resumeTicketStateAttestations(
  ctx: MutationCtx,
  repository: Doc<"repositories">,
): Promise<void> {
  const jobs = await ctx.db
    .query("ticketStateAttestationJobs")
    .withIndex("by_target", (q) =>
      q
        .eq("installationId", repository.installationId)
        .eq("githubRepositoryId", repository.githubRepositoryId),
    )
    .take(TICKET_STATE_ATTESTATION_RECOVERY_LIMIT);
  for (const job of jobs) await restartTicketStateAttestation(ctx, job);
}

/** Close a ticket that GitHub no longer has, unless a newer event came in. */
export const closeMissingTicket = internalMutation({
  args: {
    jobId: v.id("ticketStateAttestationJobs"),
    expectedGeneration: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (
      job?.status !== "pending" ||
      job.generation !== args.expectedGeneration
    ) {
      return;
    }
    const now = Date.now();
    const repository = await findRepositoryForWebhook(
      ctx,
      job.installationId,
      job.githubRepositoryId,
    );
    if (!repository) return;
    const tickets = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", job.githubNumber),
      )
      .take(3);
    const ticket = tickets.find(
      (candidate) => candidate.ticketType === job.ticketType,
    );
    if (ticket)
      await applyMonotonicGitHubTicketState(ctx, ticket, "closed", now, now);
    await retireSatisfiedTicketStateAttestation(ctx, job);
  },
});

export const recoverTicketStateAttestations = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query("ticketStateAttestationJobs")
      .withIndex("by_status_and_expiration", (q) =>
        q.eq("status", "pending").gt("expiresAt", 0).lte("expiresAt", now),
      )
      .take(TICKET_STATE_ATTESTATION_RECOVERY_LIMIT);
    for (const job of expired) await restartTicketStateAttestation(ctx, job);

    const due = await ctx.db
      .query("ticketStateAttestationJobs")
      .withIndex("by_status_and_next_attempt", (q) =>
        q
          .eq("status", "pending")
          .gt("nextAttemptAt", 0)
          .lte("nextAttemptAt", now),
      )
      .take(TICKET_STATE_ATTESTATION_RECOVERY_LIMIT);
    let scheduled = 0;
    for (const job of due) {
      if (job.expiresAt <= now) continue;
      if (job.scheduleId) {
        const tracked = await ctx.db.system.get(job.scheduleId);
        if (
          tracked?.state.kind === "pending" ||
          tracked?.state.kind === "inProgress"
        ) {
          continue;
        }
      }
      const scheduleId = await ctx.scheduler.runAfter(
        0,
        internal.github.action.reconcileTicketWebhookState,
        { jobId: job._id, expectedGeneration: job.generation },
      );
      await ctx.db.patch(job._id, {
        scheduleId,
        nextAttemptAt: now + TICKET_STATE_ATTESTATION_LEASE_MS,
        updatedAt: now,
      });
      scheduled += 1;
    }
    return { restarted: expired.length, scheduled };
  },
});

function isValidGitHubStateRevision(
  value: number | undefined,
): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

async function createLifecycleOnlyTicket(
  ctx: MutationCtx,
  args: {
    repository: Doc<"repositories">;
    githubNumber: number;
    ticketType: "issue" | "discussion";
    desiredStatus: "open" | "closed";
    githubStateUpdatedAt: number;
    githubStateAttestedAt?: number;
  },
): Promise<Id<"tickets">> {
  const now = Date.now();
  const githubStateAttestedAt = isValidGitHubStateRevision(
    args.githubStateAttestedAt,
  )
    ? args.githubStateAttestedAt
    : undefined;
  return await ctx.db.insert("tickets", {
    repositoryId: args.repository._id,
    userId: args.repository.userId,
    githubRepo: args.repository.githubRepo,
    ticketType: args.ticketType,
    githubNumber: args.githubNumber,
    githubTitle: "",
    aiInputVersion: 1,
    status: args.desiredStatus,
    githubStateUpdatedAt: args.githubStateUpdatedAt,
    githubStateAttestedAt,
    githubLifecycleOnly: true,
    githubInitialProcessingPending: true,
    createdAt: now,
    closedAt: args.desiredStatus === "closed" ? now : undefined,
    deletedAt: now,
  });
}

export const closeByGithubNumber = internalMutation({
  args: {
    installationId: v.number(),
    githubRepositoryId: v.number(),
    repositoryFullName: v.string(),
    githubNumber: v.number(),
    ticketType: v.union(v.literal("issue"), v.literal("discussion")),
    githubStateUpdatedAt: v.optional(v.number()),
    githubStateAttestedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    console.log(`Closing ${args.ticketType} ticket from GitHub`, {
      githubRepositoryId: args.githubRepositoryId,
      githubNumber: args.githubNumber,
    });

    const repository = await findRepositoryForWebhook(
      ctx,
      args.installationId,
      args.githubRepositoryId,
    );

    if (!repository) {
      return null;
    }
    if (isValidGitHubStateRevision(args.githubStateUpdatedAt)) {
      await supersedePendingTicketStateAttestation(ctx, args);
    }
    if (isValidGitHubStateRevision(args.githubStateAttestedAt)) {
      await retireSatisfiedTicketStateAttestation(ctx, args);
    }

    // Issue and discussion numbers share a namespace only within their own type.
    const tickets = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", args.githubNumber),
      )
      .take(3);

    const ticket = tickets.find(
      (candidate) => candidate.ticketType === args.ticketType,
    );

    if (!ticket) {
      if (!isValidGitHubStateRevision(args.githubStateUpdatedAt)) {
        await scheduleTicketStateAttestation(ctx, {
          installationId: args.installationId,
          githubRepositoryId: args.githubRepositoryId,
          repositoryFullName: args.repositoryFullName,
          githubNumber: args.githubNumber,
          ticketType: args.ticketType,
        });
        return null;
      }
      return await createLifecycleOnlyTicket(ctx, {
        repository,
        githubNumber: args.githubNumber,
        ticketType: args.ticketType,
        desiredStatus: "closed",
        githubStateUpdatedAt: args.githubStateUpdatedAt,
        githubStateAttestedAt: args.githubStateAttestedAt,
      });
    }

    const result = await applyMonotonicGitHubTicketState(
      ctx,
      ticket,
      "closed",
      args.githubStateUpdatedAt,
      args.githubStateAttestedAt,
    );
    if (result === "attest") {
      await scheduleTicketStateAttestation(ctx, {
        installationId: args.installationId,
        githubRepositoryId: args.githubRepositoryId,
        repositoryFullName: args.repositoryFullName,
        githubNumber: args.githubNumber,
        ticketType: args.ticketType,
      });
      return ticket._id;
    }

    console.log(
      result === "applied" ? "Closed ticket:" : "Ignored stale close:",
      ticket._id,
    );
    return ticket._id;
  },
});

/**
 * Reopen a ticket by GitHub number (triggered by webhook).
 * Issue and discussion numbers may overlap, so ticketType is mandatory.
 */
export const reopenByGithubNumber = internalMutation({
  args: {
    installationId: v.number(),
    githubRepositoryId: v.number(),
    repositoryFullName: v.string(),
    githubNumber: v.number(),
    ticketType: v.union(v.literal("issue"), v.literal("discussion")),
    githubStateUpdatedAt: v.optional(v.number()),
    githubStateAttestedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    console.log(`Reopening ${args.ticketType} ticket from GitHub`, {
      githubRepositoryId: args.githubRepositoryId,
      githubNumber: args.githubNumber,
    });

    const repository = await findRepositoryForWebhook(
      ctx,
      args.installationId,
      args.githubRepositoryId,
    );

    if (!repository) {
      return null;
    }
    if (isValidGitHubStateRevision(args.githubStateUpdatedAt)) {
      await supersedePendingTicketStateAttestation(ctx, args);
    }
    if (isValidGitHubStateRevision(args.githubStateAttestedAt)) {
      await retireSatisfiedTicketStateAttestation(ctx, args);
    }

    const tickets = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", args.githubNumber),
      )
      .take(3);

    const ticket = tickets.find(
      (candidate) => candidate.ticketType === args.ticketType,
    );

    if (!ticket) {
      if (!isValidGitHubStateRevision(args.githubStateUpdatedAt)) {
        await scheduleTicketStateAttestation(ctx, {
          installationId: args.installationId,
          githubRepositoryId: args.githubRepositoryId,
          repositoryFullName: args.repositoryFullName,
          githubNumber: args.githubNumber,
          ticketType: args.ticketType,
        });
        return null;
      }
      return await createLifecycleOnlyTicket(ctx, {
        repository,
        githubNumber: args.githubNumber,
        ticketType: args.ticketType,
        desiredStatus: "open",
        githubStateUpdatedAt: args.githubStateUpdatedAt,
        githubStateAttestedAt: args.githubStateAttestedAt,
      });
    }

    const result = await applyMonotonicGitHubTicketState(
      ctx,
      ticket,
      "open",
      args.githubStateUpdatedAt,
      args.githubStateAttestedAt,
    );
    if (result === "attest") {
      await scheduleTicketStateAttestation(ctx, {
        installationId: args.installationId,
        githubRepositoryId: args.githubRepositoryId,
        repositoryFullName: args.repositoryFullName,
        githubNumber: args.githubNumber,
        ticketType: args.ticketType,
      });
      return ticket._id;
    }

    await resumeInitialProcessing(ctx, repository, ticket._id);

    console.log(
      result === "applied" ? "Reopened ticket:" : "Ignored stale reopen:",
      ticket._id,
    );
    return ticket._id;
  },
});

/**
 * Create a ticket from a GitHub discussion (triggered by webhook)
 */
export const createFromGithubDiscussion = internalMutation({
  args: {
    installationId: v.number(),
    githubRepositoryId: v.number(),
    repositoryFullName: v.string(),
    discussionNumber: v.number(),
    discussionTitle: v.string(),
    discussionBody: v.optional(v.string()),
    discussionUrl: v.string(),
    discussionAuthor: v.optional(v.string()),
    action: v.string(),
    trustedExecutionKey: v.optional(v.string()),
    githubState: v.optional(v.union(v.literal("open"), v.literal("closed"))),
    githubStateUpdatedAt: v.optional(v.number()),
    deliveryId: v.optional(v.string()),
    // The GitHub user whose action sent this event.
    githubUserId: v.optional(v.number()),
    // GitHub's author_association for the issue or discussion author.
    authorAssociation: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    console.log("Creating or updating a GitHub discussion ticket", {
      githubRepositoryId: args.githubRepositoryId,
      discussionNumber: args.discussionNumber,
      action: args.action,
    });

    const repository = await findRepositoryForWebhook(
      ctx,
      args.installationId,
      args.githubRepositoryId,
    );

    if (!repository) {
      return null;
    }
    // Claimed only now: an event dropped above can still be delivered again.
    if (!(await claimWebhookDelivery(ctx, args.deliveryId))) {
      console.log("Ignored a redelivered discussion webhook");
      return null;
    }
    if (isValidGitHubStateRevision(args.githubStateUpdatedAt)) {
      await supersedePendingTicketStateAttestation(ctx, {
        installationId: args.installationId,
        githubRepositoryId: args.githubRepositoryId,
        repositoryFullName: args.repositoryFullName,
        githubNumber: args.discussionNumber,
        ticketType: "discussion",
      });
    }

    // Check if Discussion Assistant is enabled
    if (
      !repository.settings.discussionAssistantEnabled &&
      !args.trustedExecutionKey
    ) {
      console.log(
        "Discussion Assistant disabled for repository:",
        repository._id,
      );
      return null;
    }

    // Find existing ticket using composite index
    // Note: we check ticketType after query since discussion number can overlap with issue number
    const existingTickets = await ctx.db
      .query("tickets")
      .withIndex("by_github_number", (q) =>
        q
          .eq("repositoryId", repository._id)
          .eq("githubNumber", args.discussionNumber),
      )
      .take(3);

    const existing = existingTickets.find((t) => t.ticketType === "discussion");

    const desiredStatus =
      args.githubState ?? (args.action === "created" ? "open" : undefined);

    if (existing) {
      if (
        args.trustedExecutionKey !== undefined &&
        isValidGitHubStateRevision(args.githubStateUpdatedAt) &&
        existing.githubStateUpdatedAt !== undefined &&
        args.githubStateUpdatedAt! < existing.githubStateUpdatedAt
      ) {
        console.log("Ignored stale discussion content webhook");
        return existing._id;
      }
      const contentRevision = isValidGitHubStateRevision(
        args.githubStateUpdatedAt,
      )
        ? args.githubStateUpdatedAt
        : undefined;
      if (
        contentRevision !== undefined &&
        existing.githubContentUpdatedAt !== undefined &&
        contentRevision < existing.githubContentUpdatedAt
      ) {
        console.log("Ignored an older discussion edit delivered late");
        return existing._id;
      }
      if (args.trustedExecutionKey) {
        if (desiredStatus !== undefined) {
          await applyMonotonicGitHubTicketState(
            ctx,
            existing,
            desiredStatus,
            args.githubStateUpdatedAt,
            undefined,
          );
        }
        const applied = await applyTrustedFormatExecutionEdit(ctx, {
          ticket: existing,
          executionKey: args.trustedExecutionKey,
          title: args.discussionTitle,
          body: args.discussionBody,
          author: args.discussionAuthor,
          githubRepo: repository.githubRepo,
        });
        if (applied) {
          if (contentRevision !== undefined) {
            await ctx.db.patch(existing._id, {
              githubContentUpdatedAt: contentRevision,
            });
          }
          console.log("Applied trusted Gitdog discussion formatting edit");
          return existing._id;
        }
        console.warn(
          "Ignored unrecognized Gitdog discussion formatting marker",
        );
        return existing._id;
      }
      if (isDeletedTicket(existing)) {
        await refreshDeletedTicket(ctx, repository, existing, {
          title: args.discussionTitle,
          body: args.discussionBody,
          author: args.discussionAuthor,
          revision: contentRevision,
          status: desiredStatus,
        });
        return existing._id;
      }
      const wasLifecycleOnly = existing.githubLifecycleOnly === true;
      const contentChanged =
        existing.githubTitle !== args.discussionTitle ||
        (existing.githubBody ?? "") !== (args.discussionBody ?? "");
      const triggerAccepted =
        !(wasLifecycleOnly || contentChanged) ||
        (await acceptContentTrigger(ctx, {
          repository,
          ticket: existing,
          githubUserId: args.githubUserId,
          authorAssociation: args.authorAssociation,
          source: "discussion",
        }));
      let resultingStatus = existing.status;
      let stateNeedsAttestation = false;
      if (desiredStatus !== undefined) {
        const lifecycleResult = await applyMonotonicGitHubTicketState(
          ctx,
          existing,
          desiredStatus,
          args.githubStateUpdatedAt,
          undefined,
        );
        if (lifecycleResult === "applied") {
          resultingStatus = desiredStatus;
        } else if (lifecycleResult === "attest") {
          stateNeedsAttestation = true;
          await scheduleTicketStateAttestation(ctx, {
            installationId: args.installationId,
            githubRepositoryId: args.githubRepositoryId,
            repositoryFullName: args.repositoryFullName,
            githubNumber: args.discussionNumber,
            ticketType: "discussion",
            resumeInitialProcessing:
              triggerAccepted && (wasLifecycleOnly || contentChanged),
          });
        }
      } else if (args.action === "edited") {
        stateNeedsAttestation = true;
        await scheduleTicketStateAttestation(ctx, {
          installationId: args.installationId,
          githubRepositoryId: args.githubRepositoryId,
          repositoryFullName: args.repositoryFullName,
          githubNumber: args.discussionNumber,
          ticketType: "discussion",
          resumeInitialProcessing:
            triggerAccepted && (wasLifecycleOnly || contentChanged),
        });
      }

      const initialProcessingPending =
        triggerAccepted &&
        (existing.githubInitialProcessingPending === true ||
          wasLifecycleOnly ||
          contentChanged);
      await ctx.db.patch(existing._id, {
        githubRepo: repository.githubRepo,
        githubTitle: args.discussionTitle,
        githubBody: args.discussionBody,
        githubAuthor: args.discussionAuthor,
        aiInputVersion: contentChanged
          ? existing.aiInputVersion + 1
          : existing.aiInputVersion,
        ...(contentRevision !== undefined
          ? { githubContentUpdatedAt: contentRevision }
          : {}),
        ...(wasLifecycleOnly
          ? { githubLifecycleOnly: undefined, deletedAt: undefined }
          : {}),
        ...(initialProcessingPending &&
        (resultingStatus !== "open" || stateNeedsAttestation)
          ? { githubInitialProcessingPending: true }
          : {}),
      });
      // A refused request leaves the existing answer in place.
      if (contentChanged && triggerAccepted) {
        await retireTicketActionsForNewInput(ctx, repository, existing._id);
      }
      if (
        initialProcessingPending &&
        resultingStatus === "open" &&
        !stateNeedsAttestation
      ) {
        await scheduleNewTicketProcessing(ctx, {
          repository,
          ticketId: existing._id,
          title: args.discussionTitle,
          body: args.discussionBody,
          label: `discussion #${args.discussionNumber}`,
          delayMs:
            contentChanged && args.action === "edited"
              ? EDIT_REPROCESS_DELAY_MS
              : undefined,
        });
      }
      if (!triggerAccepted) {
        await recordAssistantTriggerPaused(ctx, existing._id);
      }
      console.log("Updated existing ticket:", existing._id);
      return existing._id;
    }

    if (args.trustedExecutionKey) {
      console.warn(
        "Ignored Gitdog formatting edit without an existing discussion",
      );
      return null;
    }

    if (
      args.action === "edited" &&
      (desiredStatus === undefined ||
        !isValidGitHubStateRevision(args.githubStateUpdatedAt))
    ) {
      await scheduleTicketStateAttestation(ctx, {
        installationId: args.installationId,
        githubRepositoryId: args.githubRepositoryId,
        repositoryFullName: args.repositoryFullName,
        githubNumber: args.discussionNumber,
        ticketType: "discussion",
      });
      return null;
    }

    // Create new ticket
    const now = Date.now();
    const initialStatus = desiredStatus ?? "open";
    const triggerAccepted = await acceptContentTrigger(ctx, {
      repository,
      githubUserId: args.githubUserId,
      authorAssociation: args.authorAssociation,
      source: "discussion",
    });
    const ticketId = await ctx.db.insert("tickets", {
      repositoryId: repository._id,
      userId: repository.userId,
      githubRepo: repository.githubRepo,
      ticketType: "discussion",
      githubNumber: args.discussionNumber,
      githubTitle: args.discussionTitle,
      githubBody: args.discussionBody,
      githubAuthor: args.discussionAuthor,
      aiInputVersion: 1,
      status: initialStatus,
      githubStateUpdatedAt: args.githubStateUpdatedAt,
      githubContentUpdatedAt: isValidGitHubStateRevision(
        args.githubStateUpdatedAt,
      )
        ? args.githubStateUpdatedAt
        : undefined,
      githubInitialProcessingPending:
        initialStatus === "closed" && triggerAccepted ? true : undefined,
      createdAt: now,
      closedAt: initialStatus === "closed" ? now : undefined,
    });

    console.log("Created new ticket:", ticketId);
    if (!triggerAccepted) {
      await recordAssistantTriggerPaused(ctx, ticketId);
    } else if (initialStatus === "open") {
      await scheduleNewTicketProcessing(ctx, {
        repository,
        ticketId,
        title: args.discussionTitle,
        body: args.discussionBody,
        label: `discussion #${args.discussionNumber}`,
      });
    }
    return ticketId;
  },
});
