import { v } from "convex/values";
import { readUserIdByGitHubAccountId } from "../users/githubAccount";
import { internalMutation } from "../_generated/server";
import { checkProSubscription } from "../_utils/accessControl";
import {
  getExactGitHubInstallation,
  isGitHubInstallationReady,
} from "../github/installationAccess";
import {
  INVITATION_TTL_MS,
  isInvitationExpired,
  isInvitationRepositoryAvailable,
} from "./availability";
import { userError } from "../_utils/userError";

const GITHUB_LOGIN_MAX_LENGTH = 39;
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** Atomically re-attest access and bind the invitation to an OAuth account ID. */
export const create = internalMutation({
  args: {
    inviterUserId: v.id("users"),
    repositoryId: v.id("repositories"),
    expectedInstallationId: v.number(),
    githubAccountId: v.number(),
    canonicalGithubLogin: v.string(),
    role: v.literal("viewer"),
  },
  handler: async (ctx, args) => {
    if (
      !Number.isSafeInteger(args.githubAccountId) ||
      args.githubAccountId <= 0 ||
      args.canonicalGithubLogin.length === 0 ||
      args.canonicalGithubLogin.length > GITHUB_LOGIN_MAX_LENGTH ||
      args.canonicalGithubLogin !== args.canonicalGithubLogin.trim() ||
      !GITHUB_LOGIN_PATTERN.test(args.canonicalGithubLogin)
    ) {
      throw new Error("Invalid verified GitHub account");
    }
    if (!(await checkProSubscription(ctx, args.inviterUserId))) {
      userError("PRO_REQUIRED", "Pro subscription required to invite members");
    }

    const repository = await ctx.db.get(args.repositoryId);
    if (!repository || repository.userId !== args.inviterUserId) {
      userError("FORBIDDEN", "Only repository owner can invite members");
    }
    if (
      !isInvitationRepositoryAvailable(repository) ||
      repository.installationId !== args.expectedInstallationId
    ) {
      userError("REPOSITORY_UNAVAILABLE", "Repository is no longer available");
    }

    const installation = await getExactGitHubInstallation(
      ctx,
      args.expectedInstallationId,
    );
    if (
      !isGitHubInstallationReady(installation) ||
      installation.installationId !== repository.installationId ||
      installation.userId !== args.inviterUserId ||
      installation.installationId !== args.expectedInstallationId
    ) {
      userError(
        "INSTALLATION_NOT_READY",
        "GitHub App installation is not ready",
      );
    }

    const inviteeUserId = await readUserIdByGitHubAccountId(
      ctx,
      args.githubAccountId.toString(),
    );
    if (!inviteeUserId) {
      userError(
        "USER_NOT_FOUND",
        "User not found. They must have a Gitdog account.",
      );
    }

    if (inviteeUserId === repository.userId) {
      userError(
        "ALREADY_MEMBER",
        "User is already a member of this repository",
      );
    }
    const existingMember = await ctx.db
      .query("repositoryMembers")
      .withIndex("by_repository_and_user", (q) =>
        q.eq("repositoryId", args.repositoryId).eq("userId", inviteeUserId),
      )
      .first();
    if (existingMember) {
      userError(
        "ALREADY_MEMBER",
        "User is already a member of this repository",
      );
    }

    const pendingInvitation = await ctx.db
      .query("invitations")
      .withIndex("by_repository_and_invitee_user_and_status", (q) =>
        q
          .eq("repositoryId", args.repositoryId)
          .eq("inviteeUserId", inviteeUserId)
          .eq("status", "pending"),
      )
      .first();
    if (pendingInvitation) {
      if (!isInvitationExpired(pendingInvitation, Date.now())) {
        userError(
          "INVITATION_ALREADY_PENDING",
          "An invitation is already pending for this user",
        );
      }
      // An expired invitation can no longer be accepted; close it so the
      // new one is the only pending row.
      await ctx.db.patch(pendingInvitation._id, {
        status: "cancelled",
        respondedAt: Date.now(),
      });
    }

    const inviter = await ctx.db.get(args.inviterUserId);
    const inviterUsername =
      typeof inviter?.name === "string" && inviter.name.trim().length > 0
        ? inviter.name.trim()
        : "Gitdog user";
    const now = Date.now();
    const invitationId = await ctx.db.insert("invitations", {
      repositoryId: args.repositoryId,
      invitedByUserId: args.inviterUserId,
      invitedByUsername: inviterUsername,
      inviteeGithubUsername: args.canonicalGithubLogin,
      inviteeUserId,
      role: args.role,
      status: "pending",
      createdAt: now,
      expiresAt: now + INVITATION_TTL_MS,
    });
    await ctx.db.insert("notifications", {
      userId: inviteeUserId,
      type: "invitation_received",
      invitationId,
      repositoryId: args.repositoryId,
      title: "New invitation",
      message: `${inviterUsername} invited you to ${repository.githubRepo}`,
      isRead: false,
      createdAt: now,
    });

    return invitationId;
  },
});
