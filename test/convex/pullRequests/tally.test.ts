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
