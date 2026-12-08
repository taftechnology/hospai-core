import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { locationHintFromTimeZone } from '@hospai/tenant-router';
import worker from '../src/index.js';
import { provisionProperty } from '../src/provision.js';
import { ensurePlatformSchema, resetPlatformSchemaGate } from '../src/registry.js';
import { withEnv } from './ops-helpers.js';

type Get = { name: string; opts: unknown };

/** A namespace that records every `get` (with its options) and then delegates. */
function spy<T extends Rpc.DurableObjectBranded | undefined>(
  ns: DurableObjectNamespace<T>,
): { gets: Get[]; ns: DurableObjectNamespace<T> } {
  const gets: Get[] = [];
  const wrapped = new Proxy(ns, {
    get(target, prop) {
      if (prop === 'get') {
        return (id: DurableObjectId, opts?: unknown) => {
          gets.push({ name: id.name ?? '', opts });
          return target.get(id, opts as never);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { gets, ns: wrapped };
}

async function bootstrapOrg(orgId: string, actor: string) {
  const res = await worker.fetch(
    new Request('http://localhost/v1/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({ orgId, name: 'Hint Org' }),
    }),
    env,
  );
  expect(res.status).toBe(201);
}

describe('property provisioning places the org objects by the property time zone (scaling audit O2)', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
  });

  it.each(['Asia/Kolkata', 'Europe/Berlin'])('%s: OrgDO and OrgEntitlementDO get the hint', async (timeZone) => {
    const orgId = `org_hint_${crypto.randomUUID().slice(0, 8)}`;
    await bootstrapOrg(orgId, 'user_hint');
    const org = spy(env.ORG_DO);
    const ent = spy(env.ORG_ENTITLEMENT_DO);
    const res = await provisionProperty(withEnv({ ORG_DO: org.ns, ORG_ENTITLEMENT_DO: ent.ns }), {
      orgId,
      propertyId: `prop_hint_${crypto.randomUUID().slice(0, 8)}`,
      name: 'Hint Hotel',
      jurisdiction: null,
      timeZone,
      currency: 'INR',
      actorUserId: 'user_hint',
    });
    expect(res.ok).toBe(true);
    const hint = locationHintFromTimeZone(timeZone);
    expect(ent.gets.length).toBeGreaterThan(0);
    expect(org.gets.length).toBeGreaterThan(0);
    for (const g of [...org.gets, ...ent.gets]) {
      expect(g.name).toBe(orgId);
      expect(g.opts).toEqual({ locationHint: hint });
    }
  });

  it('a re-provision of an existing property still passes the hint (a no-op on an existing object)', async () => {
    const orgId = `org_hint_${crypto.randomUUID().slice(0, 8)}`;
    const propertyId = `prop_hint_${crypto.randomUUID().slice(0, 8)}`;
    await bootstrapOrg(orgId, 'user_hint');
    const input = {
      orgId,
      propertyId,
      name: 'Hint Hotel',
      jurisdiction: null,
      timeZone: 'Asia/Kolkata',
      currency: 'INR',
      actorUserId: 'user_hint',
    };
    expect((await provisionProperty(env, input)).ok).toBe(true);
    const org = spy(env.ORG_DO);
    expect((await provisionProperty(withEnv({ ORG_DO: org.ns }), input)).ok).toBe(true);
    for (const g of org.gets) expect(g.opts).toEqual({ locationHint: locationHintFromTimeZone('Asia/Kolkata') });
  });
});
