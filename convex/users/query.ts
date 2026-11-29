import { query } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { getAuthUserId } from "../_utils/auth";
import { v } from "convex/values";
import {
  hasCurrentLegalAttestation,
  requiresCurrentLegalAttestation,
} from "./legal";

// What a signed-in user may read of their own profile. lastLoginAt is never
// written, so it is not returned either.
function toOwnProfile(profile: Doc<"userProfiles">) {
  const {
    isAdmin,
    minimumAgeAttestedAt,
    professionalUseAttestedAt,
    termsAcceptedVersion,
    privacyPolicyAcceptedVersion,
    lastLoginAt,
    ...safeProfile
  } = profile;
  void isAdmin;
  void minimumAgeAttestedAt;
  void professionalUseAttestedAt;
  void termsAcceptedVersion;
  void privacyPolicyAcceptedVersion;
  void lastLoginAt;
  return safeProfile;
}

export const getCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return null;
    }

    const user = await ctx.db.get(userId);
    if (!user) {
      return null;
    }

    const profile = await ctx.db
      .query("userProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    if (profile) {
      const hasCurrentAttestation = hasCurrentLegalAttestation(profile);
      return {
        ...user,
        profile: toOwnProfile(profile),
        hasCurrentLegalAttestation: hasCurrentAttestation,
        requiresCurrentLegalAttestation:
          requiresCurrentLegalAttestation(profile),
      };
    }

    return {
      ...user,
      profile,
      hasCurrentLegalAttestation: false,
      requiresCurrentLegalAttestation: requiresCurrentLegalAttestation(profile),
    };
  },
});

/**
 * The caller's own profile. Other users' profiles are not readable: no screen
 * needs them, and team screens get member names from their own queries.
 */
export const getProfile = query({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    if ((await getAuthUserId(ctx)) !== userId) {
      return null;
    }
    const profile = await ctx.db
      .query("userProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    return profile ? toOwnProfile(profile) : null;
  },
});
