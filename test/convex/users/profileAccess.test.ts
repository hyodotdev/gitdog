import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/users/query.ts": () => import("../../../convex/users/query"),
  "../../../convex/users/action.ts": () =>
    import("../../../convex/users/action"),
  "../../../convex/users/mutation.ts": () =>
    import("../../../convex/users/mutation"),
};

describe("users.query.getProfile", () => {
  it("returns only the caller's own profile, without private fields", async () => {
    const t = convexTest(schema, modules);
    const { me, other } = await t.run(async (ctx) => {
      const now = Date.now();
      const me = await ctx.db.insert("users", {});
      const other = await ctx.db.insert("users", {});
      for (const [userId, githubUsername] of [
        [me, "me"],
        [other, "other"],
      ] as const)
        await ctx.db.insert("userProfiles", {
          userId,
          githubUsername,
          locale: "ko",
          theme: "dark",
          isAdmin: true,
          lastLoginAt: now,
          termsAcceptedVersion: "1",
          createdAt: now,
          updatedAt: now,
        });
      return { me, other };
    });

    await expect(
      t.query(api.users.query.getProfile, { userId: me }),
    ).resolves.toBeNull();

    const signedIn = await asUser(t, me);
    await expect(
      signedIn.query(api.users.query.getProfile, { userId: other }),
    ).resolves.toBeNull();

    const own = await signedIn.query(api.users.query.getProfile, {
      userId: me,
    });
    expect(own).toMatchObject({ githubUsername: "me", locale: "ko" });
    for (const field of ["isAdmin", "lastLoginAt", "termsAcceptedVersion"])
      expect(own).not.toHaveProperty(field);

    const current = await signedIn.query(api.users.query.getCurrentUser, {});
    expect(current?.profile).not.toHaveProperty("lastLoginAt");
  });
});

describe("users.action.ensureProfile", () => {
  it("refreshes an existing profile after a GitHub rename and keeps the rest", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", {
        name: "renamed",
        image: "https://avatars.example/renamed",
      });
      await ctx.db.insert("userProfiles", {
        userId,
        githubUsername: "old",
        displayName: "old",
        bio: "Kept",
        termsAcceptedVersion: "1",
        createdAt: 1,
        updatedAt: 1,
      });
      return userId;
    });

    await (await asUser(t, userId)).action(api.users.action.ensureProfile, {});

    const profiles = await t.run((ctx) =>
      ctx.db.query("userProfiles").collect(),
    );
    expect(profiles).toEqual([
      expect.objectContaining({
        githubUsername: "renamed",
        displayName: "renamed",
        avatarUrl: "https://avatars.example/renamed",
        bio: "Kept",
        termsAcceptedVersion: "1",
      }),
    ]);
  });
});
