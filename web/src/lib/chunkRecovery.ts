const RELOADED_KEY = 'polydash-chunk-reload';

/**
 * True at most once until a chunk loads again, and only when the live page no longer references
 * this tab's entry script (a newer build was deployed, so our chunks are gone). Without working
 * sessionStorage a reload loop could not be ruled out, so the answer is then always false.
 */
export function claimReloadForNewBuild(entrySrc: string | null, liveIndexHtml: string): boolean {
  if (!entrySrc || liveIndexHtml.includes(entrySrc)) return false;
  try {
    if (sessionStorage.getItem(RELOADED_KEY)) return false;
    sessionStorage.setItem(RELOADED_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

export function markChunkLoaded(): void {
  try {
    sessionStorage.removeItem(RELOADED_KEY);
  } catch {
    // storage blocked: claimReloadForNewBuild never grants a reload either
  }
}
