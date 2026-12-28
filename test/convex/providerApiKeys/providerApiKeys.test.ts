import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import {
  currentEncryptionKeyId,
  decryptProviderKey,
  encryptProviderKey,
} from "../../../convex/providerApiKeys/crypto";
import {
  isUsableProviderKey,
  OUT_OF_CREDIT_RETRY_MS,
} from "../../../convex/providerApiKeys/usability";
import {
  GENERATION_MODEL,
  USER_KEY_MODELS,
  userKeyModel,
} from "../../../convex/_ai/config";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/providerApiKeys/action.ts": () =>
    import("../../../convex/providerApiKeys/action"),
  "../../../convex/providerApiKeys/mutation.ts": () =>
    import("../../../convex/providerApiKeys/mutation"),
  "../../../convex/providerApiKeys/query.ts": () =>
    import("../../../convex/providerApiKeys/query"),
  "../../../convex/providerApiKeys/internalMutation.ts": () =>
    import("../../../convex/providerApiKeys/internalMutation"),
  "../../../convex/providerApiKeys/internalQuery.ts": () =>
    import("../../../convex/providerApiKeys/internalQuery"),
};

const TEST_ENCRYPTION_KEY = btoa("k".repeat(32));
const ANTHROPIC_KEY = `sk-ant-api03-${"a".repeat(40)}`;
const OPENAI_KEY = `sk-proj-${"b".repeat(40)}`;
const originalEncryptionKey = process.env.BYOK_ENCRYPTION_KEY;

beforeEach(() => {
  process.env.BYOK_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalEncryptionKey === undefined)
    delete process.env.BYOK_ENCRYPTION_KEY;
  else process.env.BYOK_ENCRYPTION_KEY = originalEncryptionKey;
});

async function signedIn(t: ReturnType<typeof convexTest>) {
  const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
  return {
    userId,
    as: await asUser(t, userId),
  };
}

async function currentIv(
  t: ReturnType<typeof convexTest>,
  userId: Id<"users">,
  provider: "anthropic" | "openai",
) {
  const row = await t.run(async (ctx) =>
    ctx.db
      .query("providerApiKeys")
      .withIndex("by_user_and_provider", (q) =>
        q.eq("userId", userId).eq("provider", provider),
      )
      .unique(),
  );
  return row!.iv;
}

describe("provider key encryption", () => {
  it("round-trips and binds the ciphertext to its user and provider", async () => {
    const encrypted = await encryptProviderKey(
      "user-a",
      "anthropic",
      ANTHROPIC_KEY,
    );
    expect(encrypted.ciphertext).not.toContain(ANTHROPIC_KEY);
    const row = {
      userId: "user-a" as Id<"users">,
      provider: "anthropic" as const,
      ...encrypted,
    };
    await expect(decryptProviderKey(row)).resolves.toBe(ANTHROPIC_KEY);
    await expect(
      decryptProviderKey({ ...row, userId: "user-b" as Id<"users"> }),
    ).rejects.toThrow("could not be decrypted");
    await expect(
      decryptProviderKey({ ...row, provider: "openai" }),
    ).rejects.toThrow("could not be decrypted");
  });

  it("refuses a rotated or missing encryption key", async () => {
    const encrypted = await encryptProviderKey("user-a", "openai", OPENAI_KEY);
    process.env.BYOK_ENCRYPTION_KEY = btoa("z".repeat(32));
    await expect(
      decryptProviderKey({
        userId: "user-a" as Id<"users">,
        provider: "openai",
        ...encrypted,
      }),
    ).rejects.toThrow("different key");
    process.env.BYOK_ENCRYPTION_KEY = btoa("short");
    await expect(
      encryptProviderKey("user-a", "openai", OPENAI_KEY),
    ).rejects.toThrow("not configured");
    delete process.env.BYOK_ENCRYPTION_KEY;
    await expect(
      encryptProviderKey("user-a", "openai", OPENAI_KEY),
    ).rejects.toThrow("not configured");
  });
});

