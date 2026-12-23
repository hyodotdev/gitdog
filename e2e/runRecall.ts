import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createDevWorkspace,
  deployment,
  failureText,
  writeReport,
} from "./devWorkspace";

// Replays the reviewer on commits where other reviewers later found issues
// (e2e/recall/cases.json) and reports how many of those issues it raised.
// Real provider calls on the development deployment; costs money.
const repository = "hyodotdev/gitdog";
type Expected = { path: string; priority: string; title: string };
type Replay = {
  model: string;
  seconds: number;
  findings: Array<{
    path: string;
    line: number;
    priority: string;
    confidence: number;
    title: string;
  }>;
  headReads: number;
  excludedPaths: string[];
};
type Case = {
  pr: number;
  headSha: string;
  title: string;
  expected: Expected[];
};
const only = process.argv.slice(2).map(Number).filter(Boolean);
const cases = (
  JSON.parse(
    readFileSync(path.join(import.meta.dirname, "recall/cases.json"), "utf8"),
  ) as Case[]
).filter((c) => only.length === 0 || only.includes(c.pr));
const runId = randomUUID();
const report: Record<string, unknown> = { runId, deployment, cases: [] };

function gh<T>(endpoint: string): T {
  return JSON.parse(
    execFileSync("gh", ["api", endpoint], {
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
function tree(sha: string): string[] {
  const value = gh<{ tree: Array<{ type: string; path: string }> }>(
    `repos/${repository}/git/trees/${sha}?recursive=1`,
  );
  return value.tree.filter((x) => x.type === "blob").map((x) => x.path);
}

let seeded:
  { userId: string; repositoryId: string; actionId: string } | undefined;
let funded: string | undefined;
const dev = createDevWorkspace("recall", [
  "prReviews.ts",
  "prRecall.ts",
  "fixtureUsage.ts",
]);
try {
  dev.deploy();
  seeded = dev.call("prReviews:seedReview", { runId });
  funded = dev.call<string>("prRecall:fundReplay", {
    userId: seeded!.userId,
  });
  for (const c of cases) {
    const compare = gh<{
      merge_base_commit: { sha: string };
      files: Array<{
        filename: string;
        status: string;
        additions: number;
        deletions: number;
        patch?: string;
      }>;
    }>(`repos/${repository}/compare/main...${c.headSha}`);
    const baseSha = compare.merge_base_commit.sha;
    const pr = gh<{ body: string | null }>(`repos/${repository}/pulls/${c.pr}`);
    let result: Replay;
    try {
      result = dev.call<Replay>(
        "prRecall:replayReview",
        {
          ...seeded,
          repository,
          headSha: c.headSha,
          baseSha,
          title: c.title,
          body: pr.body ?? "",
          files: compare.files.map((f) => ({
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            ...(f.patch !== undefined ? { patch: f.patch } : {}),
          })),
          paths: tree(c.headSha),
          basePaths: tree(baseSha),
        },
        900_000,
      );
    } catch (error) {
      // The CLI can give up on a long review while the action still runs;
      // record the case and keep the fixture funded for the rest.
      const message = failureText(error, 500);
      (report.cases as unknown[]).push({
        pr: c.pr,
        headSha: c.headSha,
        error: message,
      });
      console.log(`PR ${c.pr} @ ${c.headSha.slice(0, 7)}: failed (${message})`);
      continue;
    }
    const changed = new Set(compare.files.map((f) => f.filename));
    const notReviewed = result.excludedPaths.filter((p) => changed.has(p));
    // A file-level hit; titles are printed for a person to confirm.
    const hits = c.expected.filter((e) =>
      result.findings.some((f) => f.path === e.path),
    );
    const entry = {
      pr: c.pr,
      headSha: c.headSha.slice(0, 7),
      changedFiles: compare.files.length,
      expected: c.expected.length,
      fileLevelHits: hits.length,
      notReviewed,
      ...result,
      expectedIssues: c.expected,
    };
    (report.cases as unknown[]).push(entry);
    console.log(
      `PR ${c.pr} @ ${entry.headSha} (${result.model}): ${result.findings.length} findings, ` +
        `${hits.length}/${c.expected.length} expected files hit, ` +
        `${notReviewed.length} of ${compare.files.length} changed files not fully reviewed, ${result.seconds}s`,
    );
  }
} catch (error) {
  report.error = failureText(error, 4000);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  try {
    if (funded) dev.call("prRecall:unfundReplay", { subscriptionId: funded });
  } catch (error) {
    report.unfundError = failureText(error, 1000);
    process.exitCode = 1;
  }
  try {
    if (seeded)
      report.cleanup = dev.call("prReviews:cleanupReview", {
        runId,
        userId: seeded.userId,
        repositoryId: seeded.repositoryId,
      });
  } catch (error) {
    report.cleanupError = failureText(error, 1000);
    process.exitCode = 1;
  }
  try {
    dev.close();
  } catch (error) {
    report.temporaryFunctionsRemoved = false;
    report.removalError = failureText(error, 1000);
    process.exitCode = 1;
  }
  writeReport(`pr-review-recall-${runId}`, report);
}
