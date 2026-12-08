import { env, runInDurableObject } from 'cloudflare:test';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import type { OpsHealthWorkflowParams, PmsEnv } from '../src/env.js';
import { insertPendingOpen } from '../src/night-audit-census.js';
import {
  mergeOpsHealthPages,
  OPS_HEALTH_SLOT_MS,
  opsHealthInstanceId,
  readOpsHealthPage,
  reconcileOpsHealth,
  runOpsHealthSweep,
  startOpsHealthSweep,
  type OpsHealthPageResult,
} from '../src/ops-health-sweep.js';
import { OpsHealthWorkflow } from '../src/ops-health-workflow.js';
import type { PropertyDO } from '../src/property-do.js';
import { provisionProperty, resolvePropertyFromRegistry } from '../src/provision.js';
import {
  createOrg,
  ensurePlatformSchema,
  insertProperty,
  resetPlatformSchemaGate,
} from '../src/registry.js';

/**
 * Scaling J2. The sweep's hotel reads move into Workflow steps; alert behaviour does not change.
 * These specs run on the test-only second registry (`MIGRATION_SWEEP_TEST_DB`) so a sweep sees
 * exactly the hotels registered here, not every tenant earlier files left in the shard.
 */
const NOW = 1_800_000_000_000;
const PD_ENV = { ALERT_SINK_URL: 'https://pager.example/v2/enqueue', ALERT_ROUTING_KEY: 'rk_test' };
const registry = (env as PmsEnv & { MIGRATION_SWEEP_TEST_DB: D1Database }).MIGRATION_SWEEP_TEST_DB;
const sweepEnv = { ...env, PLATFORM_DB: registry, ...PD_ENV } as PmsEnv;

type Hotel = { orgId: string; propertyId: string; stub: DurableObjectStub<PropertyDO> };

async function provisionHotel(name: string): Promise<Hotel> {
  const orgId = `org_j2_${crypto.randomUUID()}`;
  const propertyId = `prop_j2_${crypto.randomUUID()}`;
  const res = await provisionProperty(env as PmsEnv, {
    orgId,
    propertyId,
    name,
    timeZone: 'UTC',
    currency: 'USD',
    jurisdiction: null,
    actorUserId: 'user_j2',
  });
  expect(res.ok).toBe(true);
  // The sweep reads the second registry: register the same rows there.
  expect(await createOrg(sweepEnv, orgId, 'J2 Org')).toBe(true);
  await insertProperty(sweepEnv, {
    propertyId,
    orgId,
    name,
    jurisdiction: null,
    timeZone: 'UTC',
  });
  const resolved = await resolvePropertyFromRegistry(env as PmsEnv, propertyId);
  const hotelStub = resolved!.stub as DurableObjectStub<PropertyDO>;
  await runInDurableObject(hotelStub, (_i, state) => {
    state.storage.sql.exec(`UPDATE outbox SET acked = 1`);
  });
  // Healthy by default: the real alarm is wall-clock, the sweeps use a fixed NOW.
  await hotelStub.setAlarmScheduleForTest('night-audit', NOW + 6 * 3_600_000);
  return { orgId, propertyId, stub: hotelStub };
}

async function backlog(h: Hotel): Promise<void> {
  await runInDurableObject(h.stub, (_i, state) => {
    state.storage.sql.exec(
      `INSERT INTO outbox (event_id, event_type, payload, acked, created_at) VALUES (?, 'x.y', '{}', 0, ?)`,
      crypto.randomUUID(),
      NOW - 61_000,
    );
  });
}

async function wipeRegistryAlerts(): Promise<void> {
  await registry.batch([
    registry.prepare(`DELETE FROM ops_alert`),
    registry.prepare(`DELETE FROM ops_sweep_state`),
  ]);
}

async function alertSnapshot(): Promise<Array<Record<string, unknown>>> {
  const { results } = await registry
    .prepare(`SELECT * FROM ops_alert ORDER BY alert_key`)
    .all<Record<string, unknown>>();
  return results ?? [];
}

