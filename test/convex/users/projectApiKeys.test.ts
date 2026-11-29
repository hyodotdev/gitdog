import { convexTest } from "convex-test";
import { describe, expect, it, vi } from "vitest";
import { api, internal } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { hashApiKey } from "../../../convex/apiKeys/security";
import { FILE_CONTENT_MAX_BYTES } from "../../../convex/repoIndexing/fileContent";
import { OUTDATED_CLI_FILE_CONTENT_MESSAGE } from "../../../convex/repoIndexing/query";
import { asUser } from "../../helpers/auth";

const modules = {
  "../../../convex/_generated/api.ts": () =>
    import("../../../convex/_generated/api"),
  "../../../convex/apiKeys/action.ts": () =>
    import("../../../convex/apiKeys/action"),
  "../../../convex/apiKeys/internalMutation.ts": () =>
    import("../../../convex/apiKeys/internalMutation"),
  "../../../convex/apiKeys/mutation.ts": () =>
    import("../../../convex/apiKeys/mutation"),
  "../../../convex/apiKeys/query.ts": () =>
    import("../../../convex/apiKeys/query"),
  "../../../convex/apiKeys/gateway.ts": () =>
    import("../../../convex/apiKeys/gateway"),
  "../../../convex/http.ts": () => import("../../../convex/http"),
  "../../../convex/repositories/mutation.ts": () =>
    import("../../../convex/repositories/mutation"),
  "../../../convex/repoIndexing/fileContent.ts": () =>
    import("../../../convex/repoIndexing/fileContent"),
  "../../../convex/repoIndexing/query.ts": () =>
    import("../../../convex/repoIndexing/query"),
};
const settings = {
  issueAssistantEnabled: true,
  autoFormatIssue: true,
  autoAnswerQuestions: true,
  tagMaintainersForCodeChanges: true,
  requireApproval: true,
  discussionAssistantEnabled: true,
  autoFormatDiscussion: true,
  autoAnswerDiscussionQuestions: true,
  tagMaintainersForDiscussionCodeChanges: true,
  requireApprovalForDiscussions: true,
};

async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "key-owner" });
    const viewer = await ctx.db.insert("users", { name: "key-viewer" });
    const now = Date.now();
    await ctx.db.insert("githubInstallations", {
      userId: owner,
      installationId: 123,
      ownerGithubAccountId: "123",
      ownershipVerifiedAt: now,
      accountLogin: "owner",
      accountType: "User",
      targetType: "User",
      createdAt: now,
      updatedAt: now,
    });
    const makeRepo = (name: string, githubRepositoryId: number) =>
      ctx.db.insert("repositories", {
        userId: owner,
        installationId: 123,
        githubRepositoryId,
        githubRepo: name,
        githubRepoKey: name,
        name: name.split("/")[1],
        githubUrl: `https://github.com/${name}`,
        isActive: true,
        indexVersion: 1,
        indexStatus: "completed",
        indexProgressAt: now,
        indexSyncPending: false,
        ragStatus: "completed",
        ragTotalChunks: 0,
        ragIndexedChunks: 0,
        ragFailedChunks: 0,
        settings,
        monthlyActions: 0,
        lastResetAt: now,
        createdAt: now,
        updatedAt: now,
      });
    const repositoryId = await makeRepo("owner/project", 1);
    const otherRepositoryId = await makeRepo("owner/other", 2);
    const ticketId = await ctx.db.insert("tickets", {
      repositoryId,
      userId: owner,
      githubRepo: "owner/project",
      ticketType: "issue",
      githubNumber: 1,
      githubTitle: "Test ticket",
      aiInputVersion: 1,
      status: "open",
      createdAt: now,
    });
    const foreignTicketId = await ctx.db.insert("tickets", {
      repositoryId: otherRepositoryId,
      userId: owner,
      githubRepo: "owner/other",
      ticketType: "issue",
      githubNumber: 2,
      githubTitle: "Foreign ticket",
      aiInputVersion: 1,
      status: "open",
      createdAt: now,
    });
    return {
      owner,
      viewer,
      repositoryId,
      otherRepositoryId,
      ticketId,
      foreignTicketId,
    };
  });
  const owner = await asUser(t, ids.owner);
  const viewer = await asUser(t, ids.viewer);
  const create = (scopes: Array<"read" | "write"> = ["read"]) =>
    owner.action(api.apiKeys.action.create, {
      repositoryId: ids.repositoryId,
      name: "CI key",
      scopes,
      expiresInDays: 30,
    });
  const execute = async (
    key: string,
    path = "repositories/query:list",
    args = {},
    kind: "query" | "mutation" = "query",
  ) =>
    t.mutation(internal.apiKeys.gateway.execute, {
      tokenHash: await hashApiKey(key),
      path,
      kind,
      argsJson: JSON.stringify(args),
    });
  return { t, ids, owner, viewer, create, execute };
}

