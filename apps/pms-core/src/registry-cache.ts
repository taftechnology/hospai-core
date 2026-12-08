/**
 * Per-isolate registry cache (scaling P1, spec 2026-12-08-registry-cache-read-replicas-design.md §3.2).
 *
 * The rule it serves: a read may act on tenant status that is up to 60 seconds old; a write always
 * checks current state. This module only holds rows. The callers in `registry.ts` decide which tier
 * a request reads from, and a write-intent gate never reads its org row from here.
 *
 * - Only rows that exist are cached. A miss is never stored, so a property created a moment ago
 *   resolves on the next request.
 * - An entry at or past the TTL is a miss, never "stale but usable".
 * - Memory is bounded: a `Map` in insertion order, a hit re-inserts, an insert over the cap evicts
 *   the oldest entry.
 * - Concurrent misses for one key share one read. A rejected read is not kept.
 * - `invalidateRegistry` only reaches this isolate. It is a courtesy; the guarantee is the TTL.
 */

export const REGISTRY_CACHE_TTL_MS = 60_000;
export const REGISTRY_CACHE_MAX_ENTRIES = 2_000;

type Clock = () => number;

export type BoundedTtlMap<V> = {
  /** The value when it is younger than `ttlMs`; a hit moves the entry to the newest position. */
  get(key: string, now: number, ttlMs: number): V | undefined;
  set(key: string, value: V, now: number): void;
  delete(key: string): void;
  deleteWhere(match: (key: string, value: V) => boolean): void;
  clear(): void;
  readonly size: number;
  keys(): string[];
};

/** A size-capped map with per-entry timestamps. Shared by the registry cache and the `/me` memo. */
export function createBoundedTtlMap<V>(maxEntries: number): BoundedTtlMap<V> {
  const entries = new Map<string, { value: V; at: number }>();
  return {
    get(key, now, ttlMs) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now - entry.at >= ttlMs) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, now) {
      entries.delete(key);
      entries.set(key, { value, at: now });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    delete(key) {
      entries.delete(key);
    },
    deleteWhere(match) {
      for (const [key, entry] of entries) {
        if (match(key, entry.value)) entries.delete(key);
      }
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
    keys() {
      return [...entries.keys()];
    },
  };
}

const rows = createBoundedTtlMap<unknown>(REGISTRY_CACHE_MAX_ENTRIES);
const inflight = new Map<string, Promise<unknown>>();
let clock: Clock = Date.now;
/** Bumped by every invalidation; a read that began before one must not store its (older) row. */
let invalidations = 0;

export const propertyCacheKey = (propertyId: string): string => `property:${propertyId}`;
export const orgCacheKey = (orgId: string): string => `org:${orgId}`;

/**
 * Return the cached row for `key`, or run `read` once (shared by concurrent callers) and cache a
 * row that exists. A `null` result is returned but never stored.
 */
export async function readThroughRegistryCache<T extends object>(
  key: string,
  read: () => Promise<T | null>,
): Promise<T | null> {
  const hit = rows.get(key, clock(), REGISTRY_CACHE_TTL_MS);
  if (hit !== undefined) return hit as T;
  const pending = inflight.get(key);
  if (pending) return (await pending) as T | null;
  const epoch = invalidations;
  const started = (async () => {
    const row = await read();
    if (row && epoch === invalidations) rows.set(key, row, clock());
    return row;
  })();
  inflight.set(key, started);
  try {
    return await started;
  } finally {
    // Dropped on success and on failure alike, so a rejected read is never kept.
    if (inflight.get(key) === started) inflight.delete(key);
  }
}

/** Drop cached rows in this isolate. Call after the write that changed them has committed. */
export function invalidateRegistry(ids: { orgId?: string; propertyId?: string }): void {
  invalidations += 1;
  if (ids.propertyId) {
    rows.delete(propertyCacheKey(ids.propertyId));
    inflight.delete(propertyCacheKey(ids.propertyId));
  }
  if (ids.orgId) {
    rows.delete(orgCacheKey(ids.orgId));
    inflight.delete(orgCacheKey(ids.orgId));
    // The property rows of that org carry no status the gate trusts, but drop them too so a
    // purge or reopen is seen at once by this isolate.
    rows.deleteWhere((key, value) => key.startsWith('property:') && (value as { orgId?: string }).orgId === ids.orgId);
  }
}

export function registryCacheSizeForTest(): number {
  return rows.size;
}

export function registryCacheKeysForTest(): string[] {
  return rows.keys();
}

/** Test-only: replace the clock (`null` restores `Date.now`). */
export function __setRegistryCacheClockForTest(now: Clock | null): void {
  clock = now ?? Date.now;
}

/** Test-only: empty the cache and forget in-flight reads. Same precedent as `resetPlatformSchemaGate`. */
export function resetRegistryCacheForTest(): void {
  rows.clear();
  inflight.clear();
  invalidations += 1;
  clock = Date.now;
}