describe("provider key management", () => {
  it("validates, encrypts and lists a key without exposing it", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));

    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "anthropic",
        apiKey: ` ${ANTHROPIC_KEY} `,
      }),
    ).resolves.toEqual({
      provider: "anthropic",
      last4: ANTHROPIC_KEY.slice(-4),
      status: "active",
      modelId: GENERATION_MODEL.modelId,
    });
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toContain("/v1/models/");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe(
      ANTHROPIC_KEY,
    );

    const rows = await t.run(async (ctx) =>
      ctx.db.query("providerApiKeys").collect(),
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(ANTHROPIC_KEY);
    await expect(decryptProviderKey(rows[0])).resolves.toBe(ANTHROPIC_KEY);

    const listed = await as.query(api.providerApiKeys.query.list, {});
    expect(listed).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        last4: ANTHROPIC_KEY.slice(-4),
        status: "active",
        lastErrorCode: null,
      }),
    ]);
    expect(listed[0]).not.toHaveProperty("ciphertext");
    expect(listed[0]).not.toHaveProperty("iv");

    const other = await asUser(
      t,
      await t.run(async (ctx) => ctx.db.insert("users", {})),
    );
    await expect(
      other.query(api.providerApiKeys.query.list, {}),
    ).resolves.toEqual([]);
    expect(rows[0].userId).toBe(userId);
  });

  it("stores nothing when the provider rejects the key or the model", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: OPENAI_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "invalid_key" } });
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: OPENAI_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "no_model_access" } });
    await expect(
      t.run(async (ctx) => ctx.db.query("providerApiKeys").collect()),
    ).resolves.toEqual([]);
  });

  it("rejects malformed keys and unauthenticated callers before any request", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "anthropic",
        apiKey: OPENAI_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "wrong_provider" } });
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: ANTHROPIC_KEY,
      }),
    ).rejects.toMatchObject({
      data: {
        reason: "wrong_provider",
        message: "This looks like an Anthropic API key.",
      },
    });
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: "not-a-key",
      }),
    ).rejects.toMatchObject({ data: { reason: "malformed" } });
    await expect(
      t.action(api.providerApiKeys.action.save, {
        provider: "anthropic",
        apiKey: ANTHROPIC_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "unauthorized" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("limits key checks per user across providers, even before a key is saved", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 401 }));
    for (const [provider, apiKey] of [
      ["anthropic", ANTHROPIC_KEY],
      ["openai", OPENAI_KEY],
      ["anthropic", ANTHROPIC_KEY],
      ["openai", OPENAI_KEY],
      ["anthropic", ANTHROPIC_KEY],
    ] as const) {
      await expect(
        as.action(api.providerApiKeys.action.save, { provider, apiKey }),
      ).rejects.toMatchObject({ data: { reason: "invalid_key" } });
    }
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: OPENAI_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "rate_limited" } });
    expect(fetch).toHaveBeenCalledTimes(5);

    // Another user has an independent allowance.
    const other = await signedIn(t);
    fetch.mockResolvedValue(new Response("{}", { status: 200 }));
    await expect(
      other.as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: OPENAI_KEY,
      }),
    ).resolves.toMatchObject({ status: "active" });
  });

  it("accepts a restricted OpenAI key that cannot list models", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 403 }),
    );
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "openai",
        apiKey: OPENAI_KEY,
      }),
    ).resolves.toMatchObject({ status: "active" });
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "anthropic",
        apiKey: ANTHROPIC_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "invalid_key" } });
  });

  it("reports configuration problems without touching saved key status", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    process.env.BYOK_ENCRYPTION_KEY = btoa("z".repeat(32));
    // A different server key than the one keys were saved with is a server
    // misconfiguration, not a problem with this key.
    await expect(
      as.action(api.providerApiKeys.action.revalidate, { provider: "openai" }),
    ).rejects.toMatchObject({ data: { reason: "not_configured" } });
    delete process.env.BYOK_ENCRYPTION_KEY;
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "anthropic",
        apiKey: ANTHROPIC_KEY,
      }),
    ).rejects.toMatchObject({ data: { reason: "not_configured" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const rows = await t.run(async (ctx) =>
      ctx.db.query("providerApiKeys").collect(),
    );
    expect(rows).toEqual([
      expect.objectContaining({ userId, provider: "openai", status: "active" }),
    ]);
    expect(rows[0].lastError).toBeUndefined();
  });

  it("records failures and removes a saved key", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    await t.mutation(
      internal.providerApiKeys.internalMutation.recordKeyFailure,
      {
        userId,
        provider: "openai",
        code: "out_of_credit",
        httpStatus: 429,
        keyIv: await currentIv(t, userId, "openai"),
      },
    );
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [
        expect.objectContaining({
          status: "out_of_credit",
          lastErrorCode: "out_of_credit",
        }),
      ],
    );
    await expect(
      as.action(api.providerApiKeys.action.revalidate, { provider: "openai" }),
    ).resolves.toEqual({ provider: "openai", status: "active" });

    await expect(
      as.mutation(api.providerApiKeys.mutation.remove, { provider: "openai" }),
    ).resolves.toEqual({ removed: true, provider: "openai" });
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [],
    );
  });
});

