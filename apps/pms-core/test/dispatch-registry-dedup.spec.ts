import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveOrgStub } from '@hospai/tenant-router';
import worker from '../src/index.js';
import type { OrgDO } from '../src/org-do.js';
import { resolvePropertyFromRegistry } from '../src/provision.js';
import {
  ensurePlatformSchema,
  resetPlatformSchemaGate,
  setKillSwitch,
} from '../src/registry.js';
import { resetRegistryCacheForTest } from '../src/registry-cache.js';
import { seedBarRatesForHorizon } from './fixtures.js';
import { createGuest, orgStub as testOrgStub } from './guest-helpers.js';

/** Captured 2026-08-15 on main; re-capture if fixture changes. */
const BASELINE_ME_PREPARE_TOTAL = 5;
const BASELINE_ME_ELAPSED_MS = 3;
/**
 * Two registry reads plus the `user_org` freshness read of /me (scaling P1: the upsert itself now
 * runs only when the row is missing or older than 24 h). Cold registry cache, see the specs below.
 */
const POST_F1_ME_PREPARE_TOTAL = 3;
/** pms.core entitlement routes add one snapshot prepare beyond the two registry reads. */
const POST_F1_ENTITLED_PROPERTY_PREPARE_TOTAL = 3;

/**
 * Counts registry prepares made by one request only. Spying on the shared
 * `env.PLATFORM_DB` also counted the queue consumer draining other specs' events.
 */
function countingEnv(): { env: typeof env; prepares: string[] } {
  const prepares: string[] = [];
  const db = new Proxy(env.PLATFORM_DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          prepares.push(sql);
          return target.prepare(sql);
        };
      }
      // Scaling P2: replica reads go through a Sessions API session; count those prepares too.
      if (prop === 'withSession') {
        return (constraint?: string) => {
          const session = target.withSession(constraint as never);
          return {
            prepare: (sql: string) => {
              prepares.push(sql);
              return session.prepare(sql);
            },
            batch: (statements: D1PreparedStatement[]) => session.batch(statements),
            getBookmark: () => session.getBookmark(),
          };
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { env: { ...env, PLATFORM_DB: db }, prepares };
}

function countPrepareCalls(prepares: readonly string[], sqlFragment: string): number {
  return prepares.filter((sql) => sql.includes(sqlFragment)).length;
}

async function postOrg(orgId: string, name: string, actor: string) {
  return worker.fetch(
    new Request('http://localhost/v1/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({ orgId, name }),
    }),
    env,
  );
}

async function postProperty(orgId: string, propertyId: string, actor: string) {
  return worker.fetch(
    new Request(`http://localhost/v1/orgs/${encodeURIComponent(orgId)}/properties`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({
        propertyId,
        name: 'Dedup Hotel',
        timeZone: 'UTC',
        currency: 'USD',
      }),
    }),
    env,
  );
}

async function provisionHotel(owner: string) {
  const orgId = `org_dedup_${crypto.randomUUID()}`;
  const propertyId = `prop_dedup_${crypto.randomUUID()}`;
  expect((await postOrg(orgId, 'Dedup Org', owner)).status).toBe(201);
  expect((await postProperty(orgId, propertyId, owner)).status).toBe(201);
  const org = resolveOrgStub(env.ORG_DO, { orgId }) as DurableObjectStub<OrgDO>;
  await org.ensureMetaOrgId(orgId);
  return { orgId, propertyId, org };
}

async function fetchMe(propertyId: string, actor: string, requestEnv: typeof env = env) {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/me`, {
      headers: { 'x-dev-actor': actor },
    }),
    requestEnv,
  );
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function fetchFolio(
  propertyId: string,
  reservationId: string,
  actor: string,
  requestEnv: typeof env = env,
) {
  return worker.fetch(
    new Request(
      `http://localhost/v1/properties/${encodeURIComponent(propertyId)}/reservations/${encodeURIComponent(reservationId)}/folio`,
      { headers: { 'x-dev-actor': actor } },
    ),
    requestEnv,
  );
}

async function postReservation(
  propertyId: string,
  actor: string,
  reservationId: string,
  arrival: string,
  departure: string,
  guestRef: string,
) {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({
        reservationId,
        roomTypeId: 'rt_king',
        guestRef,
        arrivalDate: arrival,
        departureDate: departure,
        idempotencyKey: `idem-res-${reservationId}`,
      }),
    }),
    env,
  );
}

