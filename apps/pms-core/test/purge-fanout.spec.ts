import { env } from 'cloudflare:test';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PmsEnv } from '../src/env.js';
import { provisionProperty } from '../src/provision.js';
import {
  closeOrgForPurge,
  nextOrgPurgeWorkflowId,
  type PurgeStoreRecord,
} from '../src/purge-certificate.js';
import {
  HaltError,
  PURGE_PROPERTY_CONCURRENCY,
  PurgeWorkflow,
  type PurgeWorkflowParams,
} from '../src/purge-workflow.js';
import {
  createOrg,
  ensurePlatformSchema,
  getOrg,
  getProperty,
  insertProperty,
  listPropertiesForOrg,
  resetPlatformSchemaGate,
  trySetPropertyStatus,
} from '../src/registry.js';
import { orgStub } from './guest-helpers.js';
import { provisionedPropertyStub } from './fixtures.js';

const actor = 'user_owner';
const PROPERTY_COUNT = PURGE_PROPERTY_CONCURRENCY + 4;

function fakeStep(stepNames: string[], beforeStep?: (name: string) => Promise<void>): WorkflowStep {
  return {
    do: async (name: string, ...rest: unknown[]) => {
      stepNames.push(name);
      if (beforeStep) await beforeStep(name);
      return (rest[rest.length - 1] as () => Promise<unknown>)();
    },
    sleep: async () => {},
    sleepUntil: async () => {},
    waitForEvent: async () => {
      throw new Error('unsupported');
    },
  } as unknown as WorkflowStep;
}

function run(
  params: PurgeWorkflowParams,
  stepNames: string[],
  beforeStep?: (name: string) => Promise<void>,
): Promise<void> {
  const receiver = { env: env as PmsEnv } as unknown as PurgeWorkflow;
  const event = {
    payload: params,
    timestamp: new Date(),
    instanceId: `test-fanout-${Date.now()}`,
  } as WorkflowEvent<PurgeWorkflowParams>;
  return PurgeWorkflow.prototype.run.call(receiver, event, fakeStep(stepNames, beforeStep));
}

async function seedOrg(label: string): Promise<{ orgId: string; propertyIds: string[] }> {
  const orgId = `org_${label}_${crypto.randomUUID().slice(0, 8)}`;
  expect(await createOrg(env, orgId, `Fanout ${label}`)).toBe(true);
  const propertyIds: string[] = [];
  for (let i = 0; i < PROPERTY_COUNT; i += 1) {
    const propertyId = `prop_${label}_${i}_${crypto.randomUUID().slice(0, 8)}`;
    if (i === 0) {
      const provisioned = await provisionProperty(env, {
        orgId,
        propertyId,
        name: `Fanout ${i}`,
        jurisdiction: null,
        timeZone: 'UTC',
        currency: 'USD',
        actorUserId: actor,
      });
      expect(provisioned.ok).toBe(true);
    } else {
      // The starter plan caps provisioned hotels; a chain is built straight in the registry.
      await insertProperty(env, {
        propertyId,
        orgId,
        name: `Fanout ${i}`,
        jurisdiction: null,
        timeZone: 'UTC',
      });
    }
    propertyIds.push(propertyId);
  }
  await orgStub(orgId).resetLaneGuardForTest({ quietMs: 60_000 });
  for (const propertyId of propertyIds) {
    const { stub } = await provisionedPropertyStub(propertyId, 'UTC', 'USD', orgId);
    await stub.resetLaneGuardForTest({ quietMs: 60_000 });
  }
  expect((await closeOrgForPurge(env, orgId, { now: () => 0, retentionMs: 1_000 })).ok).toBe(true);
  return { orgId, propertyIds };
}

async function registryOrder(orgId: string): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof listPropertiesForOrg>> = await listPropertiesForOrg(
      env,
      orgId,
      { after, limit: 50 },
    );
    for (const row of page.rows) ids.push(row.propertyId);
    after = page.nextAfter;
  } while (after);
  return ids;
}

describe('org purge fans out over hotels (scaling J3)', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
  });

  it('purges more hotels than the pool limit with unchanged steps and one subject per hotel in registry order', async () => {
    const { orgId, propertyIds } = await seedOrg('fan');
    expect(propertyIds.length).toBeGreaterThan(PURGE_PROPERTY_CONCURRENCY);
    const workflowId = await nextOrgPurgeWorkflowId(env, orgId);
    const stepNames: string[] = [];

    await run(
      { kind: 'org', workflowId, orgId, operatorUserId: actor, started: 0, nowMs: 2_000 },
      stepNames,
    );

    // Step names (and so in-flight workflow replay) are unchanged by the fan-out.
    expect(stepNames).toEqual([
      'retention-gate',
      'close-traffic',
      'shred-keys',
      'purge-property-do-page-0',
      'count-invoice-buyer-snapshots',
      'count-form-c-persons',
      'purge-org-do',
      'purge-r2',
      'purge-pending-command-open',
      'purge-user-org',
      'purge-guest-documents-r2',
      'skip-iceberg',
      'verify',
      'certify',
    ]);

    expect((await getOrg(env, orgId))?.status).toBe('purged');
    for (const propertyId of propertyIds) {
      expect((await getProperty(env, propertyId))?.status).toBe('purged');
    }

    const row = await env.PLATFORM_DB.prepare(
      `SELECT outcome, subject_json, stores_json FROM purge_certificate WHERE workflow_id = ?`,
    )
      .bind(workflowId)
      .first<{ outcome: string; subject_json: string; stores_json: string }>();
    expect(row?.outcome).toBe('certified');
    const subjects = JSON.parse(row!.subject_json) as Array<{ orgId?: string; propertyId?: string }>;
    // Deterministic order: the org, then every hotel in registry listing order, each exactly once.
    expect(subjects).toEqual([
      { orgId },
      ...(await registryOrder(orgId)).map((propertyId) => ({ propertyId })),
    ]);
    expect(new Set(subjects.map((s) => s.propertyId).filter(Boolean))).toEqual(new Set(propertyIds));
    const stores = JSON.parse(row!.stores_json) as PurgeStoreRecord[];
    expect(stores.find((s) => s.store === 'property_do')?.status).toBe('reached');
    expect(stores.every((s) => s.status !== 'pending')).toBe(true);
  });

  it('a hotel that fails the pooled close-traffic gate still halts the purge with a halted certificate', async () => {
    const { orgId, propertyIds } = await seedOrg('hlt');
    const workflowId = await nextOrgPurgeWorkflowId(env, orgId);

    await expect(
      run(
        { kind: 'org', workflowId, orgId, operatorUserId: actor, started: 0, nowMs: 2_000 },
        [],
        async (name) => {
          if (name === 'close-traffic') {
            expect(await trySetPropertyStatus(env, propertyIds[5]!, 'purging')).toEqual({ ok: true });
          }
        },
      ),
    ).rejects.toThrow(HaltError);

    const row = await env.PLATFORM_DB.prepare(
      `SELECT outcome, halt_reason FROM purge_certificate WHERE workflow_id = ?`,
    )
      .bind(workflowId)
      .first<{ outcome: string; halt_reason: string }>();
    expect(row?.outcome).toBe('halted');
    expect(row?.halt_reason).toBe('tenant_not_active');
  });
});
