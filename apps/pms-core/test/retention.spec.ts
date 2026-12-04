import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { appendOutbox, IDEMPOTENCY_RETENTION_MS, runIdempotent, sweepRetentionSync } from '@hospai/do-runtime';
import { DEDUPE_TTL_SEC } from '../src/event-consumer';
import { provisionedOrg, provisionedPropertyStub, propertyStub, TEST_OWNER_ACTOR } from './fixtures';

/**
 * Scaling audit G3 (idempotency + outbox): both DOs delete idempotency rows older than 7 days and
 * acked outbox rows older than 7 days, in bounded batches, from a `retention` alarm schedule.
 * Unacked outbox rows are never deleted. `audit_log` and folio history are G3b and untouched here.
 */

const DAY = 24 * 60 * 60 * 1000;
const OLD = 3000;
const RECENT = 200;
const UNACKED_OLD = 100;
/** One alarm run reads/deletes at most 20 windows of 500 rows per table. */
const RUN_CAP = 500 * 20;

type Sql = DurableObjectState['storage']['sql'];
type AlarmStub = DurableObjectStub & {
  setAlarmScheduleForTest(name: string, at: number): Promise<void>;
  triggerAlarmForTest(): Promise<void>;
  getAlarmSchedule(name: string): Promise<{ nextRunAt: number; lastError: string | null } | null>;
};

function insertIdempotency(sql: Sql, prefix: string, count: number, startMs: number): void {
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO idempotency (key, request_fingerprint, response, created_at)
     SELECT ? || i, 'fp', '{"ok":true}', ? + i FROM n`,
    count - 1,
    prefix,
    startMs,
  );
}

function insertOutbox(sql: Sql, prefix: string, count: number, startMs: number, acked: 0 | 1): void {
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO outbox (event_id, event_type, payload, acked, created_at)
     SELECT ? || i, 'x.y', '{}', ?, ? + i FROM n`,
    count - 1,
    prefix,
    acked,
    startMs,
  );
}

function n(sql: Sql, query: string, ...bindings: unknown[]): number {
  return Number((sql.exec(query, ...bindings).toArray()[0] as { c: number }).c);
}

async function fireRetention(stub: AlarmStub): Promise<void> {
  await stub.setAlarmScheduleForTest('retention', Date.now() - 1000);
  await stub.triggerAlarmForTest();
}

const targets: Array<{ label: string; make: () => Promise<AlarmStub> }> = [
  {
    label: 'PropertyDO',
    make: async () =>
      (await provisionedPropertyStub(`ret-${crypto.randomUUID()}`, 'UTC', 'USD')).stub as unknown as AlarmStub,
  },
  {
    label: 'OrgDO',
    make: async () => (await provisionedOrg(`org_ret_${crypto.randomUUID()}`)) as unknown as AlarmStub,
  },
];

describe('retention constants', () => {
  it('the consumer dedupe TTL outlives the idempotency retention', () => {
    expect(DEDUPE_TTL_SEC * 1000).toBeGreaterThanOrEqual(IDEMPOTENCY_RETENTION_MS);
  });
});

