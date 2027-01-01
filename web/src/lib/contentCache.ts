/** Deep equality for JSON-shaped values. */
export function isSameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keys = Object.keys(objA);
  if (keys.length !== Object.keys(objB).length) return false;
  return keys.every((key) => Object.hasOwn(objB, key) && isSameContent(objA[key], objB[key]));
}

/** Returns the previous value while the content is equal, so memos survive fresh copies of the same data. */
export function createContentKeeper<T>(): (next: T) => T {
  let kept: T;
  return (next) => {
    if (!isSameContent(kept, next)) kept = next;
    return kept;
  };
}

/**
 * Derives one result per item and reuses it while the item content and `context` identity are unchanged.
 * Only the items of the latest call are retained. An unchanged list returns the previous array.
 */
export function createDerivedList<Item, Context, Result>(
  keyOf: (item: Item) => string,
  derive: (item: Item, context: Context) => Result,
): (items: readonly Item[], context: Context) => Result[] {
  let lastContext: Context;
  let cache = new Map<string, { item: Item; result: Result }>();
  let lastResults: Result[] = [];
  return (items, context) => {
    const reusable = Object.is(context, lastContext) ? cache : null;
    const nextCache: typeof cache = new Map();
    const results = items.map((item) => {
      const key = keyOf(item);
      const hit = reusable?.get(key);
      const entry =
        hit && isSameContent(hit.item, item) ? hit : { item, result: derive(item, context) };
      nextCache.set(key, entry);
      return entry.result;
    });
    lastContext = context;
    cache = nextCache;
    if (
      results.length !== lastResults.length ||
      results.some((result, i) => result !== lastResults[i])
    ) {
      lastResults = results;
    }
    return lastResults;
  };
}
