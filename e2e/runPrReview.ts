import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import type { RegisteredQuery } from "convex/server";
import {
  CHAT_MODELS,
  CLAUDE_API_ENDS_AT,
  GENERATION_MODELS,
} from "../convex/_ai/config";
import type { reviewUsage } from "./convex/prReviews";
import {
  createDevWorkspace,
  deployment,
  failureText,
  writeReport,
} from "./devWorkspace";

type UsageRows =
  typeof reviewUsage extends RegisteredQuery<
    "internal",
    infer _Args,
    infer Rows
  >
    ? Awaited<Rows>
    : never;

const providers =
  Date.now() < CLAUDE_API_ENDS_AT
    ? (["anthropic", "openai"] as const)
    : (["openai"] as const);
if (providers.length === 1)
  console.log("Claude API access has ended; evaluating OpenAI only.");
const runId = randomUUID();
const dev = createDevWorkspace("pr-review", [
  "prReviews.ts",
  "fixtureUsage.ts",
]);
const report: Record<string, unknown> = {
  runId,
  deployment,
  githubWrites: 0,
  scenarios: [],
};
let seeded:
  { userId: string; repositoryId: string; actionId: string } | undefined;
let runFailure: unknown;
let cleanupError: unknown;
try {
  const hash = createHash("sha256");
  function digest(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "e2eSupport") digest(p);
      } else if (p.endsWith(".ts")) {
        hash.update(path.relative(dev.convexDir, p));
        hash.update(readFileSync(p));
      }
    }
  }
  digest(dev.convexDir);
  report.sourceFingerprint = hash.digest("hex");
  dev.deploy();
  seeded = dev.call<{ userId: string; repositoryId: string; actionId: string }>(
    "prReviews:seedReview",
    { runId },
  );
  for (const provider of providers) {
    for (const scenario of ["defect", "fixed"] as const) {
      const result: {
        scenario: string;
        provider: string;
        findings: Array<{ path: string; line: number; suggestion?: unknown }>;
      } = dev.call<{
        scenario: string;
        provider: string;
        findings: Array<{ path: string; line: number; suggestion?: unknown }>;
      }>("prReviews:evaluateReview", {
        ...seeded,
        scenario,
        provider,
      });
      (report.scenarios as unknown[]).push(result);
      assert.equal(result.provider, provider);
      if (scenario === "defect")
        assert(
          result.findings.some(
            (f) => f.path === "src/cache.ts" && f.line === 2,
          ),
          `${provider} missed the introduced cache-key defect`,
        );
      else
        assert.equal(
          result.findings.length,
          0,
          `${provider} flagged a defect that is already fixed`,
        );
      console.log(
        `${provider}/${scenario}: passed (${result.findings.length} findings)`,
      );
    }
  }
  const usageRows = dev.call<UsageRows>("prReviews:reviewUsage", {
    userId: seeded.userId,
    repositoryId: seeded.repositoryId,
  });
  report.usage = usageRows;
  assert(usageRows.length > 0, "Expected settled provider usage");
  for (const row of usageRows) {
    assert(["anthropic", "openai"].includes(row.provider));
    assert.equal(
      row.model,
      row.provider === "anthropic"
        ? GENERATION_MODELS.anthropic.modelId
        : GENERATION_MODELS.openai.modelId,
    );
    // Some models count more than once against quota on Gitdog's key.
    assert.equal(
      row.totalTokens,
      (row.inputTokens + row.outputTokens) * (row.quotaWeight ?? 1),
    );
    // A refusal fallback is priced at the model that served it.
    const price =
      CHAT_MODELS[row.servedModel ?? row.model] ?? CHAT_MODELS[row.model];
    const long =
      price.longContext && row.inputTokens > price.longContext.inputTokens
        ? price.longContext
        : undefined;
    const expected =
      (row.inputTokens / 1000000) *
        price.inputPer1M *
        (long?.inputMultiplier ?? 1) *
        100 +
      (row.outputTokens / 1000000) *
        price.outputPer1M *
        (long?.outputMultiplier ?? 1) *
        100;
    assert(
      Math.abs(row.baseCostCents - expected) < 1e-8,
      "Provider usage price mismatch",
    );
    assert(
      Math.abs(row.serviceFeeCents - expected * 0.25) < 1e-8,
      "Fixture service allocation mismatch",
    );
    assert(
      Math.abs(row.totalCostCents - expected * 1.25) < 1e-8,
      "Fixture total cost mismatch",
    );
  }
  report.pricingVerified = true;
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = failureText(error);
  runFailure = error;
} finally {
  try {
    if (seeded)
      report.cleanup = dev.call("prReviews:cleanupReview", {
        runId,
        userId: seeded.userId,
        repositoryId: seeded.repositoryId,
      });
  } catch (error) {
    cleanupError = error;
    report.cleanupError = failureText(error, 1000);
  }
  try {
    dev.close();
    report.temporaryFunctionsRemoved = true;
  } catch (error) {
    cleanupError ??= error;
    report.temporaryFunctionsRemoved = false;
  }
  writeReport(`pr-review-real-provider-${runId}`, report);
}
if (runFailure) throw runFailure;
if (cleanupError) throw cleanupError;
