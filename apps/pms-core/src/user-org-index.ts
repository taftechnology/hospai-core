/**
 * R4.4 discovery index (platform D1 `user_org`): which orgs to look in for a user.
 *
 * Ids only. It is never used to authorize anything: `GET /v1/me/tenants` re-checks every org it
 * names against that org's OrgDO. A stale or missing row is therefore harmless, which is why every
 * write here is best effort: it runs after the OrgDO write has committed, never inside a
 * `transactionSync`, and a D1 failure logs `user_org.index_write_failed` (ids only) without
 * failing the request.
 */
import { logWarn } from '@hospai/observability';
import type { PmsEnv } from './env.js';
import { ensurePlatformSchema, platformReadSession } from './registry.js';
import { createBoundedTtlMap, REGISTRY_CACHE_MAX_ENTRIES } from './registry-cache.js';

/** Orgs read per user; over the cap the most recently updated win. */
export const USER_ORG_LIST_CAP = 20;

const INDEX_WRITE_FAILED = 'user_org.index_write_failed';

function warnIndexWrite(userId: string, orgId: string): void {
  logWarn({ moduleId: 'pms.core', userId, orgId }, { msg: INDEX_WRITE_FAILED });
}

/**
 * `GET /v1/properties/:id/me` refreshes a row at most this often (scaling P1, spec 2026-12-08 §3.3).
 * `updated_at` only orders `listUserOrgs` (most recently used first), so once a day keeps that
 * order meaningful.
 */
export const USER_ORG_REFRESH_MS = 24 * 60 * 60 * 1000;

/** Per-isolate memo of `userId:orgId` to the last confirmed write; same cap and eviction as the registry cache. */
const refreshMemo = createBoundedTtlMap<true>(REGISTRY_CACHE_MAX_ENTRIES);
let refreshClock: () => number = Date.now;

/** Test-only: replace the `/me` refresh clock (`null` restores `Date.now`). */
export function __setUserOrgRefreshClockForTest(now: (() => number) | null): void {
  refreshClock = now ?? Date.now;
}

/** Test-only: forget which pairs this isolate has refreshed. */
export function resetUserOrgRefreshMemoForTest(): void {
  refreshMemo.clear();
}

/**
 * Back-fill / refresh for `/me`. Writes only when the row is missing or older than
 * {@link USER_ORG_REFRESH_MS}; a memo makes the common call cost no D1 statement and the next one
 * a single replica read. Best effort: never throws, never fails `/me`. Other callers (membership
 * grants, provisioning, ops) keep {@link indexUserOrg}, which always writes.
 */
export async function refreshUserOrgIndexForMe(env: PmsEnv, userId: string, orgId: string): Promise<void> {
  const now = refreshClock();
  const key = `${userId}:${orgId}`;
  if (refreshMemo.get(key, now, USER_ORG_REFRESH_MS) !== undefined) return;
  try {
    await ensurePlatformSchema(env.PLATFORM_DB);
    const row = await platformReadSession(env)
      .prepare(`SELECT updated_at FROM user_org WHERE user_id = ? AND org_id = ?`)
      .bind(userId, orgId)
      .first<{ updated_at: number }>();
    if (!row || now - Number(row.updated_at) >= USER_ORG_REFRESH_MS) {
      await env.PLATFORM_DB.prepare(
        `INSERT INTO user_org (user_id, org_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id, org_id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
        .bind(userId, orgId, now)
        .run();
    }
    refreshMemo.set(key, true, now);
  } catch {
    warnIndexWrite(userId, orgId);
  }
}

/** Upsert `(userId, orgId)`. Never throws. */
export async function indexUserOrg(env: PmsEnv, userId: string, orgId: string): Promise<void> {
  try {
    await ensurePlatformSchema(env.PLATFORM_DB);
    await env.PLATFORM_DB.prepare(
      `INSERT INTO user_org (user_id, org_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id, org_id) DO UPDATE SET updated_at = excluded.updated_at`,
    )
      .bind(userId, orgId, Date.now())
      .run();
  } catch {
    warnIndexWrite(userId, orgId);
  }
}

/**
 * Delete `(userId, orgId)` only when the OrgDO reports no remaining membership (org `member` row
 * or any `property_member` grant). `hasAnyMembership` is the OrgDO's answer; if it cannot be
 * read the row stays (a stale row is harmless). Never throws.
 */
export async function unindexUserOrgIfNoMembership(
  env: PmsEnv,
  userId: string,
  orgId: string,
  hasAnyMembership: () => Promise<boolean>,
): Promise<void> {
  try {
    if (await hasAnyMembership()) return;
    await ensurePlatformSchema(env.PLATFORM_DB);
    await env.PLATFORM_DB.prepare(`DELETE FROM user_org WHERE user_id = ? AND org_id = ?`)
      .bind(userId, orgId)
      .run();
  } catch {
    warnIndexWrite(userId, orgId);
  }
}

/** Orgs the index lists for a user: at most {@link USER_ORG_LIST_CAP}, newest update first. */
export async function listIndexedOrgIds(env: PmsEnv, userId: string): Promise<string[]> {
  await ensurePlatformSchema(env.PLATFORM_DB);
  const res = await env.PLATFORM_DB.prepare(
    `SELECT org_id FROM user_org WHERE user_id = ? ORDER BY updated_at DESC, org_id LIMIT ?`,
  )
    .bind(userId, USER_ORG_LIST_CAP)
    .all<{ org_id: string }>();
  return (res.results ?? []).map((r) => r.org_id);
}

/** Org purge: remove every index row for the org. Returns the number of rows deleted. */
export async function deleteUserOrgRowsForOrg(env: PmsEnv, orgId: string): Promise<number> {
  await ensurePlatformSchema(env.PLATFORM_DB);
  const res = await env.PLATFORM_DB.prepare(`DELETE FROM user_org WHERE org_id = ?`)
    .bind(orgId)
    .run();
  return Number(res.meta?.changes ?? 0);
}
