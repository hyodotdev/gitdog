import { describe, expect, it } from "vitest";

import { shouldReloadAfterPreloadError } from "../../src/utils/preloadRecovery";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

describe("preload error recovery", () => {
  it("reloads once, then lets a repeated failure reach the error page", () => {
    const storage = memoryStorage();
    expect(shouldReloadAfterPreloadError(storage, 1_000_000)).toBe(true);
    expect(shouldReloadAfterPreloadError(storage, 1_005_000)).toBe(false);
    expect(shouldReloadAfterPreloadError(storage, 1_060_000)).toBe(true);
  });

  it("never reloads without working storage", () => {
    expect(shouldReloadAfterPreloadError(null, 1)).toBe(false);
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {},
    };
    expect(shouldReloadAfterPreloadError(throwing, 1)).toBe(false);
  });
});
