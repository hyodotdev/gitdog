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
  readFirstInstallationRepository,
  readGitHubLogin,
  readRepositoryWriteAccess,
  type RepositoryWriteAccess,
} from "./helpers";
import { getExactGitHubInstallation } from "./installationAccess";
import {
  beginInstallationAccessRemovalTransaction,
  startRepositoryAccessReconciliationTransaction,
} from "./internalMutation";

// An organization installation is bound to the account that installed it, and
// that person can later lose access to a repository, or leave the
// organization, while the installation stays. These checks ask GitHub whether
// the owner can still write to each connected repository. Once GitHub says no
// twice they pause that repository, and the whole installation when the owner
// can write to none of them.

// Just under the daily cron's period, so every run re-checks every
// installation the run before it checked.
export const OWNER_ACCESS_CHECK_INTERVAL_MS = 23 * 60 * 60 * 1_000;
// A first "no" is confirmed by a second check this much later.
export const OWNER_ACCESS_CONFIRMATION_DELAY_MS = 60 * 60 * 1_000;
export const OWNER_ACCESS_CHECK_BATCH_SIZE = 20;
// Connected repositories asked about per installation and step.
export const OWNER_ACCESS_REPOSITORY_PAGE_SIZE = 5;

const writeAccess = v.union(
  v.literal("granted"),
  v.literal("denied"),
  v.literal("missing"),
  v.literal("unknown"),
);

/** Where the check of one installation is, carried from page to page. */
const ownerAccessCheck = v.object({
  installationId: v.number(),
  ownerGithubAccountId: v.string(),
  // _creationTime of the last repository read; null after the last page.
  nextCursor: v.union(v.number(), v.null()),
  // The best answer so far; "missing" until GitHub answered for a repository.
  access: writeAccess,
  needsConfirmation: v.boolean(),
});
const ownerAccessTarget = ownerAccessCheck.extend({
  repositories: v.array(
    v.object({ repositoryId: v.id("repositories"), githubRepo: v.string() }),
  ),
});
const ownerAccessResult = ownerAccessCheck.extend({
  repositories: v.array(
    v.object({
      repositoryId: v.id("repositories"),
      githubRepo: v.string(),
      access: writeAccess,
    }),
  ),
});

type OwnerAccessTarget = Infer<typeof ownerAccessTarget>;
type OwnerAccessResult = Infer<typeof ownerAccessResult>;

/** One writable repository settles the question; no answer keeps it open. */
function getBestAccess(answers: RepositoryWriteAccess[]) {
  const order = ["granted", "unknown", "denied"] as const;
  return order.find((access) => answers.includes(access)) ?? "missing";
}

/** Schedule the next page of repositories for each installation. */
async function scheduleOwnerAccessChecks(
  ctx: MutationCtx,
  checks: Array<{
    installation: Doc<"githubInstallations">;
    previous?: OwnerAccessResult;
  }>,
): Promise<void> {
  const targets = await Promise.all(
    checks.map(async ({ installation, previous }) => {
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
        access: previous?.access ?? ("missing" as const),
        needsConfirmation: previous?.needsConfirmation ?? false,
        repositories: repositories
          .filter(
            (repository) =>
              repository.userId === installation.userId &&
              // One that left the installation has no answer to give.
              (repository.githubAccessRevokedAt === undefined ||
                repository.ownerAccessRevokedAt !== undefined ||
                installation.ownerAccessRevokedAt !== undefined),
          )
          .map(({ _id, githubRepo }) => ({ repositoryId: _id, githubRepo })),
      };
    }),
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
 * Check one installation now: GitHub reported a change for this account, or a
 * first "no" is due for its confirmation.
 */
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
    await scheduleOwnerAccessChecks(ctx, [{ installation }]);
    return true;
  },
});