function fakeSink() {
  const keys: string[] = [];
  const fetchImpl = async (_url: string, init: RequestInit): Promise<Response> => {
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      keys.push(`${String(body.event_action ?? body.action)}:${String(body.dedup_key ?? body.alertKey)}`);
    }
    return new Response('{}', { status: 200 });
  };
  return { keys, fetchImpl };
}

/** A step that round-trips every output through JSON, as a real Workflow does. */
function jsonStep(names: string[] = []): WorkflowStep {
  return {
    do: async (name: string, ...rest: unknown[]) => {
      names.push(name);
      const cb = rest[rest.length - 1] as () => Promise<unknown>;
      const out = await cb();
      const text = JSON.stringify(out);
      expect(text.length).toBeLessThan(900_000);
      return JSON.parse(text);
    },
    sleep: async () => {},
    sleepUntil: async () => {},
    waitForEvent: async () => {
      throw new Error('waitForEvent is not supported');
    },
  } as unknown as WorkflowStep;
}

function runWorkflow(params: OpsHealthWorkflowParams, names: string[] = []) {
  const receiver = { env: sweepEnv } as unknown as OpsHealthWorkflow;
  const event = {
    payload: params,
    timestamp: new Date(),
    instanceId: opsHealthInstanceId(params.nowMs),
  } as WorkflowEvent<OpsHealthWorkflowParams>;
  return OpsHealthWorkflow.prototype.run.call(receiver, event, jsonStep(names));
}

type FakeWorkflow = Workflow<OpsHealthWorkflowParams> & {
  created: Array<{ id: string; params: OpsHealthWorkflowParams }>;
  statuses: Map<string, string>;
};

function fakeWorkflowBinding(): FakeWorkflow {
  const created: FakeWorkflow['created'] = [];
  const statuses = new Map<string, string>();
  return {
    created,
    statuses,
    get: async (id: string) => {
      if (!statuses.has(id)) throw new Error('instance.not_found');
      return { id, status: async () => ({ status: statuses.get(id) }) };
    },
    create: async (opts: { id: string; params: OpsHealthWorkflowParams }) => {
      if (statuses.has(opts.id)) throw new Error('instance.already_exists');
      created.push(opts);
      statuses.set(opts.id, 'running');
      return { id: opts.id };
    },
  } as unknown as FakeWorkflow;
}

