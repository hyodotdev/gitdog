import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";
import { asUser } from "../../helpers/auth";
import { insertAdmin } from "../billingFixture";

const modules = import.meta.glob("../../../convex/**/*.ts");

describe("admin access to AI logs", () => {
  it("tells signed-out callers, other users and admins apart", async () => {
    const t = convexTest(schema, modules);
    const adminId = await insertAdmin(t);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", {}));
    const logId = await t.run(async (ctx) =>
      ctx.db.insert("aiLogs", {
        workflowType: "issue_analysis",
        status: "success",
        createdAt: Date.now(),
      }),
    );
    const user = await asUser(t, userId);
    const admin = await asUser(t, adminId);

    await expect(t.query(api.admin.query.isAdmin, {})).resolves.toBe(false);
    await expect(user.query(api.admin.query.isAdmin, {})).resolves.toBe(false);
    await expect(admin.query(api.admin.query.isAdmin, {})).resolves.toBe(true);

    await expect(t.query(api.admin.query.getAiLogStats, {})).rejects.toThrow(
      "not authenticated",
    );
    await expect(user.query(api.admin.query.getAiLogStats, {})).rejects.toThrow(
      "unauthorized",
    );
    await expect(
      admin.query(api.admin.query.getAiLogStats, {}),
    ).resolves.toBeDefined();

    await expect(
      t.mutation(api.admin.mutation.deleteAiLog, { logId }),
    ).rejects.toThrow("not authenticated");
    await expect(
      user.mutation(api.admin.mutation.deleteAiLog, { logId }),
    ).rejects.toThrow("unauthorized");
    await expect(
      admin.mutation(api.admin.mutation.deleteAiLog, { logId }),
    ).resolves.toEqual({ success: true });
  });
});
