import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { currentEncryptionKeyId } from "./crypto";
import { readExpectedEncryptionKeyId } from "./encryptionState";

const PROVIDER_NAMES = { anthropic: "Anthropic", openai: "OpenAI" } as const;
const FALLBACK_NOTICES = {
  invalid: (name: string) => ({
    title: `${name} API key rejected`,
    message: `${name} rejected your saved API key, so Gitdog paused work that uses it. Replace or remove it in your profile.`,
  }),
  out_of_credit: (name: string) => ({
    title: `${name} API key out of credit`,
    message: `Your ${name} API key is out of credit, so Gitdog paused work that uses it. Add credit or replace the key in your profile.`,
  }),
  unreadable: (name: string) => ({
    title: `${name} API key needs to be entered again`,
    message: `Gitdog can no longer read your saved ${name} API key. Enter it again in your profile.`,
  }),
};

async function notifyProviderKeyFailure(
  ctx: MutationCtx,
  userId: Id<"users">,
  provider: "anthropic" | "openai",
  reason: "invalid" | "out_of_credit" | "unreadable",
) {
  await ctx.db.insert("notifications", {
    userId,
    type: "provider_key_failed",
    providerKey: { provider, reason },
    // English fallback; the app translates from providerKey.
    ...FALLBACK_NOTICES[reason](PROVIDER_NAMES[provider]),
    isRead: false,
    createdAt: Date.now(),
  });
}

export const PROVIDER_KEY_VALIDATION_WINDOW_MS = 10 * 60 * 1_000;
export const PROVIDER_KEY_VALIDATION_LIMIT = 5;

const providerValidator = v.union(v.literal("anthropic"), v.literal("openai"));

// Each validation sends the submitted key to a provider from Gitdog's
// servers, so the limit is per user across providers and saved keys.
export const noteValidationAttempt = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, args): Promise<{ allowed: boolean }> => {
    const now = Date.now();
    const windowStart = now - PROVIDER_KEY_VALIDATION_WINDOW_MS;
    const expired = await ctx.db
      .query("providerKeyValidationAttempts")
      .withIndex("by_user_and_attempted_at", (q) =>
        q.eq("userId", args.userId).lt("attemptedAt", windowStart),
      )
      .take(20);
    for (const attempt of expired) await ctx.db.delete(attempt._id);
    const recent = await ctx.db
      .query("providerKeyValidationAttempts")
      .withIndex("by_user_and_attempted_at", (q) =>
        q.eq("userId", args.userId).gte("attemptedAt", windowStart),
      )
      .take(PROVIDER_KEY_VALIDATION_LIMIT);
    if (recent.length >= PROVIDER_KEY_VALIDATION_LIMIT)
      return { allowed: false };
    await ctx.db.insert("providerKeyValidationAttempts", {
      userId: args.userId,
      attemptedAt: now,
    });
    return { allowed: true };
  },
});

export const upsert = internalMutation({
  args: {
    userId: v.id("users"),
    provider: providerValidator,
    ciphertext: v.string(),
    iv: v.string(),
    encryptionKeyId: v.string(),
    last4: v.string(),
    // The model the new key was checked against; unset means the default.
    modelId: v.optional(v.string()),
    effort: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .unique();
    const fields = {
      ciphertext: args.ciphertext,
      iv: args.iv,
      encryptionKeyId: args.encryptionKeyId,
      last4: args.last4,
      modelId: args.modelId,
      effort: args.effort,
      status: "active" as const,
      lastValidatedAt: now,
      lastError: undefined,
      unreadableAt: undefined,
      updatedAt: now,
    };
    // Keys must all use the deployment's expected encryption key; the first
    // record is seeded from existing keys, not from the key being saved.
    const expected = await readExpectedEncryptionKeyId(ctx);
    if (expected !== null && expected !== args.encryptionKeyId)
      throw new Error("Provider key encryption key does not match saved keys");
    if (!(await ctx.db.query("providerKeyEncryptionState").first()))
      await ctx.db.insert("providerKeyEncryptionState", {
        expectedKeyId: args.encryptionKeyId,
        createdAt: now,
      });
    if (existing) await ctx.db.patch(existing._id, fields);
    else
      await ctx.db.insert("providerApiKeys", {
        userId: args.userId,
        provider: args.provider,
        ...fields,
        createdAt: now,
      });
  },
});

