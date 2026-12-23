import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
} from "../_generated/server";
import { pauseRepositoryForAccessRemoval } from "../repositories/accessLifecycle";
import {
  getInstallationToken,
  readGitHubLogin,
  readRepositoryWriteAccess,
} from "./helpers";
import {
  getExactGitHubInstallation,
  isGitHubInstallationReady,
} from "./installationAccess";
import { startRepositoryAccessReconciliationTransaction } from "./internalMutation";
import { readGitHubRepositoryFullName } from "./repositoryIdentity";

// An organization installation is bound to the account that installed it, and
// that person can later lose access to a repository, or leave the
// organization, while the installation stays. These checks ask GitHub whether
// the owner can still write to each connected repository. Two denials pause
// that repository; only a grant brings a paused one back. The installation
// itself is never paused here.

// Well under the daily cron's period, so a confirming check an hour after one
// run does not make the next run skip the installation.
export const OWNER_ACCESS_CHECK_INTERVAL_MS = 20 * 60 * 60 * 1_000;
// A first "no" is confirmed by a second check this much later.
export const OWNER_ACCESS_CONFIRMATION_DELAY_MS = 60 * 60 * 1_000;
// A check GitHub left partly unanswered is repeated after each of these waits,
// then by the next daily run.
const OWNER_ACCESS_RETRY_DELAYS_MS = [5, 30, 120].map(
  (minutes) => minutes * 60 * 1_000,
);
export const OWNER_ACCESS_CHECK_BATCH_SIZE = 20;
// Connected repositories asked about per installation and step.
export const OWNER_ACCESS_REPOSITORY_PAGE_SIZE = 5;

/** Where the check of one installation is, carried from page to page. */
const ownerAccessCheck = v.object({
  installationId: v.number(),
  ownerGithubAccountId: v.string(),
  // _creationTime of the last repository read; null after the last page.
  nextCursor: v.union(v.number(), v.null()),
  needsConfirmation: v.boolean(),
  // GitHub gave no answer for a page or a paused repository: ask again soon.
  hasUnanswered: v.boolean(),
  retryCount: v.number(),
});
const connectedRepository = v.object({
  repositoryId: v.id("repositories"),
  githubRepositoryId: v.number(),
  githubRepo: v.string(),
  // Otherwise another repository may have taken its name since.
  isNameCurrent: v.boolean(),
});
const ownerAccessTarget = ownerAccessCheck.extend({
  repositories: v.array(connectedRepository),
});
const ownerAccessResult = ownerAccessCheck.extend({
  // False when GitHub did not even name the owner.
  isAnswered: v.boolean(),
  repositories: v.array(
    connectedRepository.extend({
      access: v.union(
        v.literal("granted"),
        v.literal("denied"),
        v.literal("unknown"),
      ),
    }),
  ),
});

type OwnerAccessCheck = Infer<typeof ownerAccessCheck>;
type OwnerAccessTarget = Infer<typeof ownerAccessTarget>;
type OwnerAccessResult = Infer<typeof ownerAccessResult>;

/**
 * Whether the installation still reaches a repository. A paused one counts
 * only when the last reconciliation saw it, or it was paused here since.
 */
function isReachable(
  installation: Doc<"githubInstallations">,
  repository: Doc<"repositories">,
): boolean {
  return (
    repository.installationId === installation.installationId &&
    repository.userId === installation.userId &&
    repository.disconnectCleanupPending !== true &&
    (repository.githubAccessRevokedAt === undefined ||
      repository.githubAccessReconciliationEpoch ===
        installation.repositoryAccessReconciliationEpoch)
  );
}

