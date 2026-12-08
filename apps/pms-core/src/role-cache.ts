/**
 * Per-isolate role cache (scaling O1, spec 2026-12-08-registry-cache-read-replicas-design.md §5).
 *
 * The rule it serves (§2): a read may act on a role that is up to 60 seconds old; a write always
 * asks the OrgDO. `requirePermission` uses this only for read-intent requests.
 *
 * - The value is the effective role. `ROLE_GRANTS` is applied to it on every read, so one entry
 *   serves every permission.
 * - Only allowed results are stored. `not_member`, `forbidden` and `scope_mismatch` are never
 *   cached, so a new grant works at once.
 * - An entry at or past the TTL is a miss, never "stale but usable".
 * - Same size cap and eviction as the registry cache (`createBoundedTtlMap`).
 * - `invalidateRoleCache` only reaches this isolate. It is a courtesy; the guarantee is the TTL.
 */
import type { OrgRole } from '@hospai/contracts';

import { createBoundedTtlMap } from './registry-cache.js';

export const ROLE_CACHE_TTL_MS = 60_000;
export const ROLE_CACHE_MAX_ENTRIES = 2_000;

type Clock = () => number;

const roles = createBoundedTtlMap<OrgRole>(ROLE_CACHE_MAX_ENTRIES);
let clock: Clock = Date.now;

export const roleCacheKey = (orgId: string, userId: string, propertyId: string | null): string =>
  `${orgId}:${userId}:${propertyId ?? 'org'}`;

export function getCachedRole(key: string): OrgRole | undefined {
  return roles.get(key, clock(), ROLE_CACHE_TTL_MS);
}

export function setCachedRole(key: string, role: OrgRole): void {
  roles.set(key, role, clock());
}

export function deleteCachedRole(key: string): void {
  roles.delete(key);
}

/** Drop cached roles in this isolate: one user of an org, or every user of it. */
export function invalidateRoleCache(ids: { orgId: string; userId?: string }): void {
  const prefix = ids.userId ? `${ids.orgId}:${ids.userId}:` : `${ids.orgId}:`;
  roles.deleteWhere((key) => key.startsWith(prefix));
}

export function roleCacheSizeForTest(): number {
  return roles.size;
}

export function roleCacheKeysForTest(): string[] {
  return roles.keys();
}

/** Test-only: replace the clock (`null` restores `Date.now`). */
export function __setRoleCacheClockForTest(now: Clock | null): void {
  clock = now ?? Date.now;
}

/** Test-only: empty the cache and restore the clock. */
export function resetRoleCacheForTest(): void {
  roles.clear();
  clock = Date.now;
}