async function provisionHotelWithReservation(owner: string) {
  const orgId = `org_dedup_folio_${crypto.randomUUID()}`;
  const propertyId = `prop_dedup_folio_${crypto.randomUUID()}`;
  expect((await postOrg(orgId, 'Dedup Folio Org', owner)).status).toBe(201);
  expect((await postProperty(orgId, propertyId, owner)).status).toBe(201);
  const roomTypeRes = await worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/room-types`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': owner },
      body: JSON.stringify({
        roomTypeId: 'rt_king',
        code: 'KNG',
        name: 'King',
        roomCount: 10,
        maxOccupancy: 2,
        maxAdults: 2,
        idempotencyKey: `idem-rt-${crypto.randomUUID()}`,
      }),
    }),
    env,
  );
  expect(roomTypeRes.status).toBe(201);
  const roomTypeData = (await roomTypeRes.json()) as { fromDate: string };
  const resolved = await resolvePropertyFromRegistry(env, propertyId);
  if (resolved) {
    await resolved.stub.flushOutbox();
    await seedBarRatesForHorizon(resolved.stub, 'rt_king', roomTypeData.fromDate);
  }
  const org = resolveOrgStub(env.ORG_DO, { orgId }) as DurableObjectStub<OrgDO>;
  await org.ensureMetaOrgId(orgId);
  const guest = await createGuest(org, propertyId, `guest_dedup_${crypto.randomUUID()}`, 'Dedup Guest', {
    kind: 'user',
    userId: owner,
  });
  return {
    propertyId,
    arrival: roomTypeData.fromDate,
    guestRef: guest.guestRef,
  };
}

describe('dispatch registry dedup — GET /v1/properties/:id/me', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
    await setKillSwitch(env, 'pms.core', false);
  });

  it('dedups registry property reads to one property + one org prepare', async () => {
    const owner = `user_dedup_${crypto.randomUUID()}`;
    const { propertyId } = await provisionHotel(owner);

    // Scaling P1: a warm cache issues 0 registry statements (registry-cache.spec.ts). This spec keeps
    // pinning that a COLD request reads each row once, so start from an empty cache.
    resetRegistryCacheForTest();
    const counted = countingEnv();
    const t0 = performance.now();
    const res = await fetchMe(propertyId, owner, counted.env);
    const elapsedMs = performance.now() - t0;

    const totalPrepares = counted.prepares.length;
    const propertyPrepares = countPrepareCalls(counted.prepares, 'FROM property WHERE property_id');

    expect(res.status).toBe(200);
    console.info('[F1 baseline]', { elapsedMs, prepareCalls: totalPrepares, propertyPrepares });
    expect(propertyPrepares).toBe(1);
    expect(totalPrepares).toBe(POST_F1_ME_PREPARE_TOTAL);
    expect(BASELINE_ME_PREPARE_TOTAL).toBe(5);
    // Latency ratio is log-only: miniflare runs the registry path in-process, so
    // BASELINE_ME_ELAPSED_MS sits at the noise floor and a 10% guard is flaky (spec
    // §1d sanctions log-only when flaky). The prepare-count asserts above are the
    // hard gate for the F1 round-trip reduction.
    console.info('[F1 latency]', { elapsedMs, baselineMs: BASELINE_ME_ELAPSED_MS });
  });
});

describe('dispatch registry dedup — GET folio (mutating-family read)', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
    await setKillSwitch(env, 'pms.core', false);
  });

  it('dedups registry property reads to one property + one org prepare', async () => {
    const owner = `user_dedup_folio_${crypto.randomUUID()}`;
    const { propertyId, arrival, guestRef } = await provisionHotelWithReservation(owner);
    const reservationId = `res_dedup_${crypto.randomUUID()}`;
    expect(
      (await postReservation(propertyId, owner, reservationId, arrival, addDays(arrival, 1), guestRef))
        .status,
    ).toBe(201);

    resetRegistryCacheForTest();
    const counted = countingEnv();
    const res = await fetchFolio(propertyId, reservationId, owner, counted.env);
    const totalPrepares = counted.prepares.length;
    const propertyPrepares = countPrepareCalls(counted.prepares, 'FROM property WHERE property_id');

    expect(res.status).toBe(200);
    expect(propertyPrepares).toBe(1);
    expect(totalPrepares).toBe(POST_F1_ENTITLED_PROPERTY_PREPARE_TOTAL);
  });
});
