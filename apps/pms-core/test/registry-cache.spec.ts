/**
 * Scaling P1 + P2 (spec 2026-12-08-registry-cache-read-replicas-design.md): the registry cache, the
 * tiers, the D1 Sessions fallback and the conditional /me write.
 */
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import type { PmsEnv } from '../src/env.js';
import { provisionProperty } from '../src/provision.js';
import {
  assertTenantActive,
  ensurePlatformSchema,
  getOrg,
  getProperty,
  resetPlatformSchemaGate,
  trySetOrgStatus,
} from '../src/registry.js';
import {
  __setRegistryCacheClockForTest,
  REGISTRY_CACHE_MAX_ENTRIES,
  REGISTRY_CACHE_TTL_MS,
  readThroughRegistryCache,
  registryCacheKeysForTest,
  registryCacheSizeForTest,
  resetRegistryCacheForTest,
} from '../src/registry-cache.js';
import { closeOrgForPurge } from '../src/purge-certificate.js';
import { HaltError, PurgeWorkflow, type PurgeWorkflowParams } from '../src/purge-workflow.js';
import { nextOrgPurgeWorkflowId } from '../src/purge-certificate.js';
import {
  __setUserOrgRefreshClockForTest,
  resetUserOrgRefreshMemoForTest,
  USER_ORG_REFRESH_MS,
} from '../src/user-org-index.js';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';

const REGISTRY_SQL = /FROM (org|property) WHERE (org_id|property_id) = \?/;

type Spy = {
  /** Registry statements (org / property row reads) prepared on the binding or on a session. */
  registry: string[];
  /** Every statement prepared. */
  all: string[];
  /** Arguments of every `withSession` call. */
  sessions: Array<string | undefined>;
};

/** Wraps PLATFORM_DB so the test can count statements; the wrapper is passed to `worker.fetch`. */
function spyEnv(opts: { withSession?: boolean; failOn?: RegExp } = {}): { env: PmsEnv; spy: Spy } {
  const spy: Spy = { registry: [], all: [], sessions: [] };
  const real = env.PLATFORM_DB;
  const record = (query: string) => {
    if (opts.failOn?.test(query)) throw new Error('simulated D1 failure');
    spy.all.push(query);
    if (REGISTRY_SQL.test(query)) spy.registry.push(query);
  };
  const db: Record<string, unknown> = {
    prepare: (query: string) => {
      record(query);
      return real.prepare(query);
    },
    batch: (statements: D1PreparedStatement[]) => real.batch(statements),
    exec: (query: string) => real.exec(query),
  };
  if (opts.withSession !== false) {
    db.withSession = (constraint?: string) => {
      spy.sessions.push(constraint);
      const session = real.withSession(constraint as never);
      return {
        prepare: (query: string) => {
          record(query);
          return session.prepare(query);
        },
        batch: (statements: D1PreparedStatement[]) => session.batch(statements),
        getBookmark: () => session.getBookmark(),
      };
    };
  }
  return { env: { ...env, PLATFORM_DB: db as unknown as D1Database } as PmsEnv, spy };
}

const OWNER = 'user_regcache_owner';
const headers = { 'content-type': 'application/json', 'x-dev-actor': OWNER };

async function provision(
  ids: { orgId?: string; propertyId?: string } = {},
): Promise<{ orgId: string; propertyId: string }> {
  const orgId = ids.orgId ?? `org_regcache_${crypto.randomUUID()}`;
  const propertyId = ids.propertyId ?? `prop_regcache_${crypto.randomUUID()}`;
  const org = await worker.fetch(
    new Request('http://localhost/v1/orgs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ orgId, name: 'Registry Cache' }),
    }),
    env,
  );
  expect(org.status).toBe(201);
  const prop = await worker.fetch(
    new Request(`http://localhost/v1/orgs/${encodeURIComponent(orgId)}/properties`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ propertyId, name: 'Cache Hotel', timeZone: 'UTC', currency: 'USD' }),
    }),
    env,
  );
  expect(prop.status).toBe(201);
  return { orgId, propertyId };
}

function getRooms(e: PmsEnv, propertyId: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/rooms`, { headers }),
    e,
  );
}

function addRoomType(e: PmsEnv, propertyId: string, code: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/room-types`, {
      method: 'POST',
      headers,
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

function cancelOrg(e: PmsEnv, orgId: string, action: 'close' | 'reopen'): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/orgs/${encodeURIComponent(orgId)}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action }),
    }),
    e,
  );
}