describe("provider key model choice", () => {
  it("checks the chosen model, stores it and lists it", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    // The default model is checked first.
    expect(String(fetch.mock.calls[0][0])).toContain(
      `/v1/models/${GENERATION_MODEL.modelId}`,
    );
    expect(
      (await as.query(api.providerApiKeys.query.list, {}))[0],
    ).toMatchObject({ modelId: GENERATION_MODEL.modelId, effort: "medium" });

    await expect(
      as.action(api.providerApiKeys.action.setModel, {
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        effort: "high",
      }),
    ).resolves.toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      effort: "high",
      followsDefault: false,
    });
    expect(String(fetch.mock.calls[1][0])).toContain(
      "/v1/models/claude-sonnet-5-5",
    );
    expect(
      (await as.query(api.providerApiKeys.query.list, {}))[0],
    ).toMatchObject({
      modelId: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      effort: "high",
    });
    // Changing only the effort needs no new check.
    await as.action(api.providerApiKeys.action.setModel, {
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      effort: "low",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    // A re-saved key is checked against the chosen model.
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    expect(String(fetch.mock.calls[2][0])).toContain(
      "/v1/models/claude-sonnet-5-5",
    );
    // A new key without access to the chosen model returns to the default.
    fetch.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(
      as.action(api.providerApiKeys.action.save, {
        provider: "anthropic",
        apiKey: ANTHROPIC_KEY,
      }),
    ).resolves.toMatchObject({ modelId: GENERATION_MODEL.modelId });
    expect(String(fetch.mock.calls[4][0])).toContain(
      `/v1/models/${GENERATION_MODEL.modelId}`,
    );
    expect(
      (await as.query(api.providerApiKeys.query.list, {}))[0],
    ).toMatchObject({ modelId: GENERATION_MODEL.modelId, effort: "medium" });
  });

  it("follows Gitdog's default until the owner chooses a model, and again after", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    const saved = async () => ({
      listed: (await as.query(api.providerApiKeys.query.list, {}))[0],
      row: (await t.run(async (ctx) =>
        ctx.db.query("providerApiKeys").first(),
      ))!,
    });
    const setModel = (modelId: string, effort?: string) =>
      as.action(api.providerApiKeys.action.setModel, {
        provider: "anthropic",
        modelId,
        effort,
      });
    const gitdogDefault = {
      modelId: GENERATION_MODEL.modelId,
      effort: GENERATION_MODEL.effort,
      followsDefault: true,
    };
    // Nothing is stored, so a later default applies to this key too.
    let state = await saved();
    expect(state.listed).toMatchObject(gitdogDefault);
    expect(state.row).not.toHaveProperty("modelId");

    // Choosing the model that is the default today keeps it for good.
    await setModel(GENERATION_MODEL.modelId);
    state = await saved();
    expect(state.listed).toMatchObject({
      ...gitdogDefault,
      followsDefault: false,
    });
    expect(state.row).toMatchObject({ modelId: GENERATION_MODEL.modelId });

    await setModel("claude-sonnet-5-6", "low");
    await expect(setModel("default", "low")).rejects.toThrow(
      "or default, without an effort",
    );
    await expect(setModel("default")).resolves.toMatchObject(gitdogDefault);
    state = await saved();
    expect(state.listed).toMatchObject(gitdogDefault);
    expect(state.row).not.toHaveProperty("modelId");
    expect(state.row).not.toHaveProperty("effort");
  });

  it("runs the default when a chosen model is no longer offered", () => {
    expect(userKeyModel("anthropic", "claude-opus-4-1", "high")).toEqual(
      userKeyModel("anthropic"),
    );
    // Each model is offered once, whichever of them is the default.
    for (const models of Object.values(USER_KEY_MODELS))
      expect(new Set(models.map((m) => m.modelId)).size).toBe(models.length);
  });

  it("reports a server encryption problem on a model change as unavailable checks", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    process.env.BYOK_ENCRYPTION_KEY = btoa("short");
    await expect(
      as.action(api.providerApiKeys.action.setModel, {
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
      }),
    ).rejects.toMatchObject({ data: { reason: "not_configured" } });
  });

  it("refuses models that are not offered, missing keys and models the key cannot use", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(
      as.action(api.providerApiKeys.action.setModel, {
        provider: "openai",
        modelId: "gpt-6.1-sol",
      }),
    ).rejects.toThrow("Save an API key");
    fetch.mockResolvedValue(new Response("{}", { status: 200 }));
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    await expect(
      as.action(api.providerApiKeys.action.setModel, {
        provider: "openai",
        modelId: "gpt-4o",
      }),
    ).rejects.toThrow("Choose one of");
    await expect(
      as.action(api.providerApiKeys.action.setModel, {
        provider: "openai",
        modelId: "gpt-6.1-sol",
        effort: "max",
      }),
    ).rejects.toThrow("Choose one of");
    const { as: claude } = await signedIn(t);
    await claude.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    fetch.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(
      claude.action(api.providerApiKeys.action.setModel, {
        provider: "anthropic",
        modelId: "claude-haiku-5-5",
      }),
    ).rejects.toThrow("no access to Claude Haiku 5.5");
    expect(
      (await claude.query(api.providerApiKeys.query.list, {}))[0],
    ).toMatchObject({ modelId: GENERATION_MODEL.modelId });
  });
});