describe('scaling J2: health sweep as a Workflow', () => {
  const hotels: Hotel[] = [];

  beforeAll(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(registry);
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
    // Only these five hotels are live in the second registry.
    // Property rows cannot be deleted; `purging` takes earlier files' hotels out of the live set.
    await registry.prepare(`UPDATE property SET status = 'purging' WHERE status = 'active'`).run();
    for (const name of ['J2 A', 'J2 B', 'J2 C', 'J2 D', 'J2 E']) hotels.push(await provisionHotel(name));
  });

  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(registry);
    await wipeRegistryAlerts();
    await registry.prepare(`DELETE FROM pending_command_open`).run();
    // A and D: unacked outbox. B: a pending command. C and E: healthy.
    await backlog(hotels[0]!);
    await backlog(hotels[3]!);
    await insertPendingOpen(registry, {
      propertyId: hotels[1]!.propertyId,
      idempotencyKey: `idem_${crypto.randomUUID()}`,
      businessDate: '2027-01-15',
      commandId: 'reservations.check_in',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('pages of two hotels, merged and reconciled, give the same alerts and sends as the inline sweep', async () => {
    const inlineSink = fakeSink();
    const inlineResult = await runOpsHealthSweep(sweepEnv, NOW, { fetch: inlineSink.fetchImpl });
    const inlineRows = await alertSnapshot();
    expect(inlineResult.properties).toBe(5);
    expect(inlineRows.map((r) => r.signal).sort()).toEqual([
      'degraded.pending_commands',
      'outbox.unacked_age',
      'outbox.unacked_age',
    ]);
    expect(inlineSink.keys).toHaveLength(3); // all three are errors: the pending command is 15+ minutes old at NOW

    await wipeRegistryAlerts();

    const pages: OpsHealthPageResult[] = [];
    let after: string | null = null;
    do {
      const page: OpsHealthPageResult = await readOpsHealthPage(sweepEnv, NOW, after, { pageSize: 2 });
      expect(page.names.length).toBeLessThanOrEqual(2);
      pages.push(page);
      after = page.nextAfter;
    } while (after !== null);
    expect(pages).toHaveLength(3);
    const steppedSink = fakeSink();
    const steppedResult = await reconcileOpsHealth(sweepEnv, NOW, mergeOpsHealthPages(pages), {
      fetch: steppedSink.fetchImpl,
    });

    expect(steppedResult).toEqual(inlineResult);
    expect(await alertSnapshot()).toEqual(inlineRows);
    expect([...steppedSink.keys].sort()).toEqual([...inlineSink.keys].sort());
  });

  it('the inline sweep with a small page size is the same sweep', async () => {
    const a = fakeSink();
    const big = await runOpsHealthSweep(sweepEnv, NOW, { fetch: a.fetchImpl });
    const rowsBig = await alertSnapshot();
    await wipeRegistryAlerts();
    const b = fakeSink();
    const small = await runOpsHealthSweep(sweepEnv, NOW, { fetch: b.fetchImpl, pageSize: 2 });
    expect(small).toEqual(big);
    expect(await alertSnapshot()).toEqual(rowsBig);
  });

  it('OpsHealthWorkflow.run: read-page-N steps then reconcile, JSON-safe outputs, same alerts', async () => {
    const inlineSink = fakeSink();
    const inlineResult = await runOpsHealthSweep(sweepEnv, NOW, { fetch: inlineSink.fetchImpl });
    const inlineRows = await alertSnapshot();
    await wipeRegistryAlerts();

    const sink = fakeSink();
    vi.stubGlobal('fetch', sink.fetchImpl);
    const names: string[] = [];
    const result = await runWorkflow({ nowMs: NOW, pageSize: 2 }, names);

    expect(names).toEqual(['read-page-0', 'read-page-1', 'read-page-2', 'reconcile']);
    expect(result).toEqual(inlineResult);
    expect(await alertSnapshot()).toEqual(inlineRows);
    expect([...sink.keys].sort()).toEqual([...inlineSink.keys].sort());
  });

  it('reconcile run twice with the same readings sends no second notification', async () => {
    const readings = mergeOpsHealthPages([await readOpsHealthPage(sweepEnv, NOW, null)]);
    const sink = fakeSink();
    await reconcileOpsHealth(sweepEnv, NOW, readings, { fetch: sink.fetchImpl });
    expect(sink.keys).toHaveLength(3);
    const rows = await alertSnapshot();

    const second = await reconcileOpsHealth(sweepEnv, NOW, readings, { fetch: sink.fetchImpl });
    expect(second.sent).toBe(0);
    expect(second.opened).toBe(0);
    expect(sink.keys).toHaveLength(3);
    // A second sweep sees the same signal again (seen_count) and changes nothing else.
    const strip = (rs: Array<Record<string, unknown>>) => rs.map(({ seen_count: _seen, ...rest }) => rest);
    expect(strip(await alertSnapshot())).toEqual(strip(rows));
    expect((await alertSnapshot()).every((r) => r.status === 'open' && r.notified_at === NOW)).toBe(true);
  });

  describe('cron start', () => {
    it('one instance per 5-minute slot: a duplicate fire is a no-op', async () => {
      const binding = fakeWorkflowBinding();
      const e = { ...sweepEnv, OPS_HEALTH_WORKFLOW: binding } as PmsEnv;
      const first = await startOpsHealthSweep(e, NOW + 10_000);
      const duplicate = await startOpsHealthSweep(e, NOW + 70_000);
      expect(first).toMatchObject({ mode: 'workflow', started: true });
      expect(duplicate).toMatchObject({ mode: 'workflow', started: false });
      expect(binding.created).toHaveLength(1);
      expect(binding.created[0]!.params).toEqual({ nowMs: NOW + 10_000 });
      expect(binding.created[0]!.id).toBe(opsHealthInstanceId(NOW));
      expect(binding.created[0]!.id).toMatch(/^ops-health-\d{8}T\d{6}Z$/);
    });

    it('the instance id is the slot start in compact UTC', () => {
      const slot = Date.UTC(2026, 11, 8, 10, 15, 0);
      expect(opsHealthInstanceId(slot + 4 * 60_000 + 59_999)).toBe('ops-health-20261208T101500Z');
      expect(opsHealthInstanceId(slot + OPS_HEALTH_SLOT_MS)).toBe('ops-health-20261208T102000Z');
    });

    it('the next slot starts a new instance once the previous one has finished', async () => {
      const binding = fakeWorkflowBinding();
      const e = { ...sweepEnv, OPS_HEALTH_WORKFLOW: binding } as PmsEnv;
      await startOpsHealthSweep(e, NOW);
      binding.statuses.set(opsHealthInstanceId(NOW), 'complete');
      const next = await startOpsHealthSweep(e, NOW + OPS_HEALTH_SLOT_MS);
      expect(next).toMatchObject({ mode: 'workflow', started: true });
      expect(binding.created.map((c) => c.id)).toEqual([
        opsHealthInstanceId(NOW),
        opsHealthInstanceId(NOW + OPS_HEALTH_SLOT_MS),
      ]);
    });

    it('does not start a second sweep while the previous slot is still running', async () => {
      const binding = fakeWorkflowBinding();
      const e = { ...sweepEnv, OPS_HEALTH_WORKFLOW: binding } as PmsEnv;
      await startOpsHealthSweep(e, NOW);
      const next = await startOpsHealthSweep(e, NOW + OPS_HEALTH_SLOT_MS);
      expect(next).toMatchObject({ mode: 'workflow', started: false, skipped: 'previous_running' });
      expect(binding.created).toHaveLength(1);
    });

    it('a slot skipped behind a long sweep does not let the slot after it start beside that sweep', async () => {
      const binding = fakeWorkflowBinding();
      const e = { ...sweepEnv, OPS_HEALTH_WORKFLOW: binding } as PmsEnv;
      await startOpsHealthSweep(e, NOW);
      const skipped = await startOpsHealthSweep(e, NOW + OPS_HEALTH_SLOT_MS);
      expect(skipped).toMatchObject({ started: false, skipped: 'previous_running' });
      // Two slots on, the slot just before has no instance; the first sweep is still running.
      const later = await startOpsHealthSweep(e, NOW + 2 * OPS_HEALTH_SLOT_MS);
      expect(later).toMatchObject({ started: false, skipped: 'previous_running' });
      expect(binding.created).toHaveLength(1);
      binding.statuses.set(opsHealthInstanceId(NOW), 'complete');
      const resumed = await startOpsHealthSweep(e, NOW + 3 * OPS_HEALTH_SLOT_MS);
      expect(resumed).toMatchObject({ started: true });
    });

    it('scheduled() starts the Workflow and does not sweep inline', async () => {
      const binding = fakeWorkflowBinding();
      const e = { ...sweepEnv, OPS_HEALTH_WORKFLOW: binding } as PmsEnv;
      await worker.scheduled({} as ScheduledController, e);
      expect(binding.created).toHaveLength(1);
      expect(await alertSnapshot()).toEqual([]);
    });

    it('without the binding the cron sweeps inline', async () => {
      const sink = fakeSink();
      vi.stubGlobal('fetch', sink.fetchImpl);
      const e = { ...sweepEnv, OPS_HEALTH_WORKFLOW: undefined } as PmsEnv;
      const out = await startOpsHealthSweep(e, NOW);
      expect(out.mode).toBe('inline');
      if (out.mode === 'inline') expect(out.result.properties).toBe(5);
      expect(sink.keys).toHaveLength(3);
    });
  });
});