function getMe(e: PmsEnv, propertyId: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/me`, { headers }),
    e,
  );
}

/** Stands in for a status change written by another isolate: raw SQL, no local invalidation. */
async function sqlSetClosing(orgId: string): Promise<void> {
  await env.PLATFORM_DB.prepare(
    `UPDATE org SET status = 'closing', closing_at = ?, purge_not_before = ? WHERE org_id = ?`,
  )
    .bind(1_000, 2_000, orgId)
    .run();
}

beforeEach(async () => {
  resetRegistryCacheForTest();
  resetUserOrgRefreshMemoForTest();
  resetPlatformSchemaGate();
  await ensurePlatformSchema(env.PLATFORM_DB);
});

afterEach(() => {
  __setRegistryCacheClockForTest(null);
  __setUserOrgRefreshClockForTest(null);
  resetRegistryCacheForTest();
});

describe('registry cache: statement counts and the write gate (spec §6.1, §6.2)', () => {
  it('1. a warm property GET issues 0 registry statements; a write issues exactly 1 (the org row)', async () => {
    const { propertyId } = await provision();
    const { env: spied, spy } = spyEnv();

    expect((await getRooms(spied, propertyId)).status).toBe(200);
    spy.registry.length = 0;
    expect((await getRooms(spied, propertyId)).status).toBe(200);
    expect(spy.registry).toEqual([]);

    spy.registry.length = 0;
    expect((await addRoomType(spied, propertyId, 'A1')).status).toBe(201);
    expect(spy.registry).toHaveLength(1);
    expect(spy.registry[0]).toMatch(/FROM org WHERE/);
  });

  it('2. a write sees a suspension that skipped invalidation; a read still works; org cancel succeeds', async () => {
    const { orgId, propertyId } = await provision();
    expect((await getRooms(env, propertyId)).status).toBe(200);
    expect((await addRoomType(env, propertyId, 'B1')).status).toBe(201);

    // Direct SQL: stands in for a suspension written by another isolate (no local invalidation).
    await env.PLATFORM_DB.prepare(`UPDATE org SET status = 'suspended' WHERE org_id = ?`).bind(orgId).run();
    expect((await getOrg(env, orgId))!.status).toBe('suspended');

    expect((await getRooms(env, propertyId)).status).toBe(200);
    const blocked = await addRoomType(env, propertyId, 'B2');
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: 'tenant_suspended' });
    expect((await cancelOrg(env, orgId, 'close')).status).toBe(200);
  });
});

describe('registry cache: closing, invalidation, misses (spec §6.3 to §6.5)', () => {
  it('3. closing is refused on writes at once and seen by reads only after the TTL', async () => {
    const { orgId, propertyId } = await provision();
    let now = 1_800_000_000_000;
    __setRegistryCacheClockForTest(() => now);
    expect((await getRooms(env, propertyId)).status).toBe(200);

    await sqlSetClosing(orgId);

    const write = await addRoomType(env, propertyId, 'C1');
    expect(write.status).toBe(404);
    expect((await getRooms(env, propertyId)).status).toBe(200);

    now += REGISTRY_CACHE_TTL_MS - 1;
    expect((await getRooms(env, propertyId)).status).toBe(200);
    now += 1;
    expect((await getRooms(env, propertyId)).status).toBe(404);
  });

  it('4. org cancel through the HTTP route invalidates this isolate: the next read is 404 at once', async () => {
    const { orgId, propertyId } = await provision();
    __setRegistryCacheClockForTest(() => 1_800_000_000_000);
    expect((await getRooms(env, propertyId)).status).toBe(200);

    expect((await cancelOrg(env, orgId, 'close')).status).toBe(200);
    expect((await getRooms(env, propertyId)).status).toBe(404);

    expect((await cancelOrg(env, orgId, 'reopen')).status).toBe(200);
    expect((await getRooms(env, propertyId)).status).toBe(200);
  });

  it('4b. the status writers invalidate: closeOrgForPurge, trySetOrgStatus', async () => {
    const { orgId } = await provision();
    expect((await getOrg(env, orgId, { tier: 'cached' }))!.status).toBe('active');
    expect((await closeOrgForPurge(env, orgId, { now: () => 1_000, retentionMs: 1_000 })).ok).toBe(true);
    expect((await getOrg(env, orgId, { tier: 'cached' }))!.status).toBe('closing');
    expect((await trySetOrgStatus(env, orgId, 'active')).ok).toBe(true);
    expect((await getOrg(env, orgId, { tier: 'cached' }))!.status).toBe('active');
  });

  it('5. a miss is never cached: an unknown property is 404, then 200 once it is provisioned', async () => {
    const orgId = `org_regcache_${crypto.randomUUID()}`;
    const propertyId = `prop_regcache_${crypto.randomUUID()}`;
    expect((await getRooms(env, propertyId)).status).toBe(404);
    expect(registryCacheKeysForTest()).not.toContain(`property:${propertyId}`);
    await provision({ orgId, propertyId });
    expect((await getRooms(env, propertyId)).status).toBe(200);
  });
});

describe('registry cache: purge reads the primary (spec §6.6)', () => {
  it('6. the close-traffic gate sees closing although this isolate cached active', async () => {
    const { orgId, propertyId } = await provision();
    __setRegistryCacheClockForTest(() => 1_800_000_000_000);
    expect((await getRooms(env, propertyId)).status).toBe(200);
    expect(registryCacheKeysForTest()).toContain(`org:${orgId}`);

    await sqlSetClosing(orgId);
    // The cache still says active.
    expect((await getOrg(env, orgId, { tier: 'cached' }))!.status).toBe('active');

    const params: PurgeWorkflowParams = {
      kind: 'org',
      workflowId: await nextOrgPurgeWorkflowId(env, orgId),
      orgId,
      operatorUserId: OWNER,
      started: 0,
      nowMs: 3_000,
    };
    const stop = new Error('stop_after_close_traffic');
    const steps: string[] = [];
    const step = {
      do: async (name: string, ...rest: unknown[]) => {
        if (name === 'shred-keys') throw stop;
        steps.push(name);
        return (rest[rest.length - 1] as () => Promise<unknown>)();
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async () => {
        throw new Error('unsupported');
      },
    } as unknown as WorkflowStep;
    const receiver = { env } as unknown as PurgeWorkflow;
    const event = { payload: params, timestamp: new Date(), instanceId: 'regcache-purge' } as WorkflowEvent<PurgeWorkflowParams>;

    // Reaching shred-keys means close-traffic passed. A cached `active` would halt it first.
    await expect(PurgeWorkflow.prototype.run.call(receiver, event, step)).rejects.toBe(stop);
    expect(steps).toEqual(['retention-gate', 'close-traffic']);
    expect(HaltError).toBeDefined();
    expect((await getOrg(env, orgId))!.status).toBe('purging');
  });
});

describe('registry cache: size cap, shared misses, sessions (spec §6.7, §6.8)', () => {
  it('7a. the cap holds and the oldest entry is evicted', async () => {
    for (let i = 0; i <= REGISTRY_CACHE_MAX_ENTRIES; i += 1) {
      await readThroughRegistryCache(`org:cap_${i}`, async () => ({ orgId: `cap_${i}` }));
    }
    expect(registryCacheSizeForTest()).toBe(REGISTRY_CACHE_MAX_ENTRIES);
    expect(registryCacheKeysForTest()).not.toContain('org:cap_0');
    expect(registryCacheKeysForTest()).toContain(`org:cap_${REGISTRY_CACHE_MAX_ENTRIES}`);
  });

  it('7b. a hit moves the entry to the newest position', async () => {
    for (let i = 0; i < REGISTRY_CACHE_MAX_ENTRIES; i += 1) {
      await readThroughRegistryCache(`org:hit_${i}`, async () => ({ orgId: `hit_${i}` }));
    }
    await readThroughRegistryCache('org:hit_0', async () => {
      throw new Error('hit_0 must be served from memory');
    });
    await readThroughRegistryCache('org:hit_new', async () => ({ orgId: 'hit_new' }));
    expect(registryCacheKeysForTest()).toContain('org:hit_0');
    expect(registryCacheKeysForTest()).not.toContain('org:hit_1');
  });

  it('7c. ten concurrent cold reads of one key issue one statement', async () => {
    const { orgId } = await provision();
    resetRegistryCacheForTest();
    const { env: spied, spy } = spyEnv();
    const rows = await Promise.all(Array.from({ length: 10 }, () => getOrg(spied, orgId, { tier: 'cached' })));
    expect(rows.every((r) => r?.orgId === orgId)).toBe(true);
    expect(spy.registry).toHaveLength(1);
  });

  it('7d. a rejected read is not kept: the next call reads again', async () => {
    let calls = 0;
    const read = async () => {
      calls += 1;
      if (calls === 1) throw new Error('replica down');
      return { orgId: 'retry' };
    };
    await expect(readThroughRegistryCache('org:retry', read)).rejects.toThrow('replica down');
    expect(await readThroughRegistryCache('org:retry', read)).toEqual({ orgId: 'retry' });
    expect(calls).toBe(2);
  });

  it('7e. an invalidation during an in-flight read stops that read from being stored', async () => {
    const { invalidateRegistry } = await import('../src/registry-cache.js');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const pending = readThroughRegistryCache('org:race', async () => {
      await gate;
      return { orgId: 'race', status: 'active' };
    });
    invalidateRegistry({ orgId: 'race' });
    release();
    await pending;
    expect(registryCacheKeysForTest()).not.toContain('org:race');
  });

  it('8. current reads use a first-unconstrained session when the binding has one, else the plain binding', async () => {
    const { orgId, propertyId } = await provision();

    const withSession = spyEnv();
    expect((await getOrg(withSession.env, orgId, { tier: 'current' }))!.orgId).toBe(orgId);
    expect((await getProperty(withSession.env, propertyId, { tier: 'current' }))!.propertyId).toBe(propertyId);
    expect(withSession.spy.sessions).toEqual(['first-unconstrained', 'first-unconstrained']);
    expect(withSession.spy.registry).toHaveLength(2);

    const without = spyEnv({ withSession: false });
    expect((await getOrg(without.env, orgId, { tier: 'current' }))!.orgId).toBe(orgId);
    expect(without.spy.sessions).toEqual([]);
    expect(without.spy.registry).toHaveLength(1);
  });

  it('8b. primary call sites never open a session', async () => {
    const { orgId, propertyId } = await provision();
    const { env: spied, spy } = spyEnv();
    await getOrg(spied, orgId);
    await getProperty(spied, propertyId);
    expect((await assertTenantActive(spied, { propertyId, orgId })).ok).toBe(true);
    expect((await trySetOrgStatus(spied, orgId, 'active')).ok).toBe(true);
    // A new org: the Starter plan holds one property, so a second one in `orgId` would be refused.
    const provisioned = await provisionProperty(spied, {
      orgId: `org_regcache_${crypto.randomUUID()}`,
      propertyId: `prop_regcache_${crypto.randomUUID()}`,
      name: 'Second',
      jurisdiction: null,
      timeZone: 'UTC',
      currency: 'USD',
      actorUserId: OWNER,
    });
    expect(provisioned.ok).toBe(true);
    expect(spy.sessions).toEqual([]);
    expect(spy.registry.length).toBeGreaterThan(0);
  });
});

describe('/me writes user_org only when needed (spec §6.9)', () => {
  const countWrites = (spy: Spy) => spy.all.filter((q) => /INSERT INTO user_org/.test(q)).length;
  const countReads = (spy: Spy) => spy.all.filter((q) => /SELECT updated_at FROM user_org/.test(q)).length;
  const deleteRow = (orgId: string) =>
    env.PLATFORM_DB.prepare(`DELETE FROM user_org WHERE user_id = ? AND org_id = ?`).bind(OWNER, orgId).run();

  it('9a. two calls with a missing row make one write', async () => {
    const { orgId, propertyId } = await provision();
    await deleteRow(orgId);
    const { env: spied, spy } = spyEnv();
    expect((await getMe(spied, propertyId)).status).toBe(200);
    expect((await getMe(spied, propertyId)).status).toBe(200);
    expect(countWrites(spy)).toBe(1);
    expect(countReads(spy)).toBe(1);
  });

  it('9b. a fresh row and a cleared memo: one read, no write', async () => {
    const { propertyId } = await provision();
    resetUserOrgRefreshMemoForTest();
    const { env: spied, spy } = spyEnv();
    expect((await getMe(spied, propertyId)).status).toBe(200);
    expect(countReads(spy)).toBe(1);
    expect(countWrites(spy)).toBe(0);
  });

  it('9c. 25 hours on, the row is refreshed once', async () => {
    const { propertyId } = await provision();
    const { env: spied, spy } = spyEnv();
    expect((await getMe(spied, propertyId)).status).toBe(200);
    expect(countWrites(spy)).toBe(0);
    __setUserOrgRefreshClockForTest(() => Date.now() + USER_ORG_REFRESH_MS + 60 * 60 * 1000);
    expect((await getMe(spied, propertyId)).status).toBe(200);
    expect((await getMe(spied, propertyId)).status).toBe(200);
    expect(countWrites(spy)).toBe(1);
  });

  it('9d. a D1 failure on user_org still returns 200', async () => {
    const { propertyId } = await provision();
    resetUserOrgRefreshMemoForTest();
    const { env: spied } = spyEnv({ failOn: /user_org/ });
    expect((await getMe(spied, propertyId)).status).toBe(200);
  });
});
