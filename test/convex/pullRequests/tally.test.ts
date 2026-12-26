import { describe, expect, it } from "vitest";
import { addGroup, createTally } from "../../../convex/pullRequests/tally";

const file = (filename: string, chars: number) => ({
  filename,
  status: "modified",
  additions: 1,
  deletions: 0,
  patch: `@@ -0,0 +1 @@\n+${"x".repeat(chars)}`,
});
const result = (leftoverPaths: string[], declinedPaths: string[] = []) => ({
  findings: [],
  reads: [],
  excludedPaths: [...leftoverPaths, ...declinedPaths],
  openRequests: [],
  unreadablePaths: [],
  leftoverPaths,
  declinedPaths,
});

describe("files left for the continuation", () => {
  it("keeps what fits one review group, the most important first", () => {
    const tally = createTally(undefined);
    const files = [
      file("a.ts", 25_000),
      file("b.ts", 25_000),
      file("c.ts", 5_000),
    ];
    addGroup(tally, files, result(["c.ts", "b.ts", "a.ts"]), new Set());
    expect([...tally.leftoverPaths]).toEqual(["c.ts", "b.ts"]);
  });

  it("continues declined files only when another model can review them", () => {
    const files = [file("a.ts", 100), file("b.ts", 100)];
    const without = createTally(undefined);
    addGroup(without, files, result(["a.ts"], ["b.ts"]), new Set());
    expect([...without.leftoverPaths]).toEqual(["a.ts"]);
    expect([...without.refusedPaths]).toEqual(["b.ts"]);
    const fallback = createTally(undefined);
    addGroup(fallback, files, result(["a.ts"], ["b.ts"]), new Set(), true);
    expect([...fallback.leftoverPaths]).toEqual(["a.ts", "b.ts"]);
  });
});

describe("files without complete coverage", () => {
  const read = (path: string) => ({
    path,
    ref: "head" as const,
    content: "x",
  });
  const own = {
    files: [file("a.ts", 100)],
    result: { ...result([]), reads: [read("a.ts")] },
  };
  // Reviews b.ts and could not load a.ts as context.
  const other = {
    files: [file("b.ts", 100)],
    result: {
      ...result([]),
      reads: [read("b.ts")],
      excludedPaths: ["a.ts", "AGENTS.md"],
    },
  };

  it.each([
    ["before", [own, other]],
    ["after", [other, own]],
  ])("leaves out a file its own group reviewed %s", (_order, groups) => {
    const tally = createTally(undefined);
    for (const group of groups)
      addGroup(tally, group.files, group.result, new Set());
    expect([...tally.excludedPaths]).toEqual(["AGENTS.md"]);
    expect(tally.uncoveredFiles).toBe(0);
  });

  it("keeps a file its own group could not review", () => {
    const tally = createTally(undefined);
    // Another group read a.ts as context, which is not a review of it.
    addGroup(
      tally,
      other.files,
      { ...result([]), reads: [read("a.ts"), read("b.ts")] },
      new Set(),
    );
    addGroup(tally, own.files, result(["a.ts"]), new Set());
    expect([...tally.excludedPaths]).toEqual(["a.ts"]);
    expect(tally.uncoveredFiles).toBe(1);
  });
});