describe("provider key recovery", () => {
  it("does not call a key rejected when it only lacks access to its model", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    fetch.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(
      as.action(api.providerApiKeys.action.revalidate, { provider: "openai" }),
    ).rejects.toMatchObject({ data: { reason: "no_model_access" } });

    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [expect.objectContaining({ status: "active", lastErrorCode: null })],
    );
    await expect(
      t.run(async (ctx) => ctx.db.query("notifications").collect()),
    ).resolves.toEqual([]);

    fetch.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    await expect(
      as.action(api.providerApiKeys.action.revalidate, { provider: "openai" }),
    ).rejects.toMatchObject({ data: { reason: "invalid_key" } });
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [expect.objectContaining({ status: "invalid" })],
    );
  });

  it("uses a rejected key again once it passes the check for a new model", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    await t.mutation(
      internal.providerApiKeys.internalMutation.recordKeyFailure,
      {
        userId,
        provider: "anthropic",
        code: "invalid",
        keyIv: await currentIv(t, userId, "anthropic"),
      },
    );
    // Changing only the effort checks nothing, so it proves nothing.
    await as.action(api.providerApiKeys.action.setModel, {
      provider: "anthropic",
      modelId: GENERATION_MODEL.modelId,
      effort: "high",
    });
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [expect.objectContaining({ status: "invalid", effort: "high" })],
    );
    await as.action(api.providerApiKeys.action.setModel, {
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
    });
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [
        expect.objectContaining({
          modelId: "claude-sonnet-5-5",
          status: "active",
          lastErrorCode: null,
        }),
      ],
    );
  });

  it("does not restart the out-of-credit wait on a rate limit", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    const readKey = () =>
      t.run(async (ctx) => (await ctx.db.query("providerApiKeys").first())!);
    const { _id: keyId, iv: keyIv } = await readKey();
    await t.run(async (ctx) =>
      ctx.db.patch(keyId, {
        status: "out_of_credit",
        lastError: {
          code: "out_of_credit",
          at: Date.now() - OUT_OF_CREDIT_RETRY_MS - 60_000,
        },
      }),
    );
    const fail = (code: "rate_limited" | "out_of_credit") =>
      t.mutation(internal.providerApiKeys.internalMutation.recordKeyFailure, {
        userId,
        provider: "anthropic",
        code,
        httpStatus: 429,
        keyIv,
      });

    await fail("rate_limited");
    expect(isUsableProviderKey(await readKey(), Date.now())).toBe(true);
    await fail("out_of_credit");
    expect(isUsableProviderKey(await readKey(), Date.now())).toBe(false);
  });
});

