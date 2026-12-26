import { describe, expect, it } from "vitest";
import {
  addGroup,
  createTally,
  sha256Base64,
} from "../../../convex/pullRequests/tally";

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
  it("keeps what fits one review group, the most important first", async () => {
    const tally = createTally(undefined);
    const files = [
      file("a.ts", 25_000),
      file("b.ts", 25_000),
      file("c.ts", 5_000),
    ];
    await addGroup(tally, files, result(["c.ts", "b.ts", "a.ts"]), new Set());
    expect([...tally.leftoverPaths]).toEqual(["c.ts", "b.ts"]);
  });

  it("continues declined files only when another model can review them", async () => {
    const files = [file("a.ts", 100), file("b.ts", 100)];
    const without = createTally(undefined);
    await addGroup(without, files, result(["a.ts"], ["b.ts"]), new Set());
    expect([...without.leftoverPaths]).toEqual(["a.ts"]);
    expect([...without.refusedPaths]).toEqual(["b.ts"]);
    const fallback = createTally(undefined);
    await addGroup(
      fallback,
      files,
      result(["a.ts"], ["b.ts"]),
      new Set(),
      true,
    );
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

  const ownKey = () => sha256Base64("a.ts");

  it("leaves out a file its own group reviewed earlier", async () => {
    const tally = createTally(undefined);
    tally.fileKeys.add(await ownKey());
    await addGroup(tally, own.files, own.result, new Set());
    // A later batch starts from saved lists, which are cut to a limit.
    tally.filesRead.clear();
    await addGroup(tally, other.files, other.result, new Set());
    expect([...tally.excludedPaths]).toEqual(["AGENTS.md"]);
    expect(tally.uncoveredFiles).toBe(0);
  });

  it("leaves out a file of a later page once its own group reviews it", async () => {
    const tally = createTally(undefined);
    await addGroup(tally, other.files, other.result, new Set());
    tally.fileKeys.add(await ownKey());
    await addGroup(tally, own.files, own.result, new Set());
    expect([...tally.excludedPaths]).toEqual(["AGENTS.md"]);
    expect(tally.uncoveredFiles).toBe(0);
  });

  it("keeps a file its own group could not review", async () => {
    const tally = createTally(undefined);
    tally.fileKeys.add(await ownKey());
    await addGroup(tally, own.files, result(["a.ts"]), new Set());
    await addGroup(tally, other.files, other.result, new Set());
    expect([...tally.excludedPaths]).toEqual(["a.ts", "AGENTS.md"]);
    expect(tally.uncoveredFiles).toBe(1);
  });
});
