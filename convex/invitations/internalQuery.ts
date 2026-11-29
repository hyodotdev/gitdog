import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { checkProSubscription } from "../_utils/accessControl";
import {
  getExactGitHubInstallation,
  isGitHubInstallationReady,
} from "../github/installationAccess";
import { isInvitationRepositoryAvailable } from "./availability";
import { userError } from "../_utils/userError";

/** Authorize the external lookup without trusting any client installation ID. */
export const getCreationContext = internalQuery({
  args: {
    inviterUserId: v.id("users"),
    repositoryId: v.id("repositories"),
  },
  handler: async (ctx, args) => {
    if (!(await checkProSubscription(ctx, args.inviterUserId))) {
      userError("PRO_REQUIRED", "Pro subscription required to invite members");
    }

    const repository = await ctx.db.get(args.repositoryId);
    if (!repository || repository.userId !== args.inviterUserId) {
      userError("FORBIDDEN", "Only repository owner can invite members");
    }
    if (!isInvitationRepositoryAvailable(repository)) {
      userError("REPOSITORY_UNAVAILABLE", "Repository is no longer available");
    }

    const installation = await getExactGitHubInstallation(
      ctx,
      repository.installationId,
    );
    if (
      !isGitHubInstallationReady(installation) ||
      installation.userId !== args.inviterUserId ||
      installation.installationId !== repository.installationId
    ) {
      userError(
        "INSTALLATION_NOT_READY",
        "GitHub App installation is not ready",
      );
    }

    return { installationId: installation.installationId };
  },
});