describe("provider key failure notices", () => {
  it("notifies once per status change, not once per failed request", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    const fail = async (code: "invalid" | "out_of_credit" | "rate_limited") =>
      t.mutation(internal.providerApiKeys.internalMutation.recordKeyFailure, {
        userId,
        provider: "anthropic",
        code,
        keyIv: await currentIv(t, userId, "anthropic"),
      });
    await fail("out_of_credit");
    await fail("out_of_credit");
    await fail("rate_limited");
    await fail("invalid");
    const notifications = await t.run(async (ctx) =>
      ctx.db.query("notifications").collect(),
    );
    expect(notifications).toEqual([
      expect.objectContaining({
        userId,
        type: "provider_key_failed",
        title: "Anthropic API key out of credit",
        isRead: false,
      }),
      expect.objectContaining({
        type: "provider_key_failed",
        title: "Anthropic API key rejected",
      }),
    ]);
  });

  it("reports a changed server key as a service problem, not unreadable keys", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [expect.objectContaining({ readable: true })],
    );
    process.env.BYOK_ENCRYPTION_KEY = btoa("z".repeat(32));
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [
        expect.objectContaining({
          readable: true,
          serviceUnavailable: true,
          status: "active",
        }),
      ],
    );
  });
});

describe("provider key notice transitions", () => {
  it("notifies on every status change, again after a successful check, and once for an unreadable key", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    const fail = async (code: "invalid" | "out_of_credit") =>
      t.mutation(internal.providerApiKeys.internalMutation.recordKeyFailure, {
        userId,
        provider: "openai",
        code,
        keyIv: await currentIv(t, userId, "openai"),
      });
    await fail("invalid");
    await fail("out_of_credit");
    await t.mutation(internal.providerApiKeys.internalMutation.markValidated, {
      userId,
      provider: "openai",
      keyIv: await currentIv(t, userId, "openai"),
    });
    await fail("invalid");
    const savedIv = async () =>
      (await t.run(async (ctx) => ctx.db.query("providerApiKeys").collect()))[0]
        .iv;
    const unreadable = async (keyIv?: string) =>
      t.mutation(internal.providerApiKeys.internalMutation.noteUnreadableKey, {
        userId,
        provider: "openai",
        keyIv: keyIv ?? (await savedIv()),
      });
    await unreadable();
    await unreadable();

    const notices = await t.run(async (ctx) =>
      ctx.db.query("notifications").collect(),
    );
    expect(notices.map((notice) => notice.providerKey)).toEqual([
      { provider: "openai", reason: "invalid" },
      { provider: "openai", reason: "out_of_credit" },
      { provider: "openai", reason: "invalid" },
      { provider: "openai", reason: "unreadable" },
    ]);

    // Saving the key again re-arms the unreadable notice, and a late report
    // about the replaced key is ignored.
    const replacedIv = await savedIv();
    await t.mutation(internal.providerApiKeys.internalMutation.upsert, {
      userId,
      provider: "openai",
      ...(await encryptProviderKey(userId, "openai", OPENAI_KEY)),
      last4: OPENAI_KEY.slice(-4),
    });
    await unreadable(replacedIv);
    expect(
      (await t.run(async (ctx) => ctx.db.query("providerApiKeys").collect()))[0]
        .unreadableAt,
    ).toBeUndefined();
    await unreadable();
    expect(
      (await t.run(async (ctx) => ctx.db.query("notifications").collect()))
        .length,
    ).toBe(5);
  });
});

