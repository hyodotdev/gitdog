import { describe, expect, it } from "vitest";
import { currentSeenPendingCount } from "../../src/utils/seenPendingCount";

describe("currentSeenPendingCount", () => {
  it("shows new approvals after the dismissed ones were handled", () => {
    const afterHandling = currentSeenPendingCount(3, 0, false);
    const total = 2;
    expect(total > currentSeenPendingCount(afterHandling, total, false)).toBe(
      true,
    );
  });

  it("stays dismissed while the total has not grown", () => {
    expect(currentSeenPendingCount(3, 3, false)).toBe(3);
  });

  it("ignores filtered and loading totals", () => {
    expect(currentSeenPendingCount(3, 1, true)).toBe(3);
    expect(currentSeenPendingCount(3, undefined, false)).toBe(3);
  });
});