describe("project API key lifecycle and isolation", () => {
  it("bounds aggregate action bytes before exceeding the database read limit", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      for (let i = 0; i < 8; i++)
        await ctx.db.insert("ticketActions", {
          ticketId: f.ids.ticketId,
          actionType: "answer",
          chatHistory: [
            {
              role: "assistant",
              content: "x".repeat(900_000),
              timestamp: Date.now(),
            },
          ],
          proposalVersion: 1,
          status: "completed",
          createdAt: Date.now(),
        });
    });
    const key = await f.create();
    await expect(
      f.execute(key.key, "tickets/query:getById", { id: f.ids.ticketId }),
    ).rejects.toThrow("byte budget");
  });

  it("hydrates only the requested ticket page", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      for (let i = 0; i < 501; i++)
        await ctx.db.insert("ticketActions", {
          ticketId: f.ids.ticketId,
          actionType: "answer",
          chatHistory: [],
          proposalVersion: 1,
          status: "completed",
          createdAt: Date.now(),
        });
      await ctx.db.insert("tickets", {
        repositoryId: f.ids.repositoryId,
        userId: f.ids.owner,
        githubRepo: "owner/project",
        ticketType: "issue",
        githubNumber: 3,
        githubTitle: "Newest ticket",
        aiInputVersion: 1,
        status: "open",
        createdAt: Date.now(),
      });
    });
    const key = await f.create();
    const result = (await f.execute(key.key, "tickets/query:list", {
      limit: 1,
    })) as {
      items: Array<{ githubTitle: string; pendingActionCount: number }>;
      hasMore: boolean;
    };
    expect(result.hasMore).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      githubTitle: "Newest ticket",
      pendingActionCount: 0,
    });
    expect(result.items[0]).not.toHaveProperty("actionCount");
  });

  it("pending lists include open tickets and preserve the pendingActions contract", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const closed = await ctx.db.insert("tickets", {
        repositoryId: f.ids.repositoryId,
        userId: f.ids.owner,
        githubRepo: "owner/project",
        ticketType: "issue",
        githubNumber: 4,
        githubTitle: "Closed ticket",
        aiInputVersion: 1,
        status: "closed",
        createdAt: Date.now(),
      });
      for (const ticketId of [f.ids.ticketId, closed])
        await ctx.db.insert("ticketActions", {
          ticketId,
          actionType: "answer",
          chatHistory: [],
          proposalVersion: 1,
          status: "pending_approval",
          createdAt: Date.now(),
        });
    });
    const key = await f.create();
    const result = (await f.execute(
      key.key,
      "tickets/query:listPendingApproval",
      {},
    )) as {
      items: Array<{ _id: string; pendingActions: unknown[] }>;
      total: number;
    };
    expect(result.total).toBe(1);
    expect(result.items[0]._id).toBe(f.ids.ticketId);
    expect(result.items[0].pendingActions).toHaveLength(1);
  });

  it("rejects coerced JSON filter and request types", async () => {
    const f = await fixture();
    const key = await f.create();
    for (const value of [["open"], {}, null, 1])
      await expect(
        f.execute(key.key, "tickets/query:list", { status: value }),
      ).rejects.toThrow();
    for (const value of [["issue"], {}, null, 1])
      await expect(
        f.execute(key.key, "tickets/query:list", { ticketType: value }),
      ).rejects.toThrow();
    for (const kind of [["query"], {}, null, 1]) {
      const response = await f.t.fetch("/v1/cli", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gitdog-Api-Key": key.key,
        },
        body: JSON.stringify({
          kind,
          path: "repositories/query:list",
          args: {},
        }),
      });
      expect(response.status).toBe(400);
    }
  });

  it("bounds key issuance at 50 unrevoked keys", async () => {
    const f = await fixture();
    for (let i = 0; i < 50; i++) await f.create();
    await expect(f.create()).rejects.toThrow();
  });

  it("deletes key metadata through project disconnect cleanup", async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture();
      const key = await f.create();
      await f.owner.mutation(api.repositories.mutation.remove, {
        repositoryId: f.ids.repositoryId,
      });
      await expect(f.execute(key.key)).rejects.toThrow();
      for (
        let i = 0;
        i < 30 && (await f.t.run((ctx) => ctx.db.get(f.ids.repositoryId)));
        i++
      ) {
        await f.t.mutation(
          internal.repositories.mutation.continueRepositoryDisconnectCleanup,
          { repositoryId: f.ids.repositoryId },
        );
      }
      expect(await f.t.run((ctx) => ctx.db.get(key.keyId))).toBeNull();
      expect(await f.t.run((ctx) => ctx.db.get(f.ids.repositoryId))).toBeNull();
      expect(
        await f.t.run((ctx) => ctx.db.get(f.ids.otherRepositoryId)),
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it("issues a cryptographically random secret once and persists only its hash", async () => {
    const f = await fixture();
    const first = await f.create();
    const second = await f.create();
    expect(first.key).toMatch(/^gdk_[a-f0-9]{64}$/);
    expect(first.key).not.toBe(second.key);
    const stored = await f.t.run((ctx) => ctx.db.get(first.keyId));
    expect(stored?.tokenHash).toBe(await hashApiKey(first.key));
    expect(JSON.stringify(stored)).not.toContain(first.key);
    const list = await f.owner.query(api.apiKeys.query.list, {
      repositoryId: f.ids.repositoryId,
      paginationOpts: { numItems: 1, cursor: null },
    });
    expect(list.items).toHaveLength(1);
    expect(list.hasMore).toBe(true);
    expect(JSON.stringify(list)).not.toContain("tokenHash");
    expect(JSON.stringify(list)).not.toContain(first.key);
    expect(
      (
        await f.owner.query(api.apiKeys.query.list, {
          repositoryId: f.ids.repositoryId,
          paginationOpts: { numItems: 1, cursor: list.nextCursor },
        })
      ).items,
    ).toHaveLength(1);
  });

  it("requires an owner login for issuance, listing and revocation", async () => {
    const f = await fixture();
    const args = {
      repositoryId: f.ids.repositoryId,
      name: "Forbidden",
      scopes: ["read" as const],
      expiresInDays: 30,
    };
    await expect(f.t.action(api.apiKeys.action.create, args)).rejects.toThrow();
    await expect(
      f.viewer.action(api.apiKeys.action.create, args),
    ).rejects.toThrow();
    const key = await f.create();
    await expect(
      f.viewer.query(api.apiKeys.query.list, {
        repositoryId: f.ids.repositoryId,
        paginationOpts: { numItems: 20, cursor: null },
      }),
    ).rejects.toThrow();
    await expect(
      f.viewer.mutation(api.apiKeys.mutation.revoke, { keyId: key.keyId }),
    ).rejects.toThrow();
  });

  it.each([0, -1, 366, 1.5])(
    "rejects invalid expiry %s",
    async (expiresInDays) => {
      const f = await fixture();
      await expect(
        f.owner.action(api.apiKeys.action.create, {
          repositoryId: f.ids.repositoryId,
          name: "Key",
          scopes: ["read"],
          expiresInDays,
        }),
      ).rejects.toThrow();
    },
  );

  it("rejects write-only scopes, empty names and disconnected installations", async () => {
    const f = await fixture();
    await expect(
      f.owner.action(api.apiKeys.action.create, {
        repositoryId: f.ids.repositoryId,
        name: "Key",
        scopes: ["write"],
        expiresInDays: 1,
      }),
    ).rejects.toThrow();
    await expect(
      f.owner.action(api.apiKeys.action.create, {
        repositoryId: f.ids.repositoryId,
        name: "  ",
        scopes: ["read"],
        expiresInDays: 1,
      }),
    ).rejects.toThrow();
    await f.t.run((ctx) =>
      ctx.db.patch(f.ids.repositoryId, { githubAccessRevokedAt: Date.now() }),
    );
    await expect(f.create()).rejects.toThrow();
  });

  it("limits reads to the key's project and validates ticket ownership", async () => {
    const f = await fixture();
    const key = await f.create();
    const projects = (await f.execute(key.key)) as Array<{ _id: string }>;
    expect(projects.map((project) => project._id)).toEqual([
      f.ids.repositoryId,
    ]);
    await expect(
      f.execute(key.key, "repositories/query:get", {
        owner: "owner",
        repo: "other",
      }),
    ).rejects.toThrow();
    await expect(
      f.execute(key.key, "repositories/query:getById", {
        repositoryId: f.ids.otherRepositoryId,
      }),
    ).rejects.toThrow();
    await expect(
      f.execute(key.key, "tickets/query:getById", {
        id: f.ids.foreignTicketId,
      }),
    ).rejects.toThrow();
    expect(
      await f.execute(key.key, "tickets/query:getById", { id: f.ids.ticketId }),
    ).toMatchObject({ _id: f.ids.ticketId });
  });

  it("reviews open pull requests when a project key turns reviews on", async () => {
    const f = await fixture();
    const writer = await f.create(["read", "write"]);
    await f.t.run(async (ctx) => {
      const repo = await ctx.db.get(f.ids.repositoryId);
      await ctx.db.patch(f.ids.repositoryId, {
        isActive: true,
        settings: { ...repo!.settings, pullRequestReviewsEnabled: false },
      });
    });
    await f.execute(
      writer.key,
      "repositories/mutation:updateSettings",
      {
        repositoryId: f.ids.repositoryId,
        settings: { pullRequestReviewsEnabled: true },
      },
      "mutation",
    );
    const jobs = await f.t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter(
        (job) => job.name.includes("reviewOpenPullRequests"),
      ),
    );
    expect(jobs).toHaveLength(1);
  });

  it("enforces read/write scopes and preserves omitted settings", async () => {
    const f = await fixture();
    const reader = await f.create();
    const writer = await f.create(["read", "write"]);
    const args = {
      repositoryId: f.ids.repositoryId,
      settings: { autoFormatIssue: false },
    };
    await expect(
      f.execute(
        reader.key,
        "repositories/mutation:updateSettings",
        args,
        "mutation",
      ),
    ).rejects.toThrow();
    await f.execute(
      writer.key,
      "repositories/mutation:updateSettings",
      args,
      "mutation",
    );
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.ids.repositoryId)))?.settings,
    ).toEqual({ ...settings, autoFormatIssue: false });
    await expect(
      f.execute(
        writer.key,
        "repositories/mutation:updateSettings",
        { ...args, settings: { isAdmin: true } },
        "mutation",
      ),
    ).rejects.toThrow();
  });

  it("leaves approval gates and response styles to a signed-in owner", async () => {
    const f = await fixture();
    const writer = await f.create(["read", "write"]);
    const update = (patch: Record<string, unknown>) =>
      f.execute(
        writer.key,
        "repositories/mutation:updateSettings",
        { repositoryId: f.ids.repositoryId, settings: patch },
        "mutation",
      );
    for (const patch of [
      { requireApproval: false },
      { requireApprovalForDiscussions: false },
      { requireApprovalForPullRequests: true },
      { issueResponseStyle: "Promise a fix." },
      { discussionResponseStyle: "Promise a fix." },
      { autoFormatIssue: false, requireApproval: false },
    ])
      await expect(update(patch)).rejects.toThrow("signed in");
    const stored = async () =>
      (await f.t.run((ctx) => ctx.db.get(f.ids.repositoryId)))?.settings;
    expect(await stored()).toEqual(settings);

    // `config push` resends every current value with its changes.
    await update({
      ...settings,
      requireApprovalForPullRequests: false,
      autoFormatIssue: false,
    });
    expect(await stored()).toEqual({ ...settings, autoFormatIssue: false });

    await f.owner.mutation(api.repositories.mutation.updateSettings, {
      repositoryId: f.ids.repositoryId,
      settings: { ...settings, issueResponseStyle: "Be brief." },
    });
    await update({ issueResponseStyle: "Be brief." });
    await expect(
      f.owner.mutation(api.repositories.mutation.updateSettings, {
        repositoryId: f.ids.repositoryId,
        settings: { ...settings, issueResponseStyle: "x".repeat(10_001) },
      }),
    ).rejects.toThrow("at most 10000 characters");
  });

  it("indexes deferred pushes when a project key turns an assistant on", async () => {
    const f = await fixture();
    const writer = await f.create(["read", "write"]);
    await f.t.run((ctx) =>
      ctx.db.patch(f.ids.repositoryId, {
        indexSyncDeferred: true,
        settings: {
          ...settings,
          issueAssistantEnabled: false,
          discussionAssistantEnabled: false,
        },
      }),
    );
    await f.execute(
      writer.key,
      "repositories/mutation:updateSettings",
      {
        repositoryId: f.ids.repositoryId,
        settings: { issueAssistantEnabled: true },
      },
      "mutation",
    );
    const jobs = await f.t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter(
        (job) => job.name.includes("prepareIncrementalIndex"),
      ),
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0].args[0]).toEqual({ repositoryId: f.ids.repositoryId });
  });

  it("limits each key to 60 requests a minute", async () => {
    const f = await fixture();
    const key = await f.create();
    const other = await f.create();
    const request = (apiKey: string) =>
      f.t.fetch("/v1/cli", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gitdog-Api-Key": apiKey,
        },
        body: JSON.stringify({
          kind: "query",
          path: "repositories/query:list",
          args: {},
        }),
      });
    for (let i = 0; i < 60; i++)
      expect((await request(key.key)).status).toBe(200);
    const limited = await request(key.key);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("Too many requests"),
    });
    expect((await request(other.key)).status).toBe(200);

    await f.t.run(async (ctx) => {
      const window = await ctx.db
        .query("projectApiKeyRequestWindows")
        .withIndex("by_key", (q) => q.eq("keyId", key.keyId))
        .unique();
      await ctx.db.patch(window!._id, {
        windowStartedAt: window!.windowStartedAt - 60_000,
      });
    });
    expect((await request(key.key)).status).toBe(200);
  });

  it("counts requests that fail against the limit", async () => {
    const f = await fixture();
    const key = await f.create();
    const request = (id: string) =>
      f.t.fetch("/v1/cli", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gitdog-Api-Key": key.key,
        },
        body: JSON.stringify({
          kind: "query",
          path: "tickets/query:getById",
          args: { id },
        }),
      });
    for (let i = 0; i < 60; i++)
      expect((await request(f.ids.foreignTicketId)).status).toBe(404);
    expect((await request(f.ids.ticketId)).status).toBe(429);
  });

  it("does not delegate account, billing, key management or arbitrary internal functions", async () => {
    const f = await fixture();
    const writer = await f.create(["read", "write"]);
    for (const path of [
      "users/query:getCurrentUser",
      "subscriptions/query:getCurrent",
      "apiKeys/query:list",
      "apiKeys/mutation:revoke",
      "repositories/mutation:remove",
      "admin/paymentMutation:addTokens",
      "auth:store",
    ]) {
      await expect(
        f.execute(
          writer.key,
          path,
          {},
          path.includes("mutation") ? "mutation" : "query",
        ),
      ).rejects.toThrow();
    }
  });

  it("revokes immediately and idempotently", async () => {
    const f = await fixture();
    const key = await f.create();
    await f.execute(key.key);
    expect(
      (await f.t.run((ctx) => ctx.db.get(key.keyId)))?.lastUsedAt,
    ).toBeTypeOf("number");
    await f.owner.mutation(api.apiKeys.mutation.revoke, { keyId: key.keyId });
    await f.owner.mutation(api.apiKeys.mutation.revoke, { keyId: key.keyId });
    await expect(f.execute(key.key)).rejects.toThrow();
  });

  it("rejects expired keys, deleted owners and project disconnects", async () => {
    const f = await fixture();
    const key = await f.create();
    await f.t.run((ctx) =>
      ctx.db.patch(key.keyId, { expiresAt: Date.now() - 1 }),
    );
    await expect(f.execute(key.key)).rejects.toThrow();
    await f.t.run((ctx) =>
      ctx.db.patch(key.keyId, { expiresAt: Date.now() + 10000 }),
    );
    await f.t.run((ctx) =>
      ctx.db.patch(f.ids.repositoryId, { disconnectCleanupPending: true }),
    );
    await expect(f.execute(key.key)).rejects.toThrow();
    await f.t.run((ctx) =>
      ctx.db.patch(f.ids.repositoryId, { disconnectCleanupPending: false }),
    );
    await f.t.run((ctx) => ctx.db.delete(f.ids.owner));
    await expect(f.execute(key.key)).rejects.toThrow();
  });

  it("allows scoped ticket deletion and restoration without crossing projects", async () => {
    const f = await fixture();
    const key = await f.create(["read", "write"]);
    await f.execute(
      key.key,
      "tickets/mutation:softDelete",
      { id: f.ids.ticketId },
      "mutation",
    );
    await expect(
      f.execute(key.key, "tickets/query:getById", { id: f.ids.ticketId }),
    ).rejects.toThrow();
    await f.execute(
      key.key,
      "tickets/mutation:restore",
      { id: f.ids.ticketId },
      "mutation",
    );
    await expect(
      f.execute(
        key.key,
        "tickets/mutation:softDelete",
        { id: f.ids.foreignTicketId },
        "mutation",
      ),
    ).rejects.toThrow();
    const listed = (await f.execute(key.key, "tickets/query:list", {
      limit: 10,
    })) as { items: Array<{ _id: string }>; hasMore: boolean };
    expect(listed.items.map((ticket) => ticket._id)).toEqual([f.ids.ticketId]);
    expect(listed.hasMore).toBe(false);
  });

  it("serves real HTTP responses, with no caching and structured revocation errors", async () => {
    const f = await fixture();
    const key = await f.create();
    const request = () =>
      f.t.fetch("/v1/cli", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gitdog-Api-Key": key.key,
        },
        body: JSON.stringify({
          kind: "query",
          path: "repositories/query:list",
          args: {},
        }),
      });
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await response.json()).value).toHaveLength(1);
    await f.owner.mutation(api.apiKeys.mutation.revoke, { keyId: key.keyId });
    const revoked = await request();
    expect(revoked.status).toBe(401);
    expect((await revoked.json()).error.code).toBe("UNAUTHORIZED");
    // A revoked key is refused without counting toward a request window.
    const windows = await f.t.run((ctx) =>
      ctx.db.query("projectApiKeyRequestWindows").collect(),
    );
    expect(windows.map((window) => window.count)).toEqual([1]);
  });

  it("returns cached file content by value and re-checks the key on every read", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const now = Date.now();
      for (const [filePath, content] of [
        ["src/small.ts", "export const a = 1;"],
        ["src/large.ts", "x".repeat(FILE_CONTENT_MAX_BYTES + 10)],
      ]) {
        const storageId = await ctx.storage.store(new Blob([content]));
        await ctx.db.insert("repoFileBlobs", {
          sha256: filePath,
          storageId,
          size: content.length,
          createdAt: now,
          lastAccessedAt: now,
          accessCount: 1,
        });
        await ctx.db.insert("repoFileMap", {
          repositoryId: f.ids.repositoryId,
          filePath,
          sha256: filePath,
          size: content.length,
          isText: true,
          indexVersion: 1,
          createdAt: now,
          updatedAt: now,
        });
      }
    });
    const key = await f.create();
    const read = (filePath: string, kind = "action") =>
      f.t.fetch("/v1/cli", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gitdog-Api-Key": key.key,
        },
        body: JSON.stringify({
          kind,
          path: "repoIndexing/fileContent:getFileContent",
          args: { repositoryId: f.ids.repositoryId, filePath },
        }),
      });

    const small = await read("src/small.ts");
    expect(small.status).toBe(200);
    const { value } = await small.json();
    expect(value).toMatchObject({
      filePath: "src/small.ts",
      content: "export const a = 1;",
      truncated: false,
    });
    expect(value).not.toHaveProperty("url");
    expect(value).not.toHaveProperty("storageId");

    const large = (await (await read("src/large.ts")).json()).value;
    expect(large.content).toHaveLength(FILE_CONTENT_MAX_BYTES);
    expect(large.truncated).toBe(true);
    expect((await read("src/small.ts", "query")).status).toBe(403);

    await f.owner.mutation(api.apiKeys.mutation.revoke, { keyId: key.keyId });
    expect((await read("src/small.ts")).status).toBe(401);
  });

  it("tells CLI 0.5.x to update when it reads file content", async () => {
    const f = await fixture();
    const key = await f.create();
    const args = { repositoryId: f.ids.repositoryId, filePath: "src/a.ts" };
    const response = await f.t.fetch("/v1/cli", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gitdog-Api-Key": key.key,
      },
      body: JSON.stringify({
        kind: "query",
        path: "repoIndexing/query:getFileContent",
        args,
      }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe(
      OUTDATED_CLI_FILE_CONTENT_MESSAGE,
    );
    await expect(
      f.owner.query(api.repoIndexing.query.getFileContent, args),
    ).rejects.toThrow(OUTDATED_CLI_FILE_CONTENT_MESSAGE);
  });

  it("bounds request bodies and rejects malformed requests without leaking secrets", async () => {
    const f = await fixture();
    const key = await f.create();
    const headers = {
      "Content-Type": "application/json",
      "X-Gitdog-Api-Key": key.key,
    };
    expect(
      (await f.t.fetch("/v1/cli", { method: "POST", body: "{}" })).status,
    ).toBe(401);
    expect(
      (await f.t.fetch("/v1/cli", { method: "POST", headers, body: "broken" }))
        .status,
    ).toBe(400);
    expect(
      (
        await f.t.fetch("/v1/cli", {
          method: "POST",
          headers,
          body: "x".repeat(65537),
        })
      ).status,
    ).toBe(413);
    const result = await f.t.fetch("/v1/cli", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "action", path: "auth:signIn", args: {} }),
    });
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain(key.key);
  });
});