export const recordKeyFailure = internalMutation({
  args: {
    userId: v.id("users"),
    provider: providerValidator,
    code: v.union(
      v.literal("invalid"),
      v.literal("out_of_credit"),
      v.literal("rate_limited"),
      v.literal("provider_error"),
    ),
    httpStatus: v.optional(v.number()),
    // The saved key that failed; a report about a key since replaced is
    // ignored.
    keyIv: v.string(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .unique();
    if (!row || row.iv !== args.keyIv) return;
    // The out-of-credit wait counts from lastError, so an unrelated failure
    // must not restart it.
    if (
      row.status === "out_of_credit" &&
      (args.code === "rate_limited" || args.code === "provider_error")
    )
      return;
    const now = Date.now();
    const nextStatus =
      args.code === "invalid" || args.code === "out_of_credit"
        ? args.code
        : row.status;
    // Notify once per transition, not once per failed request.
    if (
      nextStatus !== row.status &&
      (nextStatus === "invalid" || nextStatus === "out_of_credit")
    )
      await notifyProviderKeyFailure(
        ctx,
        args.userId,
        args.provider,
        nextStatus,
      );
    await ctx.db.patch(row._id, {
      status: nextStatus,
      lastError: { code: args.code, httpStatus: args.httpStatus, at: now },
      updatedAt: now,
    });
  },
});

export const markValidated = internalMutation({
  args: {
    userId: v.id("users"),
    provider: providerValidator,
    // The saved key that was checked; a check of a key since replaced is
    // ignored.
    keyIv: v.string(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .unique();
    if (!row || row.iv !== args.keyIv) return;
    const now = Date.now();
    await ctx.db.patch(row._id, {
      status: "active",
      lastError: undefined,
      unreadableAt: undefined,
      lastValidatedAt: now,
      updatedAt: now,
    });
  },
});

/** Tell the owner once that a saved key can no longer be decrypted. */
export const noteUnreadableKey = internalMutation({
  args: {
    userId: v.id("users"),
    provider: providerValidator,
    // The saved key that failed; a report about a key since replaced is
    // ignored.
    keyIv: v.string(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .unique();
    if (!row || row.unreadableAt !== undefined || row.iv !== args.keyIv) return;
    await notifyProviderKeyFailure(
      ctx,
      args.userId,
      args.provider,
      "unreadable",
    );
    await ctx.db.patch(row._id, { unreadableAt: Date.now() });
  },
});

/** A request on the key just worked: clear a stale failure, once. */
export const markKeyWorking = internalMutation({
  args: {
    userId: v.id("users"),
    provider: providerValidator,
    // The saved key the request used (its iv changes on every save) and
    // when the request started, so a late success cannot hide a newer
    // failure or a replaced key.
    keyIv: v.string(),
    requestStartedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .unique();
    if (
      !row ||
      (row.status === "active" &&
        row.lastError === undefined &&
        row.unreadableAt === undefined)
    )
      return;
    if (row.status === "invalid") return;
    if (row.iv !== args.keyIv) return;
    if (
      (row.lastError?.at ?? 0) >= args.requestStartedAt ||
      (row.unreadableAt ?? 0) >= args.requestStartedAt
    )
      return;
    const now = Date.now();
    await ctx.db.patch(row._id, {
      status: "active",
      lastError: undefined,
      unreadableAt: undefined,
      lastValidatedAt: now,
      updatedAt: now,
    });
  },
});

/**
 * Operator-only rotation: make `keyId` (from the new BYOK_ENCRYPTION_KEY)
 * the expected encryption key. Keys saved under the old key become
 * unreadable, their ciphertext is erased, and their owners must enter them
 * again.
 */
export const setExpectedEncryptionKeyId = internalMutation({
  args: { keyId: v.string() },
  handler: async (ctx, args) => {
    if (!/^[a-f0-9]{16}$/.test(args.keyId))
      throw new Error("Expected a 16-character encryption key id");
    const current = await ctx.db.query("providerKeyEncryptionState").first();
    if (current) await ctx.db.patch(current._id, { expectedKeyId: args.keyId });
    else
      await ctx.db.insert("providerKeyEncryptionState", {
        expectedKeyId: args.keyId,
        createdAt: Date.now(),
      });
    // Erasing cannot be undone, so a mistyped id never starts it: the id
    // must be that of the key this deployment is configured with.
    const erasingOtherKeys = (await currentEncryptionKeyId()) === args.keyId;
    if (erasingOtherKeys)
      await ctx.scheduler.runAfter(
        0,
        internal.providerApiKeys.internalMutation.eraseKeysSavedUnderOtherKeys,
        { keyId: args.keyId, cursor: null },
      );
    return { expectedKeyId: args.keyId, erasingOtherKeys };
  },
});

const ROTATION_ERASE_PAGE_SIZE = 100;

/**
 * Continue one page of erasing the key material saved under any server key
 * other than `keyId`, so a leaked old key decrypts nothing. The rows stay:
 * they read as unreadable and their owners are asked to enter the keys again.
 */
export const eraseKeysSavedUnderOtherKeys = internalMutation({
  args: { keyId: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const state = await ctx.db.query("providerKeyEncryptionState").first();
    // A later rotation, or a changed server key, replaces this run.
    if (
      state?.expectedKeyId !== args.keyId ||
      (await currentEncryptionKeyId()) !== args.keyId
    )
      return { erased: 0, complete: true, stale: true };
    const page = await ctx.db
      .query("providerApiKeys")
      .paginate({ numItems: ROTATION_ERASE_PAGE_SIZE, cursor: args.cursor });
    const outdated = page.page.filter(
      (row) =>
        row.encryptionKeyId !== args.keyId &&
        (row.ciphertext !== "" || row.iv !== ""),
    );
    for (const row of outdated)
      await ctx.db.patch(row._id, { ciphertext: "", iv: "" });
    if (!page.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.providerApiKeys.internalMutation.eraseKeysSavedUnderOtherKeys,
        { keyId: args.keyId, cursor: page.continueCursor },
      );
    return { erased: outdated.length, complete: page.isDone, stale: false };
  },
});

/** Records the owner's model choice on the key that was checked for it. */
export const setModel = internalMutation({
  args: {
    userId: v.id("users"),
    provider: providerValidator,
    keyIv: v.string(),
    // Unset to follow the default.
    modelId: v.optional(v.string()),
    effort: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .unique();
    // A key replaced meanwhile was not checked for this model.
    if (!row || row.iv !== args.keyIv)
      throw new Error("The API key changed; choose the model again.");
    await ctx.db.patch(row._id, {
      modelId: args.modelId,
      effort: args.effort,
      updatedAt: Date.now(),
    });
  },
});
