/**
 * Scaling O1 (spec 2026-12-08-registry-cache-read-replicas-design.md §5): the per-isolate role
 * cache in `requirePermission`. Reads may act on a role up to 60 s old; writes always ask OrgDO.
 */
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveOrgStub } from '@hospai/tenant-router';
import worker from '../src/index.js';
import type { PmsEnv } from '../src/env.js';
import type { OrgDO } from '../src/org-do.js';
import { requirePermission } from '../src/auth.js';
import { ensurePlatformSchema, resetPlatformSchemaGate } from '../src/registry.js';
import { resetRegistryCacheForTest } from '../src/registry-cache.js';
import {
  __setRoleCacheClockForTest,
  invalidateRoleCache,
  resetRoleCacheForTest,
  ROLE_CACHE_MAX_ENTRIES,
  ROLE_CACHE_TTL_MS,
  roleCacheKey,
  roleCacheKeysForTest,
  roleCacheSizeForTest,
  setCachedRole,
} from '../src/role-cache.js';

const OWNER = 'user_rolecache_owner';

const hdr = (actor: string) => ({ 'content-type': 'application/json', 'x-dev-actor': actor });

/** Wraps ORG_DO so the test can count `assertPermission` RPCs; the wrapper is passed to `worker.fetch`. */
function spyEnv(): { env: PmsEnv; calls: Array<{ userId: string; permission: string }> } {
  const calls: Array<{ userId: string; permission: string }> = [];
  const ns = env.ORG_DO;
  const wrapped = new Proxy(ns, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== 'get') return typeof value === 'function' ? (value as Function).bind(target) : value;
      return (id: DurableObjectId, opts?: DurableObjectNamespaceGetDurableObjectOptions) => {
        const stub = target.get(id, opts) as unknown as Record<string, unknown>;
        return new Proxy(stub, {
          get(stubTarget, stubProp) {
            if (stubProp === 'assertPermission') {
              return (input: { userId: string; permission: string }) => {
                calls.push({ userId: input.userId, permission: input.permission });
                return (stubTarget.assertPermission as (i: unknown) => unknown)(input);
              };
            }
            return stubTarget[stubProp as string];
          },
        });
      };
    },
  });
  return { env: { ...env, ORG_DO: wrapped as unknown as PmsEnv['ORG_DO'] } as PmsEnv, calls };
}

async function provision(): Promise<{ orgId: string; propertyId: string }> {
  const orgId = `org_rolecache_${crypto.randomUUID()}`;
  const propertyId = `prop_rolecache_${crypto.randomUUID()}`;
  const org = await worker.fetch(
    new Request('http://localhost/v1/orgs', {
      method: 'POST',
      headers: hdr(OWNER),
      body: JSON.stringify({ orgId, name: 'Role Cache' }),
    }),
    env,
  );
  expect(org.status).toBe(201);
  const prop = await worker.fetch(
    new Request(`http://localhost/v1/orgs/${encodeURIComponent(orgId)}/properties`, {
      method: 'POST',
      headers: hdr(OWNER),
      body: JSON.stringify({ propertyId, name: 'Cache Hotel', timeZone: 'UTC', currency: 'USD' }),
    }),
    env,
  );
  expect(prop.status).toBe(201);
  return { orgId, propertyId };
}

const orgStub = (orgId: string) => resolveOrgStub(env.ORG_DO, { orgId }) as DurableObjectStub<OrgDO>;

/** GET needing `housekeeping:read` (owner, admin, staff). */
function getRooms(e: PmsEnv, propertyId: string, actor: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/rooms`, { headers: hdr(actor) }),
    e,
  );
}

/** GET needing `staff:read` (owner, admin; not staff). */
function getPropertyMembers(e: PmsEnv, propertyId: string, actor: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/members`, {
      headers: hdr(actor),
    }),
    e,
  );
}