describe("provider key reports after replacement", () => {
  it("ignores a failure or a check reported on a key the owner has since replaced", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    const replacedIv = await currentIv(t, userId, "anthropic");
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: `sk-ant-api03-${"c".repeat(40)}`,
    });
    for (const code of ["invalid", "out_of_credit"] as const)
      await t.mutation(
        internal.providerApiKeys.internalMutation.recordKeyFailure,
        {
          userId,
          provider: "anthropic",
          code,
          httpStatus: 401,
          keyIv: replacedIv,
        },
      );
    const state = await t.run(async (ctx) => ({
      keys: await ctx.db.query("providerApiKeys").collect(),
      notifications: await ctx.db.query("notifications").collect(),
    }));
    expect(state.notifications).toEqual([]);
    expect(state.keys).toEqual([
      expect.objectContaining({ status: "active", last4: "cccc" }),
    ]);
    expect(state.keys[0].lastError).toBeUndefined();

    // A check of the replaced key does not clear the current key's failure.
    await t.mutation(
      internal.providerApiKeys.internalMutation.recordKeyFailure,
      {
        userId,
        provider: "anthropic",
        code: "out_of_credit",
        keyIv: await currentIv(t, userId, "anthropic"),
      },
    );
    await t.mutation(internal.providerApiKeys.internalMutation.markValidated, {
      userId,
      provider: "anthropic",
      keyIv: replacedIv,
    });
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [expect.objectContaining({ status: "out_of_credit" })],
    );
  });
});

