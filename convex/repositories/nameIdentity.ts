import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { getCanonicalGitHubRepositoryFullNameKey } from "../github/repositoryIdentity";

export const REPOSITORY_NAME_MATCH_LIMIT = 20;
export const REPOSITORY_NAME_QUARANTINE_OWNER = "__gitdog_quarantine__";

export function getRepositoryNameQuarantineFullName(
  repository: Doc<"repositories">,
): string {
  return `${REPOSITORY_NAME_QUARANTINE_OWNER}/${repository.githubRepositoryId}`;
}

/**
 * Pass the new name on to the repository's tickets, which are listed by it. A
 * quarantine placeholder is not passed on: the old name tells people more.
 */
export async function renameTicketsWithRepository(
  ctx: MutationCtx,
  repository: Doc<"repositories">,
  githubRepo: string,
): Promise<void> {
  if (repository.githubRepo === githubRepo) return;
  await ctx.scheduler.runAfter(
    0,
    internal.tickets.internalMutation.renameRepositoryTickets,
    { repositoryId: repository._id },
  );
}

/** Resolve exact GitHub full-name equality using its case-insensitive key. */
export async function readCanonicalRepositoryNameMatches(
  ctx: MutationCtx,
  args: {
    userId: Id<"users">;
    githubRepo: string;
  },
): Promise<{
  githubRepoKey: string;
  repositories: Array<Doc<"repositories">>;
}> {
  const githubRepoKey = getCanonicalGitHubRepositoryFullNameKey(
    args.githubRepo,
  );
  const keyedRepositories = await ctx.db
    .query("repositories")
    .withIndex("by_user_and_repo_key", (q) =>
      q.eq("userId", args.userId).eq("githubRepoKey", githubRepoKey),
    )
    .take(REPOSITORY_NAME_MATCH_LIMIT + 1);
  if (keyedRepositories.length > REPOSITORY_NAME_MATCH_LIMIT) {
    throw new Error("too many repository name conflicts");
  }

  return { githubRepoKey, repositories: keyedRepositories };
}
