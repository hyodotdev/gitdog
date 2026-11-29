const PRELOAD_RELOAD_KEY = "gitdog:preload-reload-at";
const PRELOAD_RELOAD_COOLDOWN_MS = 30_000;

type ReloadStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * After a deploy, a tab opened earlier still points at chunk files that no
 * longer exist. Reload once to pick up the new build; a second failure soon
 * after is a real outage, so let it reach the error page instead of looping.
 */
export function shouldReloadAfterPreloadError(
  storage: ReloadStorage | null,
  now: number,
): boolean {
  if (!storage) return false;
  try {
    const last = Number(storage.getItem(PRELOAD_RELOAD_KEY));
    if (Number.isFinite(last) && now - last < PRELOAD_RELOAD_COOLDOWN_MS) {
      return false;
    }
    storage.setItem(PRELOAD_RELOAD_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

export function installPreloadRecovery(): void {
  window.addEventListener("vite:preloadError", (event) => {
    let storage: ReloadStorage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // Storage can be unavailable in privacy-restricted browser contexts.
    }
    if (!shouldReloadAfterPreloadError(storage, Date.now())) return;
    event.preventDefault();
    window.location.reload();
  });
}
