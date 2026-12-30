/**
 * Returns the in-memory reference mirror synchronously.
 * Re-renders whenever loadCached() updates the mirror (after any network sync).
 * Zero async wait — no SQLite read on render path.
 */
import { useEffect, useReducer } from 'react';
import { getCachedReference, subscribeReference, type CachedReference } from '../sync/reference';

export function useReference(): CachedReference {
  const [, forceUpdate] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const unsub = subscribeReference(forceUpdate);
    return unsub;
  }, []);
  return getCachedReference();
}