describe.each(targets)('retention sweep in $label', ({ make }) => {
  it('deletes old idempotency and old acked outbox rows; keeps recent rows and every unacked row', async () => {
    const stub = await make();
    const now = Date.now();
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      insertIdempotency(sql, 'ret-old-', OLD, now - 9 * DAY);
      insertIdempotency(sql, 'ret-new-', RECENT, now - 1 * DAY);
      insertOutbox(sql, 'ret-old-ack-', OLD, now - 9 * DAY, 1);
      insertOutbox(sql, 'ret-old-unack-', UNACKED_OLD, now - 30 * DAY, 0);
      insertOutbox(sql, 'ret-new-ack-', RECENT, now - 1 * DAY, 1);
      insertOutbox(sql, 'ret-new-unack-', 50, now - 1000, 0);
    });

    await fireRetention(stub);

    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      expect(n(sql, `SELECT COUNT(*) AS c FROM idempotency WHERE key LIKE 'ret-old-%'`)).toBe(0);
      expect(n(sql, `SELECT COUNT(*) AS c FROM idempotency WHERE key LIKE 'ret-new-%'`)).toBe(RECENT);
      expect(n(sql, `SELECT COUNT(*) AS c FROM outbox WHERE event_id LIKE 'ret-old-ack-%'`)).toBe(0);
      expect(n(sql, `SELECT COUNT(*) AS c FROM outbox WHERE event_id LIKE 'ret-new-ack-%'`)).toBe(RECENT);
      expect(n(sql, `SELECT COUNT(*) AS c FROM outbox WHERE event_id LIKE 'ret-old-unack-%'`)).toBe(UNACKED_OLD);
      expect(n(sql, `SELECT COUNT(*) AS c FROM outbox WHERE event_id LIKE 'ret-new-unack-%'`)).toBe(50);
    });
    expect((await stub.getAlarmSchedule('retention'))?.lastError).toBeNull();
  });

  it('a replay of a recent key returns the cached response; the outbox counter keeps rising after a full purge', async () => {
    const stub = await make();
    const now = Date.now();
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      let executed = 0;
      const idem = { key: `ret-replay-${crypto.randomUUID()}`, fingerprint: 'fp-1' };
      const first = runIdempotent(sql, idem, () => ({ n: ++executed }), TEST_OWNER_ACTOR);
      insertIdempotency(sql, 'ret-old-', OLD, now - 9 * DAY);
      // Every outbox row old and acked, so the sweep empties the table.
      sql.exec(`UPDATE outbox SET acked = 1, created_at = ?`, now - 9 * DAY);
      const before = n(sql, `SELECT COALESCE(MAX(seq), 0) AS c FROM outbox`);

      const swept = sweepRetentionSync(sql, now);
      expect(swept.idempotencyDeleted).toBeGreaterThanOrEqual(OLD);

      const replay = runIdempotent(sql, idem, () => ({ n: ++executed }), TEST_OWNER_ACTOR);
      expect(replay).toEqual(first);
      expect(executed).toBe(1);

      expect(n(sql, `SELECT COUNT(*) AS c FROM outbox`)).toBe(0);
      appendOutbox(sql, {
        eventId: `ret-next-${crypto.randomUUID()}`,
        eventType: 'x.y',
        payload: {},
        source: { do: 'property', id: 'p' },
      });
      const after = n(sql, `SELECT MAX(seq) AS c FROM outbox`);
      expect(after).toBeGreaterThan(before);
    });
  });

  it('stops at the batch cap, re-arms a minute out, and finishes on the next run', async () => {
    const stub = await make();
    const now = Date.now();
    const total = RUN_CAP + 2000;
    await runInDurableObject(stub, async (_i, state) => {
      insertIdempotency(state.storage.sql, 'ret-old-', total, now - 9 * DAY);
    });

    await fireRetention(stub);
    await runInDurableObject(stub, async (_i, state) => {
      // A few provisioning rows sit in front of the seeded ones, so the first window deletes slightly fewer.
      const left = n(state.storage.sql, `SELECT COUNT(*) AS c FROM idempotency WHERE key LIKE 'ret-old-%'`);
      expect(left).toBeGreaterThanOrEqual(total - RUN_CAP);
      expect(left).toBeLessThan(total - RUN_CAP + 50);
    });
    const soon = await stub.getAlarmSchedule('retention');
    expect(soon!.nextRunAt).toBeGreaterThan(Date.now());
    expect(soon!.nextRunAt).toBeLessThanOrEqual(Date.now() + 61_000);

    await fireRetention(stub);
    await runInDurableObject(stub, async (_i, state) => {
      expect(n(state.storage.sql, `SELECT COUNT(*) AS c FROM idempotency WHERE key LIKE 'ret-old-%'`)).toBe(0);
    });
    const daily = await stub.getAlarmSchedule('retention');
    expect(daily!.nextRunAt).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });

  it('reads a window or two, not the table, when the history is young', async () => {
    const stub = await make();
    const now = Date.now();
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      // Rows land in time order: a week of old history first, then 20,000 young rows behind it.
      insertIdempotency(sql, 'ret-old-', 1000, now - 9 * DAY);
      insertIdempotency(sql, 'ret-new-', 20_000, now - 2 * DAY);
      insertOutbox(sql, 'ret-new-', 20_000, now - 2 * DAY, 1);

      const withOld = sweepRetentionSync(sql, now);
      expect(withOld.idempotencyDeleted).toBeGreaterThanOrEqual(1000);
      expect(withOld.more).toBe(false);
      expect(withOld.rowsRead).toBeLessThan(10_000);

      const young = sweepRetentionSync(sql, now);
      expect(young).toMatchObject({ idempotencyDeleted: 0, outboxDeleted: 0, more: false });
      expect(young.rowsRead).toBeLessThan(3000);

      const total = n(sql, `SELECT COUNT(*) AS c FROM idempotency`) + n(sql, `SELECT COUNT(*) AS c FROM outbox`);
      expect(total).toBeGreaterThanOrEqual(40_000);
    });
  });

  it('creates the retention schedule on a DO that lacked it', async () => {
    const stub = await make();
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(`DELETE FROM alarm_schedule WHERE name = 'retention'`);
    });
    expect(await stub.getAlarmSchedule('retention')).toBeNull();
    await stub.triggerAlarmForTest();
    const row = await stub.getAlarmSchedule('retention');
    expect(row).not.toBeNull();
    expect(row!.nextRunAt).toBeGreaterThan(Date.now());
    expect(row!.lastError).toBeNull();
  });
});

describe('retention schedule on property DOs', () => {
  it('an unprovisioned PropertyDO gets the schedule from alarm() and the sweep does not error', async () => {
    const stub = propertyStub(`ret-bare-${crypto.randomUUID()}`, 'org_ret_bare');
    await stub.triggerAlarmForTest();
    expect(await stub.getAlarmSchedule('retention')).not.toBeNull();
    await stub.setAlarmScheduleForTest('retention', Date.now() - 1000);
    await stub.triggerAlarmForTest();
    const after = await stub.getAlarmSchedule('retention');
    expect(after!.lastError).toBeNull();
    expect(after!.nextRunAt).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });

  it('a halted night audit does not stop the sweep', async () => {
    const { stub } = await provisionedPropertyStub(`ret-halt-${crypto.randomUUID()}`, 'UTC', 'USD');
    const businessDate = (await stub.readBusinessDate())!;
    await stub.forceNightAuditHaltForTest(businessDate);
    const now = Date.now();
    await runInDurableObject(stub, async (_i, state) => {
      insertIdempotency(state.storage.sql, 'ret-old-', 600, now - 9 * DAY);
    });
    await fireRetention(stub as unknown as AlarmStub);
    await runInDurableObject(stub, async (_i, state) => {
      expect(n(state.storage.sql, `SELECT COUNT(*) AS c FROM idempotency WHERE key LIKE 'ret-old-%'`)).toBe(0);
    });
  });
});
