import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
} from "../_generated/server";
import {
  getInstallationOwnerAccess,
  getInstallationToken,
  type InstallationOwnerAccess,
} from "./helpers";
import { getExactGitHubInstallation } from "./installationAccess";
import {
  beginInstallationAccessRemovalTransaction,
  startRepositoryAccessReconciliationTransaction,
} from "./internalMutation";

// An organization installation is bound to the account that installed it, and
// that person can later leave the organization while the installation stays.
// These checks ask GitHub whether the owner can still write to a repository
// and pause the installation, as a suspension does, once GitHub says no twice.

// Just under the daily cron's period, so every run re-checks every
// installation the run before it checked.
export const OWNER_ACCESS_CHECK_INTERVAL_MS = 23 * 60 * 60 * 1_000;
// A first "no" is confirmed by a second check this much later.
export const OWNER_ACCESS_CONFIRMATION_DELAY_MS = 60 * 60 * 1_000;
export const OWNER_ACCESS_CHECK_BATCH_SIZE = 20;
const CONNECTED_REPOSITORY_SCAN_LIMIT = 5;

const ownerAccessTarget = v.object({
  installationId: v.number(),
  ownerGithubAccountId: v.string(),
  // A connected repository to ask about; null lets the check pick any
  // repository of the installation.
  githubRepo: v.union(v.string(), v.null()),
});

async function scheduleOwnerAccessChecks(
  ctx: MutationCtx,
  installations: Array<Doc<"githubInstallations">>,
  delayMs: number,
): Promise<void> {
  const targets = await Promise.all(
    installations.map(async (installation) => {
      const repositories = (
        await ctx.db
          .query("repositories")
          .withIndex("by_installation", (q) =>
            q.eq("installationId", installation.installationId),
          )
          .take(CONNECTED_REPOSITORY_SCAN_LIMIT)
      ).filter((repository) => repository.userId === installation.userId);
      const repository =
        repositories.find(
          (candidate) => candidate.githubAccessRevokedAt === undefined,
        ) ?? repositories[0];
      return {
        installationId: installation.installationId,
        ownerGithubAccountId: installation.ownerGithubAccountId,
        githubRepo: repository?.githubRepo ?? null,
      };
    }),
  );
  await ctx.scheduler.runAfter(
    delayMs,
    internal.github.ownerAccess.verifyInstallationOwners,
    { targets },
  );
}

/**
 * Daily cron: check the organization installations whose owner was not
 * checked for a day, one bounded page at a time. An idle run is this one
 * indexed read.
 */
export const checkDueInstallationOwners = internalMutation({
  args: {
    dueBefore: v.optional(v.number()),
    cursor: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<void> => {
    const dueBefore =
      args.dueBefore ?? Date.now() - OWNER_ACCESS_CHECK_INTERVAL_MS;
    const page = await ctx.db
      .query("githubInstallations")
      .withIndex("by_target_type_and_owner_access_checked_at", (q) =>
        q
          .eq("targetType", "Organization")
          .lt("ownerAccessCheckedAt", dueBefore),
      )
      .paginate({
        numItems: OWNER_ACCESS_CHECK_BATCH_SIZE,
        cursor: args.cursor ?? null,
      });
    if (page.page.length > 0) {
      await scheduleOwnerAccessChecks(ctx, page.page, 0);
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.github.ownerAccess.checkDueInstallationOwners,
        { dueBefore, cursor: page.continueCursor },
      );
    }
  },
});

/** Check one installation now: GitHub reported a change for this account. */
export const checkInstallationOwner = internalMutation({
  args: {
    installationId: v.number(),
    githubAccountId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const installation = await getExactGitHubInstallation(
      ctx,
      args.installationId,
    );
    if (
      !installation ||
      installation.targetType !== "Organization" ||
      installation.ownerGithubAccountId !== args.githubAccountId
    ) {
      return false;
    }
    await scheduleOwnerAccessChecks(ctx, [installation], 0);
    return true;
  },
});

export const verifyInstallationOwners = internalAction({
  args: { targets: v.array(ownerAccessTarget) },
  handler: async (ctx, args): Promise<void> => {
    const appId = process.env.GITHUB_APP_ID;
    const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
    if (!appId || !privateKey) {
      return;
    }

    const results = await Promise.all(
      args.targets.map(async (target) => {
        let access: InstallationOwnerAccess = "unknown";
        try {
          const token = await getInstallationToken(
            target.installationId,
            appId,
            privateKey,
          );
          access = await getInstallationOwnerAccess(
            token,
            target.ownerGithubAccountId,
            target.githubRepo,
          );
        } catch {
          // Without a token GitHub has not answered.
        }
        return {
          installationId: target.installationId,
          ownerGithubAccountId: target.ownerGithubAccountId,
          access,
        };
      }),
    );
    await ctx.runMutation(
      internal.github.ownerAccess.recordInstallationOwnerAccess,
      { results },
    );
  },
});

export const recordInstallationOwnerAccess = internalMutation({
  args: {
    results: v.array(
      v.object({
        installationId: v.number(),
        ownerGithubAccountId: v.string(),
        access: v.union(
          v.literal("granted"),
          v.literal("denied"),
          v.literal("unknown"),
        ),
      }),
    ),
  },
  handler: async (ctx, args): Promise<void> => {
    const now = Date.now();
    for (const result of args.results) {
      const installation = await getExactGitHubInstallation(
        ctx,
        result.installationId,
      );
      if (
        !installation ||
        installation.ownerGithubAccountId !== result.ownerGithubAccountId ||
        installation.repositoryAccessRemovalDeleteInstallation === true
      ) {
        continue;
      }

      switch (result.access) {
        case "granted":
          await ctx.db.patch(installation._id, {
            ownershipVerifiedAt: now,
            ownerAccessCheckedAt: now,
            ownerAccessDeniedAt: undefined,
            ownerAccessRevokedAt: undefined,
          });
          if (installation.ownerAccessRevokedAt !== undefined) {
            // Access returned: the reconciliation restores what was paused.
            await startRepositoryAccessReconciliationTransaction(
              ctx,
              installation.installationId,
              installation.accessSuspendedAt ?? null,
            );
          }
          break;
        case "denied":
          if (installation.ownerAccessRevokedAt !== undefined) {
            await ctx.db.patch(installation._id, { ownerAccessCheckedAt: now });
          } else if (installation.ownerAccessDeniedAt === undefined) {
            await ctx.db.patch(installation._id, {
              ownerAccessCheckedAt: now,
              ownerAccessDeniedAt: now,
            });
            await scheduleOwnerAccessChecks(
              ctx,
              [installation],
              OWNER_ACCESS_CONFIRMATION_DELAY_MS,
            );
          } else if (
            now - installation.ownerAccessDeniedAt >=
            OWNER_ACCESS_CONFIRMATION_DELAY_MS
          ) {
            await ctx.db.patch(installation._id, {
              ownerAccessCheckedAt: now,
              ownerAccessRevokedAt: now,
            });
            await beginInstallationAccessRemovalTransaction(
              ctx,
              installation.installationId,
              false,
            );
          }
          break;
        case "unknown":
          // No answer: the installation stays due for the next run.
          break;
      }
    }
  },
});