/** Ask GitHub about one page of repositories. Any failure is "unknown". */
async function askOwnerAccess(
  { repositories, ...check }: OwnerAccessTarget,
  appId: string,
  privateKey: string,
): Promise<OwnerAccessResult> {
  let answers: RepositoryWriteAccess[] = [];
  let access: RepositoryWriteAccess;
  try {
    const token = await getInstallationToken(
      check.installationId,
      appId,
      privateKey,
    );
    const login = await readGitHubLogin(token, check.ownerGithubAccountId);
    answers = await readRepositoryWriteAccess(
      token,
      login,
      repositories.map((repository) => repository.githubRepo),
    );
    access = getBestAccess([check.access, ...answers]);
    if (access === "missing" && check.nextCursor === null) {
      // Nothing is connected, or it all left the installation: any repository
      // the installation still reaches answers the question.
      const githubRepo = await readFirstInstallationRepository(token);
      if (githubRepo !== null) {
        [access] = await readRepositoryWriteAccess(token, login, [githubRepo]);
      }
    }
  } catch {
    access = getBestAccess([check.access, "unknown"]);
  }
  return {
    ...check,
    access,
    repositories: repositories.map((repository, index) => ({
      ...repository,
      access: answers[index] ?? "unknown",
    })),
  };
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

/**
 * Apply GitHub's answer to one repository. "first_denial" needs a confirming
 * check; "restorable" was paused by this check and may come back.
 */
async function recordRepositoryOwnerAccess(
  ctx: MutationCtx,
  repository: Doc<"repositories">,
  access: RepositoryWriteAccess,
  now: number,
): Promise<"first_denial" | "restorable" | null> {
  const { ownerAccessDeniedAt, ownerAccessRevokedAt } = repository;
  if (access === "granted") {
    if (ownerAccessDeniedAt !== undefined) {
      await ctx.db.patch(repository._id, {
        ownerAccessDeniedAt: undefined,
        ownerAccessRevokedAt: undefined,
      });
    }
    return ownerAccessRevokedAt === undefined ? null : "restorable";
  }
  if (access !== "denied" || ownerAccessRevokedAt !== undefined) {
    return null;
  }

  // One no is enough to keep a repository paused that already is.
  const isPaused = repository.githubAccessRevokedAt !== undefined;
  if (!isPaused && ownerAccessDeniedAt === undefined) {
    await ctx.db.patch(repository._id, { ownerAccessDeniedAt: now });
    return "first_denial";
  }
  if (
    isPaused ||
    now - (ownerAccessDeniedAt ?? now) >= OWNER_ACCESS_CONFIRMATION_DELAY_MS
  ) {
    await pauseRepositoryForAccessRemoval(ctx, repository);
    await ctx.db.patch(repository._id, {
      ownerAccessDeniedAt: ownerAccessDeniedAt ?? now,
      ownerAccessRevokedAt: now,
    });
  }
  return null;
}

/**
 * Apply the answer for a whole installation after its last page. Returns
 * whether a first "no" needs a confirming check.
 */
async function settleInstallationOwnerAccess(
  ctx: MutationCtx,
  installation: Doc<"githubInstallations">,
  access: RepositoryWriteAccess,
  now: number,
): Promise<boolean> {
  switch (access) {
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
      return false;
    case "denied":
      if (installation.ownerAccessRevokedAt !== undefined) {
        await ctx.db.patch(installation._id, { ownerAccessCheckedAt: now });
      } else if (installation.ownerAccessDeniedAt === undefined) {
        await ctx.db.patch(installation._id, {
          ownerAccessCheckedAt: now,
          ownerAccessDeniedAt: now,
        });
        return true;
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
      return false;
    case "missing":
    case "unknown":
      // No answer: the installation stays due for the next run.
      return false;
  }
}

export const recordInstallationOwnerAccess = internalMutation({
  args: { results: v.array(ownerAccessResult) },
  handler: async (ctx, args): Promise<void> => {
    const now = Date.now();
    const unfinished: Parameters<typeof scheduleOwnerAccessChecks>[1] = [];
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

      let { needsConfirmation } = result;
      let canRestore = false;
      for (const { repositoryId, githubRepo, access } of result.repositories) {
        const repository = await ctx.db.get(repositoryId);
        if (
          !repository ||
          repository.installationId !== installation.installationId ||
          repository.userId !== installation.userId ||
          repository.githubRepo !== githubRepo ||
          repository.disconnectCleanupPending === true
        ) {
          continue;
        }
        const outcome = await recordRepositoryOwnerAccess(
          ctx,
          repository,
          access,
          now,
        );
        needsConfirmation ||= outcome === "first_denial";
        canRestore ||= outcome === "restorable";
      }
      if (canRestore && installation.ownerAccessRevokedAt === undefined) {
        await startRepositoryAccessReconciliationTransaction(
          ctx,
          installation.installationId,
          installation.accessSuspendedAt ?? null,
        );
      }

      if (result.nextCursor !== null) {
        unfinished.push({
          installation,
          previous: { ...result, needsConfirmation },
        });
        continue;
      }
      const isFirstDenial = await settleInstallationOwnerAccess(
        ctx,
        installation,
        result.access,
        now,
      );
      if (needsConfirmation || isFirstDenial) {
        await ctx.scheduler.runAfter(
          OWNER_ACCESS_CONFIRMATION_DELAY_MS,
          internal.github.ownerAccess.checkInstallationOwner,
          {
            installationId: installation.installationId,
            githubAccountId: installation.ownerGithubAccountId,
          },
        );
      }
    }
    if (unfinished.length > 0) {
      await scheduleOwnerAccessChecks(ctx, unfinished);
    }
  },
});