describe("provider key rotation", () => {
  const ROTATED_ENCRYPTION_KEY = btoa("z".repeat(32));

  afterEach(() => {
    vi.useRealTimers();
  });

  async function rotate(t: ReturnType<typeof convexTest>, keyId?: string) {
    vi.useFakeTimers();
    const result = await t.mutation(
      internal.providerApiKeys.internalMutation.setExpectedEncryptionKeyId,
      { keyId: keyId ?? (await currentEncryptionKeyId())! },
    );
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    vi.useRealTimers();
    return result;
  }

  const savedRows = (t: ReturnType<typeof convexTest>) =>
    t.run(async (ctx) => ctx.db.query("providerApiKeys").collect());

  it("erases keys saved under the old server key and still asks the owner to enter them again", async () => {
    const t = convexTest(schema, modules);
    const { userId, as } = await signedIn(t);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    const oldKeyId = await currentEncryptionKeyId();
    const [before] = await savedRows(t);

    process.env.BYOK_ENCRYPTION_KEY = ROTATED_ENCRYPTION_KEY;
    const newKeyId = (await currentEncryptionKeyId())!;
    await expect(rotate(t)).resolves.toEqual({
      expectedKeyId: newKeyId,
      erasingOtherKeys: true,
    });

    const erased = await savedRows(t);
    expect(erased).toHaveLength(2);
    for (const row of erased)
      expect(row).toMatchObject({
        userId,
        ciphertext: "",
        iv: "",
        encryptionKeyId: oldKeyId,
        status: "active",
      });
    expect(erased[0].last4).toBe(before.last4);
    await expect(as.query(api.providerApiKeys.query.list, {})).resolves.toEqual(
      [
        expect.objectContaining({ readable: false, serviceUnavailable: false }),
        expect.objectContaining({ readable: false, serviceUnavailable: false }),
      ],
    );

    // Every reader fails as it does for a key saved under another server
    // key, whichever server key is configured, without calling the provider.
    fetch.mockClear();
    await expect(decryptProviderKey(erased[0])).rejects.toMatchObject({
      kind: "unreadable",
    });
    await expect(
      as.action(api.providerApiKeys.action.revalidate, {
        provider: "anthropic",
      }),
    ).rejects.toMatchObject({ data: { reason: "unreadable" } });
    await expect(
      as.action(api.providerApiKeys.action.setModel, {
        provider: "openai",
        modelId: "gpt-6.2-sol",
      }),
    ).rejects.toMatchObject({ data: { reason: "unreadable" } });
    process.env.BYOK_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    await expect(decryptProviderKey(erased[0])).rejects.toMatchObject({
      kind: "unreadable",
    });
    process.env.BYOK_ENCRYPTION_KEY = ROTATED_ENCRYPTION_KEY;
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      t.run(async (ctx) => ctx.db.query("notifications").collect()),
    ).resolves.toEqual([
      expect.objectContaining({
        userId,
        type: "provider_key_failed",
        providerKey: { provider: "anthropic", reason: "unreadable" },
      }),
    ]);

    // Entering the key again replaces the erased row.
    await as.action(api.providerApiKeys.action.save, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
    });
    const [replaced] = await savedRows(t);
    expect(replaced.encryptionKeyId).toBe(newKeyId);
    await expect(decryptProviderKey(replaced)).resolves.toBe(ANTHROPIC_KEY);
    await rotate(t);
    await expect(savedRows(t)).resolves.toEqual([
      replaced,
      expect.objectContaining({ provider: "openai", ciphertext: "", iv: "" }),
    ]);
    expect(replaced.unreadableAt).toBeUndefined();
  });

  it("erases every page of old keys", async () => {
    const t = convexTest(schema, modules);
    const oldKeyId = (await currentEncryptionKeyId())!;
    process.env.BYOK_ENCRYPTION_KEY = ROTATED_ENCRYPTION_KEY;
    const newKeyId = (await currentEncryptionKeyId())!;
    await t.run(async (ctx) => {
      for (let index = 0; index < 205; index++)
        await ctx.db.insert("providerApiKeys", {
          userId: await ctx.db.insert("users", {}),
          provider: "openai",
          ciphertext: "ciphertext",
          iv: "iv",
          // Every fifth key was already saved under the new server key.
          encryptionKeyId: index % 5 === 0 ? newKeyId : oldKeyId,
          last4: "abcd",
          status: "active",
          lastValidatedAt: 0,
          createdAt: 0,
          updatedAt: 0,
        });
    });

    await rotate(t);

    const rows = await savedRows(t);
    expect(rows.filter((row) => row.ciphertext === "")).toHaveLength(164);
    for (const row of rows)
      expect(row.ciphertext === "" && row.iv === "").toBe(
        row.encryptionKeyId === oldKeyId,
      );
  });

  it("erases nothing for an id that is not the configured server key", async () => {
    const t = convexTest(schema, modules);
    const { as } = await signedIn(t);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 }),
    );
    await as.action(api.providerApiKeys.action.save, {
      provider: "openai",
      apiKey: OPENAI_KEY,
    });
    const [saved] = await savedRows(t);

    // A mistyped id pauses saved keys, as before, and can still be corrected.
    await expect(rotate(t, "0123456789abcdef")).resolves.toEqual({
      expectedKeyId: "0123456789abcdef",
      erasingOtherKeys: false,
    });
    await expect(savedRows(t)).resolves.toEqual([saved]);

    // A run left over from an earlier rotation stops too.
    await expect(
      t.mutation(
        internal.providerApiKeys.internalMutation.eraseKeysSavedUnderOtherKeys,
        { keyId: (await currentEncryptionKeyId())!, cursor: null },
      ),
    ).resolves.toEqual({ erased: 0, complete: true, stale: true });
    process.env.BYOK_ENCRYPTION_KEY = ROTATED_ENCRYPTION_KEY;
    await expect(
      t.mutation(
        internal.providerApiKeys.internalMutation.eraseKeysSavedUnderOtherKeys,
        { keyId: "0123456789abcdef", cursor: null },
      ),
    ).resolves.toEqual({ erased: 0, complete: true, stale: true });
    await expect(savedRows(t)).resolves.toEqual([saved]);

    process.env.BYOK_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    await rotate(t);
    await expect(savedRows(t)).resolves.toEqual([saved]);
    await expect(
      as.action(api.providerApiKeys.action.revalidate, { provider: "openai" }),
    ).resolves.toEqual({ provider: "openai", status: "active" });
  });
});
