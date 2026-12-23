function seenPendingCountKey(userId: string) {
  return `gitdog:lastSeenPendingCount:${userId}`;
}

export function readSeenPendingCount(userId: string | undefined): number {
  if (!userId) return 0;
  try {
    const stored = parseInt(
      localStorage.getItem(seenPendingCountKey(userId)) ?? "",
      10,
    );
    return Number.isFinite(stored) ? stored : 0;
  } catch {
    return 0;
  }
}

export function writeSeenPendingCount(userId: string, count: number) {
  try {
    localStorage.setItem(seenPendingCountKey(userId), String(count));
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
}

/**
 * Handled approvals lower the dismissed count, so later ones are shown again.
 * A filtered total says nothing about the approvals it leaves out.
 */
export function currentSeenPendingCount(
  seen: number,
  total: number | undefined,
  isFiltered: boolean,
): number {
  return total === undefined || isFiltered ? seen : Math.min(seen, total);
}
