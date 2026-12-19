import { describe, expect, it } from "vitest";
import {
  lessonContent,
  lessonKey,
  lessonKeyRange,
  lessonMatches,
  lessonSource,
} from "../../../convex/pullRequests/lessons";

const thread = (...texts: string[]) => ({
  path: "specs/client/src/generated/types.dart",
  finding: "Adding this method breaks existing resolvers",
  replies: texts.map((text) => ({ author: "owner", text })),
});

describe("lessons from answered findings", () => {
  it("keeps the newest answer when the answers do not all fit", () => {
    const content = lessonContent(
      thread(
        `This is intentional: ${"a".repeat(380)}`,
        `Also by design because ${"b".repeat(300)}`,
        "Actually you're right, this is a real bug; deferring to #123.",
      ),
    );
    expect(content.length).toBeLessThanOrEqual(900);
    expect(content).toContain("Actually you're right");
    expect(content).not.toContain("This is intentional");
  });
  it("keeps the end of the newest answer under a long path", () => {
    const content = lessonContent({
      ...thread(`${"x".repeat(420)} so this is intended.`),
      path: `${"deep/".repeat(80)}file.ts`,
    });
    expect(content.length).toBeLessThanOrEqual(900);
    expect(content.endsWith("so this is intended.")).toBe(true);
  });
  it("never stores half of an emoji", () => {
    const content = lessonContent({
      ...thread(`${"a".repeat(700)}👍 by design`),
      path: `src/${"👍".repeat(300)}.ts`,
    });
    expect(content.isWellFormed()).toBe(true);
    expect(content.endsWith("by design")).toBe(true);
  });
  it("stores the file on its own line within the lesson's size", () => {
    const content = lessonContent(thread("Won't fix", "x".repeat(2_000)));
    expect(
      content.startsWith("File: specs/client/src/generated/types.dart\n"),
    ).toBe(true);
    expect(content).toContain(
      'Gitdog reported: "Adding this method breaks existing resolvers"',
    );
    expect(content.length).toBeLessThanOrEqual(900);
    expect(lessonSource("owner/repo", 12)).toBe("github-review:owner/repo#12");
  });
  it("matches a lesson to its exact file only", () => {
    const lesson = lessonContent({
      ...thread("Won't fix"),
      path: "docs/My Guide.md",
    });
    expect(lessonMatches(lesson, ["docs/My Guide.md"])).toBe(true);
    expect(lessonMatches(lesson, ["other/My Guide.md"])).toBe(false);
    expect(lessonMatches("Unrelated learning", ["docs/My Guide.md"])).toBe(
      false,
    );
  });
  it("keys a lesson by file and finding, within its file's range", () => {
    const within = (key: string, [from, to]: [string, string]) =>
      key >= from && key < to;
    // Any finding text, emoji included, stays in its file's range.
    expect(
      within(
        lessonKey("src/a.ts", "🔒 Token logged"),
        lessonKeyRange("src/a.ts"),
      ),
    ).toBe(true);
    expect(
      within(lessonKey("src/a.ts", "Unchecked"), lessonKeyRange("src/a.t")),
    ).toBe(false);
    expect(
      within(lessonKey("src/a.tsx", "Unchecked"), lessonKeyRange("src/a.ts")),
    ).toBe(false);
  });
});
