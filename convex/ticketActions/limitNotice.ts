import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { addDiscussionComment, addIssueComment } from "../github/helpers";
import { resolveVerifiedRepositoryAccess } from "../github/repositoryIdentity";

// Public text in the voice of the pull request failure notices. The owner's
// usage and plan are not the public's business.
export const TOKEN_LIMIT_NOTICE =
  "Gitdog could not respond because the token limit of the account that connected this repository has been reached.";

/**
 * Tell an issue or discussion that Gitdog is out of tokens, at most once a
 * day per repository so a busy repository is not flooded.
 */
export async function postTokenLimitNotice(
  ctx: ActionCtx,
  ticket: Doc<"tickets">,
): Promise<void> {
  const repositoryId = ticket.repositoryId;
  if (!repositoryId) return;
  const claimed = await ctx.runMutation(
    internal.ticketActions.internalMutation.claimTokenLimitNotice,
    { repositoryId },
  );
  if (!claimed) return;
  try {
    const { owner, repo, token } = await resolveVerifiedRepositoryAccess(
      ctx,
      repositoryId,
    );
    const post =
      ticket.ticketType === "discussion"
        ? addDiscussionComment
        : addIssueComment;
    await post(owner, repo, ticket.githubNumber, TOKEN_LIMIT_NOTICE, token);
  } catch {
    console.error("[postTokenLimitNotice] Failed to post the notice");
  }
}
