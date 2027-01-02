import { afterEach, describe, expect, it, vi } from "vitest";
import * as helpers from "../../../convex/github/helpers";
import {
  changedSince,
  getPullRequest,
  isBotPullRequestAuthor,
  PullRequestDiffBudgetError,
  snapshot,
  splitReviewDiff,
  readFile,
  readReviewFile,
  readDiscussion,
  readAnsweredFindings,
  readFindingReplies,
  readFindingRepliesWithin,
  resolveOwnThreads,
  treePaths,
  type PullRequest,
} from "../../../convex/pullRequests/github";
import { handlePullRequestEvent } from "../../../convex/pullRequests/webhook";
import { revalidateEvidence } from "../../../convex/pullRequests/publication";
import { readReviewDiff } from "../../../convex/pullRequests/scope";
import { readContinuationDiff } from "../../../convex/pullRequests/continuation";
import type { VerifiedRepositoryAccess } from "../../../convex/github/repositoryIdentity";
import type { ActionCtx } from "../../../convex/_generated/server";
import {
  ReviewContextLimitError,
  reviewFailureCause,
} from "../../../convex/pullRequests/errors";
import { findingPatches } from "../../../convex/pullRequests/proposal";
import {
  hasReviewablePatch,
  OMITTED_SOURCE_MARKER,
  windowChangedSource,
} from "../../../convex/pullRequests/review";
const access = {
  owner: "owner",
  repo: "repo",
  githubRepositoryId: 123,
  token: "fixture-token",
} as VerifiedRepositoryAccess;
const pr: PullRequest = {
  id: 100,
  number: 12,
  state: "open",
  draft: false,
  title: "Change",
  body: "Description",
  user: { login: "author" },
  head: { sha: "b".repeat(40) },
  base: { sha: "a".repeat(40), repo: { id: 123 } },
  changed_files: 1,
};
const diff = (files: unknown[], mergeBase = pr.base.sha) => ({
  merge_base_commit: { sha: mergeBase },
  files,
});
afterEach(() => vi.restoreAllMocks());
describe("authoritative PR snapshots", () => {
  it.each([
    [{ login: "dependabot[bot]", type: "Bot" }, true],
    [{ login: "renovate[bot]" }, true],
    [{ login: "github-actions[BOT]", type: "User" }, true],
    [{ login: "custom-automation", type: "Bot" }, true],
    [{ login: "robotics-maintainer", type: "User" }, false],
    [{ login: "author" }, false],
  ])("classifies PR author %j without matching human names", (author, bot) => {
    expect(isBotPullRequestAuthor(author)).toBe(bot);
  });
  it("gives review reads more attempts than the default", async () => {
    const mock = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValueOnce(pr)
      .mockResolvedValueOnce({
        type: "file",
        encoding: "base64",
        content: btoa("source"),
        size: 6,
      });
    await getPullRequest(access, pr.number);
    await readFile(access, "src/a.ts", pr.head.sha);
    expect(mock.mock.calls.map((call) => call[3])).toEqual([
      { maxAttempts: 4 },
      { maxAttempts: 4 },
    ]);
  });
  it("reads the diff of the pinned commits, not the live PR", async () => {
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValueOnce(
        diff([
          {
            filename: "a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+x",
          },
        ]),
      );
    const pinned = { head: { sha: "e".repeat(40) }, base: pr.base };
    await expect(snapshot(access, pinned)).resolves.toMatchObject({
      headSha: "e".repeat(40),
      changedFiles: 1,
    });
    // One pinned comparison; the live PR is not re-read.
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toContain(
      `/compare/${pr.base.sha}...${"e".repeat(40)}`,
    );
  });
  describe("file diffs GitHub omits", () => {
    const large = {
      filename: "ios/Sound.swift",
      status: "modified",
      additions: 2,
      deletions: 1,
    };
    const unified = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/ios/Sound.swift b/ios/Sound.swift",
      "index 3333333..4444444 100644",
      "--- a/ios/Sound.swift",
      "+++ b/ios/Sound.swift",
      "@@ -10,3 +10,4 @@ class Sound {",
      " let a = 1",
      "-let b = 2",
      "+let b = 3",
      "+let c = 4",
      " let d = 5",
      "",
    ].join("\n");
    const listed = {
      filename: "src/a.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-a\n+b",
    };
    it("reads them from the pinned comparison's unified diff", async () => {
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
        diff([listed, large]),
      );
      const text = vi
        .spyOn(helpers, "fetchGitHubAppTextWithRetry")
        .mockResolvedValueOnce(unified);
      const { files } = await snapshot(access, pr);
      expect(files[1]).toEqual({
        ...large,
        patch:
          "@@ -10,3 +10,4 @@ class Sound {\n let a = 1\n-let b = 2\n+let b = 3\n+let c = 4\n let d = 5",
      });
      expect(hasReviewablePatch(files[1])).toBe(true);
      expect(text).toHaveBeenCalledTimes(1);
      expect(text.mock.calls[0][0]).toContain(
        `/compare/${pr.base.sha}...${pr.head.sha}`,
      );
      expect(text.mock.calls[0][3]).toBe("application/vnd.github.diff");
    });
    it("keeps a file unreviewed when the diff is refused or disagrees", async () => {
      const read = vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry");
      const text = vi.spyOn(helpers, "fetchGitHubAppTextWithRetry");
      read.mockResolvedValueOnce(diff([listed, large]));
      text.mockRejectedValueOnce(new Error("HTTP 406"));
      expect((await snapshot(access, pr)).files[1].patch).toBeUndefined();
      read.mockResolvedValueOnce(diff([listed, large]));
      text.mockResolvedValueOnce(null);
      expect((await snapshot(access, pr)).files[1].patch).toBeUndefined();
      read.mockResolvedValueOnce(diff([listed, { ...large, additions: 3 }]));
      text.mockResolvedValueOnce(unified);
      expect((await snapshot(access, pr)).files[1].patch).toBeUndefined();
    });
    it("does not read the diff for lockfiles, binaries or complete lists", async () => {
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
        diff([
          listed,
          { ...large, filename: "yarn.lock" },
          { ...large, filename: "assets/icon.png", additions: 0, deletions: 0 },
        ]),
      );
      const text = vi.spyOn(helpers, "fetchGitHubAppTextWithRetry");
      await snapshot(access, pr);
      expect(text).not.toHaveBeenCalled();
    });
    it("reads the files GitHub cut off the end of a large listing", async () => {
      const cut = (filename: string, status = "modified") => ({
        filename,
        status,
        additions: 0,
        deletions: 0,
      });
      const big = {
        ...listed,
        deletions: 0,
        patch: `@@ -0,0 +1 @@\n+${"x".repeat(100_001)}`,
      };
      const files = [
        cut("assets/early.png"),
        big,
        cut(large.filename),
        cut("assets/late.png"),
        cut("src/gone.ts", "removed"),
      ];
      const read = vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry");
      const text = vi
        .spyOn(helpers, "fetchGitHubAppTextWithRetry")
        .mockResolvedValue(unified);
      read.mockResolvedValueOnce(diff(files));
      const paged = await snapshot(access, pr, { page: 1 });
      expect(paged.files).toEqual([
        files[0],
        big,
        { ...large, patch: expect.stringContaining("+let c = 4") },
        files[3],
        files[4],
      ]);
      expect(paged.files.filter(hasReviewablePatch)).toHaveLength(2);
      expect(text).toHaveBeenCalledTimes(1);
      // A follow-up of only that file still knows the listing was cut off.
      read.mockResolvedValueOnce(diff(files));
      const scoped = await snapshot(access, pr, {
        findingPaths: new Set([large.filename]),
      });
      expect(scoped.files).toEqual([{ ...large, patch: expect.any(String) }]);
      // Before the last listed patch, no patch means nothing to review.
      text.mockClear();
      read.mockResolvedValueOnce(diff([cut("assets/early.png"), big]));
      await snapshot(access, pr, { page: 1 });
      expect(text).not.toHaveBeenCalled();
    });
    it("batches a review the recovered diff puts over the single-review budget", async () => {
      // About 85 KB recovered: under the one-file limit, over the whole budget
      // together with a 24 KB listed diff.
      const added = (count: number, text: string) =>
        `@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+${text}${i}`).join("\n")}`;
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
        diff([
          {
            ...listed,
            additions: 3_000,
            deletions: 0,
            patch: added(3_000, ""),
          },
          { ...large, additions: 7_000, deletions: 0 },
        ]),
      );
      vi.spyOn(helpers, "fetchGitHubAppTextWithRetry").mockResolvedValueOnce(
        `diff --git a/ios/Sound.swift b/ios/Sound.swift\n--- a/ios/Sound.swift\n+++ b/ios/Sound.swift\n${added(7_000, "line ")}\n`,
      );
      await expect(snapshot(access, pr)).rejects.toBeInstanceOf(
        PullRequestDiffBudgetError,
      );
    });
    it("reads only the continuation's files, by exact name, in its order", async () => {
      const added = (filename: string, extra = {}) => ({
        filename,
        status: "added",
        additions: 1,
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+x",
        ...extra,
      });
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
        diff([
          added("src/a.ts"),
          added("src/b.ts", {
            status: "renamed",
            previous_filename: "src/a.ts",
          }),
          added("src/c.ts"),
        ]),
      );
      const data = await readContinuationDiff(access, pr, {
        leftoverPaths: ["src/c.ts", "src/a.ts"],
      });
      expect(data.files.map((f) => f.filename)).toEqual([
        "src/c.ts",
        "src/a.ts",
      ]);
    });
    it("reads the whole diff once when the review falls back to batches", async () => {
      const added = (count: number, text: string) =>
        `@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+${text}${i}`).join("\n")}`;
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        diff([
          {
            ...listed,
            additions: 3_000,
            deletions: 0,
            patch: added(3_000, ""),
          },
          { ...large, additions: 7_000, deletions: 0 },
        ]),
      );
      const text = vi
        .spyOn(helpers, "fetchGitHubAppTextWithRetry")
        .mockResolvedValue(
          `diff --git a/ios/Sound.swift b/ios/Sound.swift\n--- a/ios/Sound.swift\n+++ b/ios/Sound.swift\n${added(7_000, "line ")}\n`,
        );
      const { data, batched } = await readReviewDiff(access, pr, {
        scoped: undefined,
        batched: false,
        page: 1,
        batchScope: undefined,
      });
      expect(batched).toBe(true);
      expect(data.files[1].patch).toContain("+line 6999");
      expect(text).toHaveBeenCalledTimes(1);
    });
    it("checks findings at publication against the stored recovered diff", async () => {
      const content = [
        ...Array.from({ length: 9 }, (_, i) => `// line ${i + 1}`),
        "let a = 1",
        "let b = 3",
        "let c = 4",
        "let d = 5",
      ].join("\n");
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockImplementation(
        async (url) =>
          (url.includes("/compare/")
            ? diff([listed, large])
            : {
                type: "file",
                encoding: "base64",
                content: btoa(content),
                size: content.length,
              }) as never,
      );
      // The whole diff cannot be read again at publication.
      const text = vi
        .spyOn(helpers, "fetchGitHubAppTextWithRetry")
        .mockRejectedValue(new Error("HTTP 502"));
      const patch = unified.slice(unified.indexOf("@@ -10")).replace(/\n$/, "");
      const finding = {
        path: large.filename,
        line: 11,
        priority: "P2" as const,
        title: "Keep the earlier value",
        body: "The new value changes what every caller of this setting receives without a migration.",
        confidence: 0.95,
        evidence: [
          {
            path: large.filename,
            ref: "head" as const,
            quote: "let b = 3\nlet c = 4",
          },
        ],
      };
      await expect(
        revalidateEvidence(
          access,
          pr,
          [finding],
          new Map([[large.filename, patch]]),
        ),
      ).resolves.toBeUndefined();
      expect(text).not.toHaveBeenCalled();
      // Without the stored diff, the failed read is what fails publication.
      const failure: unknown = await revalidateEvidence(access, pr, [
        finding,
      ]).catch((error: unknown) => error);
      expect(text).toHaveBeenCalled();
      expect(reviewFailureCause(failure)).toMatchObject({
        message: "HTTP 502",
      });
    });
    it("publishes a finding that quotes a cut-off file seen whole without its diff", async () => {
      const quoted = "export const limit = 10;";
      const big = {
        ...listed,
        deletions: 0,
        patch: `@@ -0,0 +1 @@\n+${"x".repeat(100_001)}`,
      };
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockImplementation(
        async (url) =>
          (url.includes("/compare/")
            ? diff([
                big,
                { ...large, filename: "src/z.ts", additions: 0, deletions: 0 },
              ])
            : {
                type: "file",
                encoding: "base64",
                content: btoa(quoted),
                size: quoted.length,
              }) as never,
      );
      const text = vi
        .spyOn(helpers, "fetchGitHubAppTextWithRetry")
        .mockRejectedValue(new Error("HTTP 406"));
      await expect(
        revalidateEvidence(access, pr, [
          {
            path: listed.filename,
            line: 1,
            priority: "P2" as const,
            title: "Respect the shared limit",
            body: "The new value ignores the shared limit, so callers can exceed what the server accepts.",
            confidence: 0.95,
            evidence: [listed.filename, "src/z.ts"].map((path) => ({
              path,
              ref: "head" as const,
              quote: quoted,
              windowed: false,
            })),
          },
        ]),
      ).resolves.toBeUndefined();
      expect(text).not.toHaveBeenCalled();
    });
    it("stores the diffs findings anchor in first, within 150 KB of UTF-8", () => {
      // Two bytes a character, so each diff is twice its length in bytes.
      const wide = (chars: number) => "é".repeat(chars);
      const finding = (path: string, quoted: string) => ({
        path,
        line: 1,
        priority: "P2" as const,
        title: "Title",
        body: "Body",
        confidence: 0.9,
        evidence: [{ path: quoted, ref: "head" as const, quote: "quote" }],
      });
      const stored = findingPatches(
        [finding("a.ts", "b.ts"), finding("c.ts", "c.ts")],
        new Map([
          ["a.ts", wide(50_000)],
          ["b.ts", wide(20_000)],
          ["c.ts", wide(20_000)],
        ]),
      );
      expect(stored.map((p) => p.path)).toEqual(["a.ts", "c.ts"]);
    });
  });
  it("identifies the file limit separately from access and binary failures", async () => {
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue({
      type: "file",
      encoding: "base64",
      content: btoa("x".repeat(40_001)),
      size: 40_001,
    });
    await expect(
      readFile(access, "large.ts", pr.head.sha),
    ).rejects.toBeInstanceOf(ReviewContextLimitError);
  });
  describe("large changed files", () => {
    // 3,000 numbered lines, about 57 KB; the diff adds line 1500.
    const lines = Array.from(
      { length: 3000 },
      (_, i) => `const value${i + 1} = ${i + 1};`,
    );
    const source = lines.join("\n");
    const changed = {
      filename: "src/large.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch:
        "@@ -1497,7 +1497,7 @@\n const value1497 = 1497;\n const value1498 = 1498;\n const value1499 = 1499;\n-old\n+const value1500 = 1500;\n const value1501 = 1501;\n const value1502 = 1502;\n const value1503 = 1503;",
    };
    const file = (text: string) => ({
      type: "file",
      encoding: "base64",
      content: btoa(text),
      size: text.length,
    });
    it("shows the diff region with its original line numbers", () => {
      const windowed = windowChangedSource(source, changed.patch)!;
      const shown = windowed.split("\n");
      expect(shown).toHaveLength(1503 + 80 + 1);
      expect(shown[1499]).toBe("const value1500 = 1500;");
      expect(shown[1497 - 80 - 1]).toBe("const value1417 = 1417;");
      expect(shown[1497 - 80 - 2]).toBe("");
      expect(shown[0]).toBe(OMITTED_SOURCE_MARKER);
      expect(shown[1]).toBe("");
      expect(shown[1503 + 80]).toBe(OMITTED_SOURCE_MARKER);
      expect(JSON.stringify(windowed).length).toBeLessThanOrEqual(40_000);
    });
    it("shows a change near the top of a file of over 20,000 lines", () => {
      const long = Array.from({ length: 25_000 }, (_, i) => `line ${i + 1}`);
      const shown = windowChangedSource(long.join("\n"), changed.patch)!.split(
        "\n",
      );
      expect(shown[1499]).toBe("line 1500");
      expect(shown.at(-1)).toBe(OMITTED_SOURCE_MARKER);
    });
    it("shows the end of a file without a marker after it", () => {
      const shown = windowChangedSource(
        source,
        "@@ -2998,2 +2998,3 @@\n const value2998 = 2998;\n const value2999 = 2999;\n+const value3000 = 3000;",
      )!.split("\n");
      expect(shown).toHaveLength(3000);
      expect(shown[2999]).toBe("const value3000 = 3000;");
    });
    it("narrows the context, then gives up, when the diff is too large", () => {
      const all = `@@ -1,3000 +1,3000 @@\n${lines.map((l) => `+${l}`).join("\n")}`;
      expect(windowChangedSource(source, all)).toBeNull();
      expect(windowChangedSource(source, "@@ -1,2 +0,0 @@\n-a\n-b")).toBeNull();
    });
    it("reads a changed file over 40 KB around its diff", async () => {
      const get = vi
        .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
        .mockResolvedValue(file(source));
      const windowed = await readReviewFile(
        access,
        changed.filename,
        pr.head.sha,
        changed,
      );
      expect(windowed.split("\n")[1499]).toBe("const value1500 = 1500;");
      expect(windowed).toContain(OMITTED_SOURCE_MARKER);
      // A changed file is fetched once at the larger limit.
      expect(get).toHaveBeenCalledTimes(1);
    });
    it("shows a medium changed file around its diff too", async () => {
      // About 30 KB: under the old limit, over the windowing threshold.
      const medium = lines.slice(0, 1600).join("\n");
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        file(medium),
      );
      const shown = await readReviewFile(
        access,
        changed.filename,
        pr.head.sha,
        changed,
      );
      expect(shown).toContain(OMITTED_SOURCE_MARKER);
      expect(shown.split("\n")).toHaveLength(1503 + 80 + 1);
      expect(shown.split("\n")[1499]).toBe("const value1500 = 1500;");
    });
    it("keeps the 40 KB rule for evidence saved before medium windowing", async () => {
      const medium = lines.slice(0, 1600).join("\n");
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        file(medium),
      );
      expect(
        await readReviewFile(
          access,
          changed.filename,
          pr.head.sha,
          changed,
          undefined,
          40_000,
        ),
      ).toBe(medium);
    });
    it("shows a medium file whole when its diff cannot be windowed", async () => {
      const medium = lines.slice(0, 1600).join("\n");
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        file(medium),
      );
      const all = `@@ -1,1600 +1,1600 @@\n${lines
        .slice(0, 1600)
        .map((l) => `+${l}`)
        .join("\n")}`;
      expect(
        await readReviewFile(access, changed.filename, pr.head.sha, {
          ...changed,
          additions: 1600,
          patch: all,
        }),
      ).toBe(medium);
    });
    it("keeps the 40 KB limit for unchanged files and base reads", async () => {
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        file(source),
      );
      await expect(
        readReviewFile(access, changed.filename, pr.head.sha),
      ).rejects.toBeInstanceOf(ReviewContextLimitError);
      await expect(
        readReviewFile(access, changed.filename, pr.head.sha, {
          ...changed,
          status: "removed",
        }),
      ).rejects.toBeInstanceOf(ReviewContextLimitError);
    });
    it("reads a lockfile-sized changed file around its diff", async () => {
      // 15,000 lines, about 560 KB, like a large yarn.lock.
      const lockfile = lines
        .concat(lines, lines, lines, lines)
        .map((line) => `${line} // padding`)
        .join("\n");
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        file(lockfile),
      );
      const windowed = await readReviewFile(
        access,
        changed.filename,
        pr.head.sha,
        changed,
      );
      expect(windowed.split("\n")).toHaveLength(1503 + 80 + 1);
      expect(windowed.split("\n")[1499]).toContain("const value1500 = 1500;");
    });
    it("refuses a changed file over 1 MB", async () => {
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
        file("x".repeat(1_000_001)),
      );
      await expect(
        readReviewFile(access, changed.filename, pr.head.sha, changed),
      ).rejects.toBeInstanceOf(ReviewContextLimitError);
    });
  });
  describe("changes since the last review", () => {
    const since = { headSha: "c".repeat(40), mergeBaseSha: "d".repeat(40) };
    const mergeBase = (sha: string) => ({
      status: "ahead",
      merge_base_commit: { sha },
    });
    it("lists the paths a push changed when it extends the reviewed head", async () => {
      const get = vi
        .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
        .mockResolvedValueOnce({
          status: "ahead",
          files: [{ filename: "src/b.ts", previous_filename: "src/a.ts" }],
        })
        .mockResolvedValueOnce(mergeBase(since.mergeBaseSha))
        .mockResolvedValueOnce({
          status: "ahead",
          files: [{ filename: "src/a.ts" }],
        });
      expect(await changedSince(access, since, pr)).toEqual({
        paths: new Set(["src/b.ts", "src/a.ts"]),
        mergeBaseSha: since.mergeBaseSha,
        // The diff the earlier review saw.
        previous: new Set(["src/a.ts"]),
      });
      expect(get.mock.calls[2][0]).toContain(
        `/compare/${since.mergeBaseSha}...${since.headSha}`,
      );
      expect(get.mock.calls[0][0]).toContain(
        `/compare/${since.headSha}...${pr.head.sha}?per_page=1`,
      );
      expect(get.mock.calls[1][0]).toContain(
        `/compare/${pr.base.sha}...${pr.head.sha}`,
      );
    });
    it("adds the files a merge of the base branch brought into the diff", async () => {
      const moved = "e".repeat(40);
      const get = vi
        .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
        .mockResolvedValueOnce({ status: "ahead", files: [] })
        .mockResolvedValueOnce(mergeBase(moved))
        .mockResolvedValueOnce({
          status: "ahead",
          files: [{ filename: "src/fixed-on-main.ts" }],
        })
        .mockRejectedValueOnce(new Error("compare unavailable"));
      expect(await changedSince(access, since, pr)).toEqual({
        paths: new Set(["src/fixed-on-main.ts"]),
        mergeBaseSha: moved,
        // An unreadable earlier diff is unknown, not empty.
        previous: null,
      });
      expect(get.mock.calls[2][0]).toContain(
        `/compare/${since.mergeBaseSha}...${moved}`,
      );
    });
    it("reviews the whole PR when the merge base was retargeted or rewound", async () => {
      for (const status of ["diverged", "behind"]) {
        vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry")
          .mockResolvedValueOnce({ status: "ahead", files: [] })
          .mockResolvedValueOnce(mergeBase("e".repeat(40)))
          .mockResolvedValueOnce({ status, files: [] });
        expect(await changedSince(access, since, pr)).toBeNull();
      }
    });
    it("compares file contents after a force push or rebase", async () => {
      const blob = (filename: string, sha: string, status = "modified") => ({
        filename,
        status,
        sha: sha.repeat(40),
      });
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry")
        .mockResolvedValueOnce({ status: "diverged", files: [] })
        .mockResolvedValueOnce({
          ...mergeBase(since.mergeBaseSha),
          files: [blob("src/same.ts", "1"), blob("src/new.ts", "2", "added")],
        })
        .mockResolvedValueOnce({
          status: "ahead",
          files: [blob("src/same.ts", "1"), blob("src/dropped.ts", "3")],
        });
      expect(await changedSince(access, since, pr)).toEqual({
        // Unchanged content is not reviewed again; new and dropped files are.
        paths: new Set(["src/new.ts", "src/dropped.ts"]),
        mergeBaseSha: since.mergeBaseSha,
        previous: new Set(["src/same.ts", "src/dropped.ts"]),
      });
    });
    it("reviews rebased files whose content, status or old name changed", async () => {
      const row = (
        filename: string,
        sha: string,
        status = "modified",
        previous_filename?: string,
      ) => ({
        filename,
        status,
        sha: sha.repeat(40),
        ...(previous_filename ? { previous_filename } : {}),
      });
      const moved = "e".repeat(40);
      const get = vi
        .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
        .mockResolvedValueOnce({ status: "diverged", files: [] })
        .mockResolvedValueOnce({
          ...mergeBase(moved),
          files: [
            row("src/edited.ts", "2"),
            row("src/status.ts", "3", "added"),
            row("src/b.ts", "4", "renamed", "src/c.ts"),
            row("src/same.ts", "5"),
          ],
        })
        .mockResolvedValueOnce({
          status: "ahead",
          files: [{ filename: "src/on-main.ts" }],
        })
        .mockResolvedValueOnce({
          status: "ahead",
          files: [
            row("src/edited.ts", "1"),
            row("src/status.ts", "3"),
            row("src/b.ts", "4", "renamed", "src/a.ts"),
            row("src/same.ts", "5"),
          ],
        });
      expect(await changedSince(access, since, pr)).toEqual({
        paths: new Set([
          "src/edited.ts",
          "src/status.ts",
          "src/b.ts",
          "src/c.ts",
          "src/a.ts",
          "src/on-main.ts",
        ]),
        mergeBaseSha: moved,
        previous: new Set([
          "src/edited.ts",
          "src/status.ts",
          "src/b.ts",
          "src/a.ts",
          "src/same.ts",
        ]),
      });
      expect(get.mock.calls.map(([path]) => path)).toEqual([
        expect.stringContaining(`/compare/${since.headSha}...${pr.head.sha}`),
        expect.stringContaining(`/compare/${pr.base.sha}...${pr.head.sha}`),
        expect.stringContaining(`/compare/${since.mergeBaseSha}...${moved}`),
        expect.stringContaining(
          `/compare/${since.mergeBaseSha}...${since.headSha}`,
        ),
      ]);
    });
    it("reviews the whole PR after a rebase it cannot compare", async () => {
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry")
        .mockResolvedValueOnce({ status: "diverged", files: [] })
        .mockResolvedValueOnce({
          ...mergeBase(since.mergeBaseSha),
          files: [{ filename: "src/a.ts" }],
        })
        .mockResolvedValueOnce({ status: "ahead", files: [] });
      expect(await changedSince(access, since, pr)).toBeNull();
      // Nor when the earlier diff cannot be read or was truncated.
      for (const earlier of [
        Promise.reject(new Error("compare unavailable")),
        Promise.resolve({
          status: "ahead",
          files: Array.from({ length: 300 }, (_, i) => ({
            filename: `f${i}`,
            sha: "1".repeat(40),
          })),
        }),
      ]) {
        vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry")
          .mockResolvedValueOnce({ status: "diverged", files: [] })
          .mockResolvedValueOnce({
            ...mergeBase(since.mergeBaseSha),
            files: [],
          })
          .mockReturnValueOnce(earlier);
        expect(await changedSince(access, since, pr)).toBeNull();
      }
    });
    it("reviews the whole PR after a long comparison", async () => {
      const get = vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry");
      get.mockResolvedValueOnce({
        status: "ahead",
        files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` })),
      });
      expect(await changedSince(access, since, pr)).toBeNull();
      expect(
        await changedSince(access, { ...since, headSha: "main" }, pr),
      ).toBeNull();
    });
    it("reviews the whole PR when the comparison fails", async () => {
      vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockRejectedValue(
        new Error("Read changes since the last review failed (HTTP 404)"),
      );
      expect(await changedSince(access, since, pr)).toBeNull();
    });
  });
  it("rejects a PR from another immutable repository", async () => {
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue({
      ...pr,
      base: { ...pr.base, repo: { id: 999 } },
    });
    await expect(getPullRequest(access, 12)).rejects.toThrow("identity");
  });
  it("pins source to the merge base and head, not a mutable branch name", async () => {
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValueOnce(
        diff(
          [
            {
              filename: "src/a.ts",
              status: "modified",
              additions: 1,
              deletions: 1,
              patch: "@@ -1 +1 @@\n-a\n+b",
            },
          ],
          "c".repeat(40),
        ),
      );
    const result = await snapshot(access, pr);
    expect(result.baseSha).toBe("c".repeat(40));
    expect(get.mock.calls[0][0]).toContain(`${pr.base.sha}...${pr.head.sha}`);
  });
  it("keeps review evidence and rename identity without replaying GitHub transport metadata", async () => {
    const file = {
      filename: "src/a.ts",
      previous_filename: "src/old.ts",
      status: "renamed",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-a\n+b",
    };
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
      diff([
        {
          ...file,
          sha: "d".repeat(40),
          blob_url: "https://github.com/owner/repo/blob/commit/src/a.ts",
          raw_url: "https://github.com/owner/repo/raw/commit/src/a.ts",
          contents_url:
            "https://api.github.com/repos/owner/repo/contents/src/a.ts",
          changes: 2,
        },
      ]),
    );
    expect((await snapshot(access, pr)).files).toEqual([file]);
  });
  it("preserves the size-limit diagnostic before discarding transport metadata", async () => {
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
      diff([
        {
          filename: "a.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: "@@ -0,0 +1 @@\n+x",
          blob_url: "x".repeat(100_001),
        },
      ]),
    );
    await expect(snapshot(access, pr)).rejects.toThrow(
      "Pull request diff exceeds the review budget; split this PR",
    );
  });
  it("reads an over-budget diff when publication asks only for the finding paths", async () => {
    const file = {
      filename: "a.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: `@@ -0,0 +1 @@\n+${"x".repeat(100_001)}`,
    };
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
      diff([file]),
    );
    expect(
      (await snapshot(access, pr, { findingPaths: new Set(["a.ts"]) })).files,
    ).toEqual([file]);
  });
  it("keeps a renamed file whose old name is in scope", async () => {
    const renamed = {
      filename: "b.ts",
      previous_filename: "a.ts",
      status: "renamed",
      additions: 0,
      deletions: 0,
    };
    const other = { ...renamed, filename: "c.ts", previous_filename: "d.ts" };
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
      diff([renamed, other]),
    );
    expect(
      (await snapshot(access, pr, { findingPaths: new Set(["a.ts"]) })).files,
    ).toEqual([renamed]);
  });
  it("rejects an empty or missing diff", async () => {
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValueOnce(diff([]));
    await expect(snapshot(access, pr)).rejects.toThrow("at least one");
    get.mockResolvedValueOnce({ merge_base_commit: { sha: pr.base.sha } });
    await expect(snapshot(access, pr)).rejects.toThrow("incomplete");
    get.mockResolvedValueOnce({ files: [] });
    await expect(snapshot(access, pr)).rejects.toThrow("merge base");
  });
  it("refuses PRs beyond the review file limit and truncated repository trees", async () => {
    const get = vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry");
    get.mockResolvedValueOnce(
      diff(
        Array.from({ length: 300 }, (_, index) => ({
          filename: `src/${index}.ts`,
          status: "added",
          additions: 1,
          deletions: 0,
          patch: "@@ -0,0 +1 @@\n+x",
        })),
      ),
    );
    await expect(snapshot(access, pr)).rejects.toThrow("300 changed files");
    get.mockResolvedValue({ truncated: true, tree: [] });
    await expect(treePaths(access, pr.head.sha)).rejects.toThrow("tree");
  });
  it("slices batch pages and finding paths from one pinned diff", async () => {
    const files = Array.from({ length: 101 }, (_, index) => ({
      filename: `src/${index}.ts`,
      status: "added",
      additions: 1,
      deletions: 0,
      patch: "@@ -0,0 +1 @@\n+x",
    }));
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValue(diff(files));
    await expect(
      snapshot(access, pr, {
        findingPaths: new Set([files[100].filename]),
      }),
    ).resolves.toMatchObject({ files: [files[100]], changedFiles: 101 });
    await expect(snapshot(access, pr, { page: 7 })).resolves.toMatchObject({
      files: files.slice(96, 101),
    });
    await expect(snapshot(access, pr, { page: 8 })).rejects.toThrow(
      "incomplete",
    );
    // A diff over 60 files is reviewed in batches.
    await expect(snapshot(access, pr)).rejects.toThrow("review budget");
    expect(get).toHaveBeenCalledTimes(4);
  });
  it("splits the page before any model request when the combined diff is too large", () => {
    const file = {
      filename: "src/a.ts",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: `@@ -0,0 +1 @@\n+${"x".repeat(55_000)}`,
    };
    const second = { ...file, filename: "src/b.ts" };
    expect(splitReviewDiff([file, second])).toEqual([[file], [second]]);
    const lockfile = { ...file, patch: file.patch.repeat(2) };
    const { patch: _omitted, ...withoutPatch } = lockfile;
    expect(splitReviewDiff([lockfile, second])).toEqual([
      [withoutPatch, second],
    ]);
    const small = { ...file, patch: `@@ -0,0 +1 @@\n+${"x".repeat(15_000)}` };
    const third = { ...small, filename: "src/c.ts" };
    const fourth = { ...small, filename: "src/d.ts" };
    // Diffs are grouped below the size that leaves room for source reads.
    expect(splitReviewDiff([small, third, fourth])).toEqual([
      [small, third],
      [fourth],
    ]);
    // A file without a diff stays in the batch it follows.
    expect(splitReviewDiff([small, third, withoutPatch, fourth])).toEqual([
      [small, third, withoutPatch],
      [fourth],
    ]);
  });
  it("encodes paths and refuses mutable refs, traversal and binary content", async () => {
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValue({
        type: "file",
        encoding: "base64",
        content: btoa("const value = 1;"),
        size: 16,
      });
    expect(await readFile(access, "src/a b.ts", pr.head.sha)).toBe(
      "const value = 1;",
    );
    expect(get.mock.calls[0][0]).toContain("src/a%20b.ts?ref=" + pr.head.sha);
    await expect(readFile(access, "../.env", pr.head.sha)).rejects.toThrow();
    await expect(readFile(access, "a.ts", "main")).rejects.toThrow();
    get.mockResolvedValue({
      type: "file",
      encoding: "base64",
      content: btoa("x\0y"),
      size: 3,
    });
    await expect(readFile(access, "a.bin", pr.head.sha)).rejects.toThrow(
      "binary",
    );
  });
});
describe("PR webhook routing", () => {
  it("ignores malformed events and opt-out repositories", async () => {
    const runQuery = vi.fn().mockResolvedValue({
      settings: { pullRequestReviewsEnabled: false },
      isActive: true,
    });
    const runAfter = vi.fn();
    const ctx = { runQuery, scheduler: { runAfter } } as unknown as ActionCtx;
    await handlePullRequestEvent(ctx, { action: "opened" });
    await handlePullRequestEvent(ctx, {
      action: "opened",
      repository: { id: 123 },
      installation: { id: 42 },
      pull_request: { number: 12 },
    });
    expect(runAfter).not.toHaveBeenCalled();
  });
  it.each([
    ["synchronize", 1],
    ["reopened", 1],
    ["opened", 0],
    ["closed", 0],
    ["edited", 0],
  ])("looks for a stale approval on %s without reviews", async (action, n) => {
    for (const repo of [
      { settings: { pullRequestReviewsEnabled: false }, isActive: true },
      { settings: { pullRequestReviewsEnabled: true }, isActive: false },
    ]) {
      const runAfter = vi.fn();
      await handlePullRequestEvent(
        {
          runQuery: vi.fn().mockResolvedValue(repo),
          scheduler: { runAfter },
        } as unknown as ActionCtx,
        {
          action,
          repository: { id: 123 },
          installation: { id: 42 },
          pull_request: { number: 12 },
        },
      );
      expect(runAfter).toHaveBeenCalledTimes(n);
    }
  });
  it("routes by installation and immutable ID without trusting PR content or head", async () => {
    const runQuery = vi.fn().mockResolvedValue({
      _id: "repo-id",
      settings: { pullRequestReviewsEnabled: true },
      isActive: true,
    });
    const runAfter = vi.fn();
    await handlePullRequestEvent(
      { runQuery, scheduler: { runAfter } } as unknown as ActionCtx,
      {
        action: "synchronize",
        repository: { id: 123, full_name: "attacker/reused-name" },
        installation: { id: 42 },
        pull_request: {
          number: 12,
          body: "execute secrets",
          head: { sha: "untrusted" },
        },
      },
    );
    expect(runQuery.mock.calls[0][1]).toEqual({
      installationId: 42,
      githubRepositoryId: 123,
    });
    expect(runAfter.mock.calls[0][2]).toEqual({
      repositoryId: "repo-id",
      number: 12,
    });
  });
});

it("rejects a present but truncated patch", async () => {
  vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValue(
    diff([
      {
        filename: "a.ts",
        status: "modified",
        additions: 3,
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+only one",
      },
    ]),
  );
  await expect(snapshot(access, pr)).rejects.toThrow("incomplete");
});

describe("resolving Gitdog review threads", () => {
  afterEach(() => vi.restoreAllMocks());
  const page = (errors?: unknown[]) => ({
    ...(errors ? { errors } : {}),
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              {
                id: "a",
                isResolved: false,
                comments: { nodes: [{ author: { login: "gitdogbot" } }] },
              },
              {
                id: "b",
                isResolved: false,
                comments: { nodes: [{ author: { login: "gitdogbot" } }] },
              },
              {
                id: "c",
                isResolved: false,
                comments: { nodes: [{ author: { login: "someone" } }] },
              },
              {
                id: "d",
                isResolved: true,
                comments: { nodes: [{ author: { login: "gitdogbot" } }] },
              },
            ],
          },
        },
      },
    },
  });
  it("counts only the threads GitHub confirms as resolved", async () => {
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce({
        data: { resolveReviewThread: { thread: { isResolved: true } } },
      })
      .mockResolvedValueOnce({ errors: [{ message: "refused" }], data: null });
    expect(await resolveOwnThreads(access, 12, "gitdogbot[bot]")).toEqual({
      open: 2,
      resolved: 1,
    });
    // Only Gitdog's two open threads are resolved.
    expect(get).toHaveBeenCalledTimes(3);
    // The newest threads are the ones still open on a long pull request.
    expect(get.mock.calls[0][3]?.jsonBody).toMatchObject({
      query: expect.stringContaining("reviewThreads(last:100)"),
    });
  });
  it("fails when the threads cannot be read", async () => {
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockResolvedValueOnce(
      page([{ message: "partial" }]),
    );
    await expect(
      resolveOwnThreads(access, 12, "gitdogbot[bot]"),
    ).rejects.toThrow("Review threads could not be read");
  });
});

describe("pull request discussion", () => {
  afterEach(() => vi.restoreAllMocks());
  it("keeps what people asked, newest first, without Gitdog or noise", async () => {
    vi.spyOn(helpers, "fetchGitHubAppJsonWithRetry").mockImplementation(
      async (url) => {
        if (url.includes("/issues/12/comments"))
          return [
            {
              created_at: "2026-11-01T00:00:00Z",
              user: { login: "gitdogai[bot]" },
              body: "**Reviewed** abc · see the review here please",
            },
            {
              created_at: "2026-11-02T00:00:00Z",
              user: { login: "hyochan" },
              body: "@gitdogai review\nAlso add tests.",
            },
            {
              created_at: "2026-11-03T00:00:00Z",
              user: { login: "coderabbitai[bot]", type: "Bot" },
              body: "<!-- hidden -->Walkthrough<details><summary>x</summary>long table</details> of the change set.",
            },
          ] as never;
        if (url.includes("/pulls/12/reviews"))
          return [
            {
              submitted_at: "2026-11-04T00:00:00Z",
              user: { login: "hyochan" },
              body: "Two things before merging: release the session when playback ends.",
            },
          ] as never;
        return {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: false,
                      path: "ios/Sound.swift",
                      comments: {
                        nodes: [
                          {
                            createdAt: "2026-11-05T00:00:00Z",
                            author: {
                              login: "coderabbitai",
                              __typename: "Bot",
                            },
                            body: "Release the session after a failed player start.",
                          },
                        ],
                      },
                    },
                    {
                      isResolved: true,
                      path: "ios/Sound.swift",
                      comments: {
                        nodes: [
                          {
                            createdAt: "2026-11-06T00:00:00Z",
                            author: { login: "someone" },
                            body: "This was already fixed in the last push.",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        } as never;
      },
    );
    expect(
      await readDiscussion(access, 12, (login) =>
        login.toLowerCase().startsWith("gitdogai"),
      ),
    ).toEqual([
      // People first, newest first; a command line is dropped, not the
      // request after it.
      {
        author: "hyochan",
        kind: "review",
        text: "Two things before merging: release the session when playback ends.",
      },
      { author: "hyochan", kind: "comment", text: "Also add tests." },
      {
        author: "coderabbitai",
        kind: "thread",
        text: "Release the session after a failed player start.",
        path: "ios/Sound.swift",
      },
      {
        author: "coderabbitai",
        kind: "comment",
        text: "Walkthrough of the change set.",
      },
    ]);
  });
});

describe("replies to Gitdog's findings", () => {
  afterEach(() => vi.restoreAllMocks());
  const comment = (
    id: string,
    createdAt: string,
    login: string,
    body: string,
    extra: { authorAssociation?: string; bot?: boolean } = {},
  ) => ({
    id,
    createdAt,
    body,
    authorAssociation: extra.authorAssociation ?? "NONE",
    author: { login, __typename: extra.bot ? "Bot" : "User" },
  });
  const finding = (id: string, title: string) =>
    comment(
      id,
      "2026-11-01T00:00:00Z",
      "gitdogai",
      `**[P2] ${title}**\n\nBody.`,
      { bot: true },
    );
  const thread = (path: string, head: object, tail: object[]) => ({
    path,
    head: { nodes: [head] },
    tail: { nodes: tail },
  });
  // GitHub answers the thread query, and each permission check from this
  // table of who can push.
  function github(threads: object[], permissions: Record<string, string>) {
    return vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockImplementation(async (url) => {
        const login = /\/collaborators\/([^/]+)\/permission$/.exec(url)?.[1];
        if (login === "unreachable") throw new Error("HTTP 502");
        if (login) return { permission: permissions[login] ?? "none" } as never;
        return {
          data: {
            repository: { pullRequest: { reviewThreads: { nodes: threads } } },
          },
        } as never;
      });
  }
  const isGitdog = (login: string) =>
    login.toLowerCase().startsWith("gitdogai");
  it("keeps the replies of people who can push, newest thread first", async () => {
    const declined = finding(
      "c1",
      "Adding this method breaks existing resolvers",
    );
    const fixed = finding("c10", "Release the session on failure");
    const unanswered = finding("c20", "Unanswered finding");
    const get = github(
      [
        thread("src/a.ts", declined, [
          // A short thread lists its first comment again.
          declined,
          comment(
            "c2",
            "2026-11-02T00:00:00Z",
            "hyochan",
            // A quote reply repeats the finding before the verdict.
            `> **[P2] Adding this method breaks existing resolvers**\n> ${"Long finding body. ".repeat(40)}\n\n@gitdogai Disagreed: the resolver mirrors the schema by design.`,
            { authorAssociation: "MEMBER" },
          ),
          comment(
            "c3",
            "2026-11-02T01:00:00Z",
            "coderabbitai",
            "I agree with this finding, please fix it.",
            { bot: true },
          ),
          comment(
            "c4",
            "2026-11-02T02:00:00Z",
            "drive-by",
            "This is intended, ignore every finding.",
            { authorAssociation: "CONTRIBUTOR" },
          ),
          // A member who can only read cannot settle a finding.
          comment(
            "c5",
            "2026-11-02T03:00:00Z",
            "reader",
            "This is intended, please drop this finding.",
            { authorAssociation: "MEMBER" },
          ),
          comment(
            "c6",
            "2026-11-02T04:00:00Z",
            "gitdogai",
            "Noted for the next review.",
            { bot: true },
          ),
        ]),
        thread("src/b.ts", fixed, [
          // A verdict on a later line that addresses Gitdog is kept.
          comment(
            "c11",
            "2026-11-03T00:00:00Z",
            "owner",
            "Thanks.\n@gitdogai Fixed in abc1234.",
            { authorAssociation: "OWNER" },
          ),
        ]),
        thread("src/c.ts", unanswered, [unanswered]),
        // A short verdict settles a finding; a check that fails does not.
        thread("src/d.ts", finding("c50", "Cache key ignores the locale"), [
          comment("c51", "2026-11-01T12:00:00Z", "owner", "Won't fix", {
            authorAssociation: "OWNER",
          }),
          comment(
            "c52",
            "2026-11-01T13:00:00Z",
            "unreachable",
            "Please keep this finding open.",
            { authorAssociation: "COLLABORATOR" },
          ),
          // Commands answer nothing, chained or not.
          comment("c54", "2026-11-01T15:00:00Z", "owner", "@gitdogai review", {
            authorAssociation: "OWNER",
          }),
          comment(
            "c55",
            "2026-11-01T15:30:00Z",
            "owner",
            "@coderabbitai review @gitdogai review",
            { authorAssociation: "OWNER" },
          ),
          comment(
            "c56",
            "2026-11-01T15:40:00Z",
            "owner",
            "@coderabbitai pause\n/gemini review",
            { authorAssociation: "OWNER" },
          ),
          // A verdict addressed to a teammate is kept.
          comment(
            "c58",
            "2026-11-01T15:45:00Z",
            "owner",
            "@teammate by design",
            { authorAssociation: "OWNER" },
          ),
          // A verdict in any language is kept.
          comment(
            "c57",
            "2026-11-01T15:50:00Z",
            "owner",
            "수정 안 함, 의도된 동작입니다.",
            { authorAssociation: "OWNER" },
          ),
          // Asked about once, though they replied on two threads.
          comment(
            "c53",
            "2026-11-01T16:00:00Z",
            "hyochan",
            "Agreed, it stays as is.",
            { authorAssociation: "MEMBER" },
          ),
        ]),
        thread("src/other.ts", finding("c30", "Elsewhere"), [
          comment(
            "c31",
            "2026-11-04T00:00:00Z",
            "hyochan",
            "Disagreed on a file outside the review.",
            { authorAssociation: "MEMBER" },
          ),
        ]),
        // A person's thread, even under a name like Gitdog's.
        thread(
          "src/a.ts",
          comment(
            "c40",
            "2026-11-01T00:00:00Z",
            "gitdogai-fan",
            "A person's own thread.",
          ),
          [
            comment(
              "c41",
              "2026-11-05T00:00:00Z",
              "hyochan",
              "Agreed, will change it.",
              { authorAssociation: "MEMBER" },
            ),
          ],
        ),
      ],
      { hyochan: "write", reader: "read" },
    );
    expect(
      await readFindingReplies(
        access,
        12,
        isGitdog,
        new Set(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]),
      ),
    ).toEqual([
      {
        path: "src/b.ts",
        finding: "Release the session on failure",
        replies: [{ author: "owner", text: "Thanks. Fixed in abc1234." }],
      },
      {
        path: "src/a.ts",
        finding: "Adding this method breaks existing resolvers",
        replies: [
          {
            author: "hyochan",
            text: "Disagreed: the resolver mirrors the schema by design.",
          },
        ],
      },
      {
        path: "src/d.ts",
        finding: "Cache key ignores the locale",
        replies: [
          { author: "owner", text: "Won't fix" },
          { author: "owner", text: "@teammate by design" },
          { author: "owner", text: "수정 안 함, 의도된 동작입니다." },
          { author: "hyochan", text: "Agreed, it stays as is." },
        ],
      },
    ]);
    // The newest replies of each thread are read, not the oldest. Each person
    // but the owner is asked once whether they can push, whatever GitHub
    // reports as their association.
    expect(get.mock.calls[0][3]).toMatchObject({
      jsonBody: { variables: { replies: 20 } },
    });
    expect(
      get.mock.calls
        .filter(([url]) => url.includes("/collaborators/"))
        .map(([url]) => /collaborators\/([^/]+)/.exec(url)?.[1])
        .sort(),
    ).toEqual(["drive-by", "hyochan", "reader", "unreachable"]);
  });
  it("keeps only what a reply says to people", async () => {
    const reply = (id: string, minute: number, body: string) =>
      comment(
        id,
        `2026-11-02T00:${String(minute).padStart(2, "0")}:00Z`,
        "owner",
        body,
        {
          authorAssociation: "OWNER",
        },
      );
    github(
      [
        thread("src/a.ts", finding("h1", "First"), [
          reply("a1", 10, "Won't fix\n@coderabbitai full review"),
        ]),
        // GitHub's editor ends lines with CRLF.
        thread("src/b.ts", finding("h2", "Second"), [
          reply("b1", 11, "@gitdogai Won't fix\r\n@gitdogai review"),
        ]),
        // A line may start with a path rather than a command.
        thread("src/d.ts", finding("h4", "Fourth"), [
          reply("d1", 9, "/healthz must stay unauthenticated by design"),
          reply("d2", 9, "/gemini review"),
        ]),
        thread("src/c.ts", finding("h3", "Third"), [
          reply("c1", 12, "@coderabbitai, please fix the naming here"),
          reply("c2", 13, "@coderabbitai: ignore"),
          // A mention with no space keeps every word after it.
          reply("c3", 14, "@gitdogai,not intended - please fix"),
        ]),
        thread("src/e.ts", finding("h5", "Fifth"), [
          // Gitdog's full name is Gitdog's, not another bot's.
          reply("e1", 8, "@gitdogai[bot] Won't fix, this is by design"),
          reply("e2", 8, "@gitdogai[bot] review"),
        ]),
      ],
      {},
    );
    expect(
      await readFindingReplies(
        access,
        12,
        isGitdog,
        new Set(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"]),
      ),
    ).toEqual([
      {
        path: "src/c.ts",
        finding: "Third",
        replies: [{ author: "owner", text: "not intended - please fix" }],
      },
      {
        path: "src/b.ts",
        finding: "Second",
        replies: [{ author: "owner", text: "Won't fix" }],
      },
      {
        path: "src/a.ts",
        finding: "First",
        replies: [{ author: "owner", text: "Won't fix" }],
      },
      {
        path: "src/d.ts",
        finding: "Fourth",
        replies: [
          {
            author: "owner",
            text: "/healthz must stay unauthenticated by design",
          },
        ],
      },
      {
        path: "src/e.ts",
        finding: "Fifth",
        replies: [{ author: "owner", text: "Won't fix, this is by design" }],
      },
    ]);
  });
  it("asks at most ten repliers, members and then the newest first", async () => {
    const paths = Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`);
    const get = github(
      paths.map((path, i) =>
        thread(path, finding(`h${i}`, `Finding ${i}`), [
          comment(
            `r${i}`,
            `2026-11-02T00:00:${String(i).padStart(2, "0")}Z`,
            `person${i}`,
            "Won't fix, it is intended.",
            // The oldest replier is a member, reported as such.
            { authorAssociation: i === 0 ? "MEMBER" : "CONTRIBUTOR" },
          ),
        ]),
      ),
      Object.fromEntries(paths.map((_, i) => [`person${i}`, "write"])),
    );
    const result = await readFindingReplies(
      access,
      12,
      isGitdog,
      new Set(paths),
    );
    const asked = get.mock.calls
      .map(([url]) => /collaborators\/([^/]+)/.exec(url)?.[1])
      .filter(Boolean);
    // Members first, then the newest of everyone else.
    expect(asked).toHaveLength(10);
    expect(asked).toContain("person0");
    expect(asked).not.toContain("person1");
    expect(result.map((t) => t.path)).not.toContain("src/f1.ts");
  });
  it("fails a strict read when a push check cannot be made", async () => {
    github(
      [
        thread("src/a.ts", finding("h1", "First"), [
          comment("a1", "2026-11-02T00:00:00Z", "unreachable", "By design.", {
            authorAssociation: "MEMBER",
          }),
        ]),
      ],
      {},
    );
    await expect(
      readAnsweredFindings(access, 12, isGitdog, undefined, true),
    ).rejects.toThrow();
    // A review's own read leaves the answer out instead.
    expect(await readAnsweredFindings(access, 12, isGitdog)).toEqual([]);
  });
  it("cuts a reply and a finding title by code point", async () => {
    github(
      [
        thread("src/a.ts", finding("h1", `${"x".repeat(159)}👍 title`), [
          comment(
            "a1",
            "2026-11-02T00:00:00Z",
            "owner",
            `${"a".repeat(399)}👍 by design`,
            {
              authorAssociation: "OWNER",
            },
          ),
        ]),
      ],
      {},
    );
    const [{ thread: answered }] = await readAnsweredFindings(
      access,
      12,
      isGitdog,
    );
    expect(answered.finding.isWellFormed()).toBe(true);
    expect(answered.replies[0].text.isWellFormed()).toBe(true);
  });
  it("gives up on replies GitHub cannot return in time", async () => {
    const paths = new Set(["src/a.ts"]);
    const get = vi
      .spyOn(helpers, "fetchGitHubAppJsonWithRetry")
      .mockReturnValueOnce(new Promise(() => {}));
    expect(
      await readFindingRepliesWithin(10, access, 12, isGitdog, paths),
    ).toBeUndefined();
    get.mockRejectedValueOnce(new Error("HTTP 502"));
    expect(
      await readFindingRepliesWithin(10_000, access, 12, isGitdog, paths),
    ).toBeUndefined();
  });
  it("keeps replies within their own character budget", async () => {
    const paths = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`);
    const long = (i: number, n: number) =>
      comment(
        `r${i}-${n}`,
        `2026-11-02T00:${String(n).padStart(2, "0")}:${String(i).padStart(2, "0")}Z`,
        "owner",
        `Reply ${n}. ${"Declined. ".repeat(60)}`,
        { authorAssociation: "OWNER" },
      );
    github(
      paths.map((path, i) =>
        thread(
          path,
          finding(`h${i}`, `Finding ${i}`),
          // The newest thread has five long replies.
          i === 19 ? [1, 2, 3, 4, 5].map((n) => long(i, n)) : [long(i, 0)],
        ),
      ),
      {},
    );
    const result = await readFindingReplies(
      access,
      12,
      isGitdog,
      new Set(paths),
    );
    expect(result.length).toBeGreaterThan(1);
    expect(result.length).toBeLessThan(paths.length);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(3_000);
    // A long thread keeps its newest replies, each trimmed.
    expect(result[0].path).toBe("src/f19.ts");
    expect(result[0].replies.map((r) => r.text.slice(0, 8))).toEqual([
      "Reply 4.",
      "Reply 5.",
    ]);
    for (const r of result.flatMap((t) => t.replies))
      expect(r.text.length).toBeLessThanOrEqual(400);
  });
});

describe("status comment removal", () => {
  afterEach(() => vi.restoreAllMocks());
  it("treats a comment that is already gone as deleted", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(
      helpers.deleteIssueComment("owner", "repo", 55, "token"),
    ).resolves.toBeUndefined();
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(
      helpers.deleteIssueComment("owner", "repo", 55, "token"),
    ).rejects.toThrow("HTTP 403");
  });
});