/** POST needing `inventory:write` (owner, admin; not staff). */
function addRoomType(e: PmsEnv, propertyId: string, actor: string, code: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/room-types`, {
      method: 'POST',
      headers: hdr(actor),
      body: JSON.stringify({
        roomTypeId: `rt_${code}_${crypto.randomUUID().slice(0, 8)}`,
        code,
        name: code,
        roomCount: 1,
        maxOccupancy: 2,
        maxAdults: 2,
        idempotencyKey: crypto.randomUUID(),
      }),
    }),
    e,
  );
}

beforeEach(async () => {
  resetRoleCacheForTest();
  resetRegistryCacheForTest();
  resetPlatformSchemaGate();
  await ensurePlatformSchema(env.PLATFORM_DB);
});

afterEach(() => {
  resetRoleCacheForTest();
});

describe('role cache (spec §5)', () => {
  it('1. a warm GET by the same member makes 0 assertPermission calls to OrgDO', async () => {
    const { propertyId } = await provision();
    const { env: spied, calls } = spyEnv();

    expect((await getRooms(spied, propertyId, OWNER)).status).toBe(200);
    expect(calls).toHaveLength(1);
    calls.length = 0;
    expect((await getRooms(spied, propertyId, OWNER)).status).toBe(200);
    expect(calls).toEqual([]);
  });

  it('2. a write always calls OrgDO; a removal that skipped invalidation shows on reads only after the TTL', async () => {
    const { orgId, propertyId } = await provision();
    const user = 'user_rolecache_admin_2';
    await orgStub(orgId).ensureMember(user, 'admin');
    let now = 1_800_000_000_000;
    __setRoleCacheClockForTest(() => now);

    const { env: spied, calls } = spyEnv();
    expect((await getRooms(spied, propertyId, user)).status).toBe(200);
    expect((await addRoomType(spied, propertyId, user, 'A1')).status).toBe(201);

    // Direct OrgDO call, no Worker invalidation: stands in for a removal made by another isolate.
    expect((await orgStub(orgId).removeOrgMember({ kind: 'user', userId: OWNER }, user)).ok).toBe(true);

    calls.length = 0;
    expect((await getRooms(spied, propertyId, user)).status).toBe(200);
    expect(calls).toEqual([]);
    const write = await addRoomType(spied, propertyId, user, 'A2');
    expect(write.status).toBe(404);
    expect(await write.json()).toEqual({ error: 'not_found' });
    expect(calls.length).toBeGreaterThan(0);

    // The refused write dropped this isolate's entry, so even a read asks OrgDO now. Re-warm with a
    // fresh entry to pin the TTL edge on its own.
    setCachedRole(roleCacheKey(orgId, user, propertyId), 'admin');
    now += ROLE_CACHE_TTL_MS - 1;
    expect((await getRooms(spied, propertyId, user)).status).toBe(200);
    now += 1;
    expect((await getRooms(spied, propertyId, user)).status).toBe(404);
  });

  it('2b. a lowered role: reads keep working within the TTL, writes get 403 at once', async () => {
    const { orgId, propertyId } = await provision();
    const user = 'user_rolecache_admin_2b';
    await orgStub(orgId).ensureMember(user, 'admin');
    expect((await getRooms(env, propertyId, user)).status).toBe(200);
    expect((await addRoomType(env, propertyId, user, 'B1')).status).toBe(201);

    const lowered = await orgStub(orgId).setOrgMember(
      { kind: 'user', userId: OWNER },
      { targetUserId: user, role: 'staff', mode: 'update' },
    );
    expect(lowered.ok).toBe(true);

    expect((await getRooms(env, propertyId, user)).status).toBe(200);
    const write = await addRoomType(env, propertyId, user, 'B2');
    expect(write.status).toBe(403);
    expect(await write.json()).toEqual({ error: 'forbidden', permission: 'inventory:write' });
  });

  it('3. denials are never cached: a non-member GET is 404, a grant works at once', async () => {
    const { orgId, propertyId } = await provision();
    const user = 'user_rolecache_late_member';
    __setRoleCacheClockForTest(() => 1_800_000_000_000);
    const before = await getRooms(env, propertyId, user);
    expect(before.status).toBe(404);
    expect(roleCacheKeysForTest()).not.toContain(roleCacheKey(orgId, user, propertyId));

    await orgStub(orgId).ensureMember(user, 'staff');
    expect((await getRooms(env, propertyId, user)).status).toBe(200);
  });

  it('4. a cached role still enforces the permission: staff warmed on rooms is refused staff:read', async () => {
    const { orgId, propertyId } = await provision();
    const user = 'user_rolecache_staff_4';
    await orgStub(orgId).ensureMember(user, 'staff');
    const { env: spied, calls } = spyEnv();
    expect((await getRooms(spied, propertyId, user)).status).toBe(200);
    calls.length = 0;

    const denied = await getPropertyMembers(spied, propertyId, user);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'forbidden', permission: 'staff:read' });
    expect(calls).toEqual([]); // answered from the cached role, no OrgDO call
    // Nothing wider was stored: the owner still reads it.
    expect((await getPropertyMembers(spied, propertyId, OWNER)).status).toBe(200);
  });

  it('5. scope is checked before the cache and a mismatch is never cached', async () => {
    const { orgId, propertyId } = await provision();
    setCachedRole(roleCacheKey(orgId, OWNER, propertyId), 'owner');
    setCachedRole(roleCacheKey(orgId, OWNER, null), 'owner');
    const size = roleCacheSizeForTest();
    const { env: spied, calls } = spyEnv();

    const orgPermOnProperty = await requirePermission(spied, orgId, propertyId, OWNER, 'org:manage', 'read');
    expect(orgPermOnProperty!.status).toBe(403);
    expect(await orgPermOnProperty!.json()).toEqual({ error: 'forbidden', permission: 'org:manage' });

    const propPermOnOrg = await requirePermission(spied, orgId, null, OWNER, 'housekeeping:read', 'read');
    expect(propPermOnOrg!.status).toBe(403);
    expect(await propPermOnOrg!.json()).toEqual({ error: 'forbidden', permission: 'housekeeping:read' });

    // Same answer on the write path, and neither path touched OrgDO or the cache.
    expect((await requirePermission(spied, orgId, propertyId, OWNER, 'org:manage', 'write'))!.status).toBe(403);
    expect(calls).toEqual([]);
    expect(roleCacheSizeForTest()).toBe(size);
  });

  it('6. removing a member through the Worker route refuses that member at once in this isolate', async () => {
    const { orgId, propertyId } = await provision();
    const user = 'user_rolecache_removed_6';
    await orgStub(orgId).ensureMember(user, 'staff');
    expect((await getRooms(env, propertyId, user)).status).toBe(200);
    expect(roleCacheKeysForTest()).toContain(roleCacheKey(orgId, user, propertyId));

    const del = await worker.fetch(
      new Request(`http://localhost/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(user)}`, {
        method: 'DELETE',
        headers: hdr(OWNER),
      }),
      env,
    );
    expect(del.status).toBe(200);
    expect(roleCacheKeysForTest()).not.toContain(roleCacheKey(orgId, user, propertyId));
    expect((await getRooms(env, propertyId, user)).status).toBe(404);
  });

  it('7. cap and eviction reuse the shared map; invalidation by org and by user', () => {
    for (let i = 0; i < ROLE_CACHE_MAX_ENTRIES + 1; i += 1) {
      setCachedRole(roleCacheKey('org_cap', `user_${i}`, 'prop_cap'), 'staff');
    }
    expect(roleCacheSizeForTest()).toBe(ROLE_CACHE_MAX_ENTRIES);
    expect(roleCacheKeysForTest()).not.toContain(roleCacheKey('org_cap', 'user_0', 'prop_cap'));
    expect(roleCacheKeysForTest()).toContain(roleCacheKey('org_cap', 'user_1', 'prop_cap'));

    invalidateRoleCache({ orgId: 'org_cap', userId: 'user_1' });
    expect(roleCacheKeysForTest()).not.toContain(roleCacheKey('org_cap', 'user_1', 'prop_cap'));
    expect(roleCacheSizeForTest()).toBe(ROLE_CACHE_MAX_ENTRIES - 1);
    invalidateRoleCache({ orgId: 'org_cap' });
    expect(roleCacheSizeForTest()).toBe(0);
  });
});