/** Schedule the next page of repositories for each installation. */
async function scheduleOwnerAccessChecks(
  ctx: MutationCtx,
  checks: Array<{
    installation: Doc<"githubInstallations">;
    previous?: Partial<OwnerAccessCheck>;
  }>,
): Promise<void> {
  const targets = await Promise.all(
    checks.map(
      async ({ installation, previous }): Promise<OwnerAccessTarget> => {
        const page = await ctx.db
          .query("repositories")
          .withIndex("by_installation", (q) =>
            q
              .eq("installationId", installation.installationId)
              .gt("_creationTime", previous?.nextCursor ?? 0),
          )
          .take(OWNER_ACCESS_REPOSITORY_PAGE_SIZE + 1);
        const repositories = page.slice(0, OWNER_ACCESS_REPOSITORY_PAGE_SIZE);
        return {
          installationId: installation.installationId,
          ownerGithubAccountId: installation.ownerGithubAccountId,
          nextCursor:
            page.length > repositories.length
              ? repositories[repositories.length - 1]._creationTime
              : null,
          needsConfirmation: previous?.needsConfirmation ?? false,
          hasUnanswered: previous?.hasUnanswered ?? false,
          retryCount: previous?.retryCount ?? 0,
          repositories: repositories
            .filter((repository) => isReachable(installation, repository))
            .map((repository) => ({
              repositoryId: repository._id,
              githubRepositoryId: repository.githubRepositoryId,
              githubRepo: repository.githubRepo,
              // Webhooks update only active repositories. A denial may mean
              // that a rename was missed.
              isNameCurrent:
                repository.isActive === true &&
                repository.ownerAccessDeniedAt === undefined,
            })),
        };
      },
    ),
  );
  await ctx.scheduler.runAfter(
    0,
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
      await scheduleOwnerAccessChecks(
        ctx,
        page.page.map((installation) => ({ installation })),
      );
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

/**
 * Check one installation now: GitHub reported a change for this account, a
 * first "no" is due for its confirmation, a reconciliation left paused
 * repositories to this check, or GitHub did not answer the last one.
 */
export const checkInstallationOwner = internalMutation({
  args: {
    installationId: v.number(),
    githubAccountId: v.string(),
    retryCount: v.optional(v.number()),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const installation = await getExactGitHubInstallation(
      ctx,
      args.installationId,
    );
    if (
      !installation ||
      installation.targetType === "User" ||
      installation.ownerGithubAccountId !== args.githubAccountId
    ) {
      return false;
    }
    await scheduleOwnerAccessChecks(ctx, [
      { installation, previous: { retryCount: args.retryCount } },
    ]);
    return true;
  },
});

/** Ask GitHub about one page of repositories. */
async function askOwnerAccess(
  { repositories, ...check }: OwnerAccessTarget,
  appId: string,
  privateKey: string,
): Promise<OwnerAccessResult> {
  try {
    const token = await getInstallationToken(
      check.installationId,
      appId,
      privateKey,
    );
    const login = await readGitHubLogin(token, check.ownerGithubAccountId);
    return {
      ...check,
      isAnswered: true,
      repositories: await Promise.all(
        repositories.map(async (repository) => {
          try {
            const githubRepo = repository.isNameCurrent
              ? repository.githubRepo
              : await readGitHubRepositoryFullName(
                  token,
                  repository.githubRepositoryId,
                );
            const access = await readRepositoryWriteAccess(
              token,
              login,
              githubRepo,
            );
            return { ...repository, githubRepo, access };
          } catch {
            return { ...repository, access: "unknown" as const };
          }
        }),
      ),
    };
  } catch {
    return { ...check, isAnswered: false, repositories: [] };
  }
}

export const verifyInstallationOwners = internalAction({
  args: { targets: v.array(ownerAccessTarget) },
  handler: async (ctx, args): Promise<void> => {
    const appId = process.env.GITHUB_APP_ID;
    const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
    if (!appId || !privateKey) {
      return;
    }

    const results = await Promise.all(
      args.targets.map((target) => askOwnerAccess(target, appId, privateKey)),
    );
    await ctx.runMutation(
      internal.github.ownerAccess.recordInstallationOwnerAccess,
      { results },
    );
  },
});

/** Apply one answer; returns whether it is a first "no" to be confirmed. */
async function recordRepositoryOwnerAccess(
  ctx: MutationCtx,
  installation: Doc<"githubInstallations">,
  repository: Doc<"repositories">,
  { githubRepo, access }: OwnerAccessResult["repositories"][number],
): Promise<boolean> {
  if (repository.githubAccessRevokedAt !== undefined) {
    if (access === "granted") {
      await ctx.runMutation(
        internal.repositories.internalMutation
          .restoreRepositoryAfterAccessAdded,
        {
          installationId: installation.installationId,
          githubRepositoryId: repository.githubRepositoryId,
          githubRepo,
        },
      );
    }
    return false;
  }

  const { ownerAccessDeniedAt } = repository;
  switch (access) {
    case "granted":
      if (ownerAccessDeniedAt !== undefined) {
        await ctx.db.patch(repository._id, { ownerAccessDeniedAt: undefined });
      }
      return false;
    case "denied":
      if (ownerAccessDeniedAt === undefined) {
        await ctx.db.patch(repository._id, { ownerAccessDeniedAt: Date.now() });
        return true;
      }
      if (
        Date.now() - ownerAccessDeniedAt >=
        OWNER_ACCESS_CONFIRMATION_DELAY_MS
      ) {
        await pauseRepositoryForAccessRemoval(ctx, repository);
        await ctx.db.patch(repository._id, {
          githubAccessReconciliationEpoch:
            installation.repositoryAccessReconciliationEpoch,
        });
      }
      return false;
    case "unknown":
      return false;
  }
}

/** Note when a whole check ended, and schedule the checks it calls for. */
async function finishOwnerAccessCheck(
  ctx: MutationCtx,
  installation: Doc<"githubInstallations">,
  { needsConfirmation, hasUnanswered, retryCount }: OwnerAccessCheck,
): Promise<void> {
  await ctx.db.patch(installation._id, {
    // Without every answer it is due at the next daily run.
    ownerAccessCheckedAt: hasUnanswered ? undefined : Date.now(),
  });
  const scheduleCheck = async (delayMs: number, nextRetryCount: number) => {
    await ctx.scheduler.runAfter(
      delayMs,
      internal.github.ownerAccess.checkInstallationOwner,
      {
        installationId: installation.installationId,
        githubAccountId: installation.ownerGithubAccountId,
        retryCount: nextRetryCount,
      },
    );
  };
  if (hasUnanswered && retryCount < OWNER_ACCESS_RETRY_DELAYS_MS.length) {
    await scheduleCheck(
      OWNER_ACCESS_RETRY_DELAYS_MS[retryCount],
      retryCount + 1,
    );
  }
  if (needsConfirmation) {
    await scheduleCheck(
      OWNER_ACCESS_CONFIRMATION_DELAY_MS,
      // Retries already run beside it, so it starts none of its own.
      hasUnanswered ? OWNER_ACCESS_RETRY_DELAYS_MS.length : retryCount,
    );
  }
}

export const recordInstallationOwnerAccess = internalMutation({
  args: { results: v.array(ownerAccessResult) },
  handler: async (ctx, args): Promise<void> => {
    const unfinished: Parameters<typeof scheduleOwnerAccessChecks>[1] = [];
    for (const { isAnswered, repositories, ...check } of args.results) {
      const installation = await getExactGitHubInstallation(
        ctx,
        check.installationId,
      );
      if (installation?.ownerGithubAccountId !== check.ownerGithubAccountId) {
        continue;
      }
      const isHeldByFormerCheck =
        installation.ownerAccessRevokedAt !== undefined;
      if (isHeldByFormerCheck && isAnswered) {
        // Release what the former check paused as a whole. This check runs
        // again once the reconciliation ends, and restores what is writable.
        await startRepositoryAccessReconciliationTransaction(
          ctx,
          installation.installationId,
          installation.accessSuspendedAt ?? null,
        );
        continue;
      }
      if (!isHeldByFormerCheck && !isGitHubInstallationReady(installation)) {
        continue;
      }

      check.hasUnanswered ||= !isAnswered;
      for (const answer of repositories) {
        const repository = await ctx.db.get(answer.repositoryId);
        if (!repository || !isReachable(installation, repository)) {
          continue;
        }
        const isFirstDenial = await recordRepositoryOwnerAccess(
          ctx,
          installation,
          repository,
          answer,
        );
        check.needsConfirmation ||= isFirstDenial;
        check.hasUnanswered ||=
          answer.access === "unknown" &&
          repository.githubAccessRevokedAt !== undefined;
      }
      if (check.nextCursor !== null) {
        unfinished.push({ installation, previous: check });
        continue;
      }

      await finishOwnerAccessCheck(ctx, installation, check);
    }
    if (unfinished.length > 0) {
      await scheduleOwnerAccessChecks(ctx, unfinished);
    }
  },
});
