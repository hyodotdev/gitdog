import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Clean up old cached files every hour
crons.interval(
  "cleanup-old-file-cache",
  { hours: 1 },
  internal.repoIndexing.internalAction.cleanupOldFileCache,
);

// Recover active generations whose indexing heartbeat became stale. Each
// generation also arms its own watchdog, so this scan is only a backstop.
crons.interval(
  "recover-stale-repository-indexes",
  { minutes: 15 },
  internal.repoIndexing.internalAction.recoverStaleRepositoryIndexes,
  {},
);

crons.interval(
  "recover-restored-repository-indexes",
  { minutes: 5 },
  internal.github.internalMutation.recoverPendingAccessRestoreIndexes,
  {},
);

crons.interval(
  "recover-repository-removal-jobs",
  { minutes: 5 },
  internal.github.internalMutation.recoverRepositoryRemovalJobs,
  {},
);

crons.interval(
  "recover-installation-access-removals",
  { minutes: 5 },
  internal.github.internalMutation.recoverInstallationAccessRemovals,
  {},
);

crons.interval(
  "recover-installation-webhook-attestations",
  { minutes: 5 },
  internal.github.internalMutation
    .recoverInstallationWebhookAccessStateAttestations,
  {},
);

// The person who installed the app on an organization can leave it later.
crons.daily(
  "check-installation-owner-access",
  { hourUTC: 4, minuteUTC: 0 },
  internal.github.ownerAccess.checkDueInstallationOwners,
  {},
);

crons.interval(
  "recover-repository-access-reconciliations",
  { minutes: 5 },
  internal.github.internalMutation.recoverRepositoryAccessReconciliations,
  {},
);

// Disconnect cleanup continues itself through scheduled mutations; this scan
// only restarts a chain that stopped.
crons.interval(
  "recover-stalled-disconnect-cleanups",
  { minutes: 15 },
  internal.repositories.mutation.recoverStalledDisconnectCleanups,
  {},
);

crons.interval(
  "recover-tree-snapshot-cleanup",
  { minutes: 15 },
  internal.repoIndexing.internalAction.recoverTreeSnapshotCleanup,
  {},
);

crons.interval(
  "cleanup-chat-usage-reservations",
  { hours: 1 },
  internal._ai.chatBilling.cleanupChatReservations,
  {},
);

crons.interval(
  "recover-staged-chat-usage",
  { minutes: 5 },
  internal._ai.chatBilling.recoverStagedChatOutcomes,
  {},
);

crons.interval(
  "recover-checkpointed-chat-actions",
  { minutes: 5 },
  internal._ai.chatBilling.recoverCheckpointedChatActions,
  {},
);

crons.interval(
  "recover-pending-chat-generations",
  { minutes: 5 },
  internal._ai.chatBilling.recoverPendingChatGenerations,
  {},
);

crons.interval(
  "recover-auto-approved-executions",
  { minutes: 5 },
  internal.ticketActions.internalMutation.recoverAutoApprovedExecutions,
  {},
);

crons.interval(
  "recover-claimed-github-executions",
  { minutes: 5 },
  internal.ticketActions.internalMutation.recoverClaimedExecutions,
  {},
);

crons.interval(
  "recover-initial-ticket-processing",
  { minutes: 5 },
  internal.tickets.internalMutation.recoverInitialTicketProcessing,
  {},
);

crons.interval(
  "recover-ticket-state-attestations",
  { minutes: 5 },
  internal.tickets.internalMutation.recoverTicketStateAttestations,
  {},
);

crons.interval(
  "recover-subscription-invoice-inbox",
  { minutes: 5 },
  internal.subscriptions.internalMutation.recoverSubscriptionInvoiceInbox,
  {},
);

crons.daily(
  "delete-expired-payment-logs",
  { hourUTC: 3, minuteUTC: 20 },
  internal.paymentLogs.privacy.deleteExpiredPaymentLogs,
  {},
);

// Name payment reviews an admin still has to requeue or resolve.
crons.daily(
  "report-open-payment-reviews",
  { hourUTC: 3, minuteUTC: 30 },
  internal.paymentLogs.internalMutation.reportOpenSettlementReviews,
  {},
);

crons.daily(
  "trim-review-traces",
  { hourUTC: 3, minuteUTC: 40 },
  internal.pullRequests.internalMutation.trimReviewTraces,
  {},
);

crons.daily(
  "delete-expired-history",
  { hourUTC: 3, minuteUTC: 50 },
  internal.tickets.retention.deleteExpiredHistory,
  {},
);

// Push webhooks update immediately; daily synchronization also catches missed events.
crons.daily(
  "daily-repository-sync",
  { hourUTC: 19, minuteUTC: 0 },
  internal.repoIndexing.internalAction.dailySyncAllRepositories,
  {},
);

// Report AI attempts whose outcome is unknown so an admin reconciles them.
crons.interval(
  "report-unresolved-chat-usage",
  { hours: 6 },
  internal._ai.chatBilling.reportUnresolvedChatUsage,
  {},
);

crons.daily(
  "cleanup-github-trigger-records",
  { hourUTC: 4, minuteUTC: 0 },
  internal.githubTriggers.internalMutation.cleanupExpired,
  {},
);

export default crons;
