import { action } from "../_generated/server";
import { getAuthUserId } from "../_utils/auth";
import { api, internal } from "../_generated/api";

/** Create the caller's profile, or refresh it from their last GitHub sign-in. */
export const ensureProfile = action({
  args: {},
  handler: async (ctx): Promise<void> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return;
    }

    const currentUser = await ctx.runQuery(api.users.query.getCurrentUser);

    if (!currentUser) {
      return;
    }

    // Extract GitHub username from user data
    const githubUsername =
      (currentUser as { githubUsername?: string }).githubUsername ||
      currentUser.name;

    if (!githubUsername) {
      console.warn("Cannot create profile: GitHub username not available");
      return;
    }

    await ctx.runMutation(internal.users.mutation.createOrUpdateProfile, {
      githubUsername,
      displayName: currentUser.name,
      avatarUrl: currentUser.image,
    });
  },
});
