import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ORG_OUTBOX_IDEMPOTENCY_STATEMENTS } from './org-migrations.js';
import {
  IDEMPOTENCY_RETENTION_MS,
  OUTBOX_ACKED_RETENTION_MS,
  RETENTION_BACKLOG_DELAY_MS,
  RETENTION_SWEEP_INTERVAL_MS,
  nextRetentionRunAt,
  sweepRetentionSync,
} from './retention.js';
import type { SqlStorageLike } from './index.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

function open(): { db: DatabaseSync; sql: SqlStorageLike } {
  const db = new DatabaseSync(':memory:');
  for (const s of ORG_OUTBOX_IDEMPOTENCY_STATEMENTS) db.exec(s);
  const sql: SqlStorageLike = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      return { toArray: () => stmt.all(...(bindings as never[])) as unknown[] };
    },
  };
  return { db, sql };
}

function seedIdempotency(db: DatabaseSync, prefix: string, count: number, startMs: number): void {
  db.exec('BEGIN');
  const ins = db.prepare(
    `INSERT INTO idempotency (key, request_fingerprint, response, created_at) VALUES (?, 'fp', '{"ok":true}', ?)`,
  );
  for (let i = 0; i < count; i++) ins.run(`${prefix}${i}`, startMs + i);
  db.exec('COMMIT');
}

function seedOutbox(db: DatabaseSync, prefix: string, count: number, startMs: number, acked: 0 | 1): void {
  db.exec('BEGIN');
  const ins = db.prepare(
    `INSERT INTO outbox (event_id, event_type, payload, acked, created_at) VALUES (?, 'x.y', '{}', ?, ?)`,
  );
  for (let i = 0; i < count; i++) ins.run(`${prefix}${i}`, acked, startMs + i);
  db.exec('COMMIT');
}

const count = (db: DatabaseSync, q: string): number => (db.prepare(q).get() as { n: number }).n;

describe('retention sweep (real sqlite)', () => {
  it('keeps the idempotency window at 7 days and the dedupe link documented', () => {
    expect(IDEMPOTENCY_RETENTION_MS).toBe(7 * DAY);
    expect(OUTBOX_ACKED_RETENTION_MS).toBe(7 * DAY);
  });

  it('deletes old idempotency rows and old acked outbox rows; keeps recent and every unacked row', () => {
    const { db, sql } = open();
    seedIdempotency(db, 'old-', 3000, NOW - 9 * DAY);
    seedIdempotency(db, 'new-', 200, NOW - 1 * DAY);
    seedOutbox(db, 'old-ack-', 3000, NOW - 9 * DAY, 1);
    seedOutbox(db, 'old-unack-', 100, NOW - 8 * DAY, 0);
    seedOutbox(db, 'new-ack-', 200, NOW - 1 * DAY, 1);
    seedOutbox(db, 'new-unack-', 50, NOW - 1000, 0);

    const result = sweepRetentionSync(sql, NOW);

    expect(result).toMatchObject({ idempotencyDeleted: 3000, outboxDeleted: 3000, more: false });
    expect(count(db, `SELECT COUNT(*) AS n FROM idempotency WHERE key LIKE 'old-%'`)).toBe(0);
    expect(count(db, `SELECT COUNT(*) AS n FROM idempotency WHERE key LIKE 'new-%'`)).toBe(200);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE event_id LIKE 'old-ack-%'`)).toBe(0);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE event_id LIKE 'new-ack-%'`)).toBe(200);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE acked = 0`)).toBe(150);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE event_id LIKE 'old-unack-%'`)).toBe(100);
  });

  it('treats the cutoff as exclusive: a row exactly 7 days old stays', () => {
    const { db, sql } = open();
    db.exec(
      `INSERT INTO idempotency (key, request_fingerprint, response, created_at)
       VALUES ('edge', 'fp', '{}', ${NOW - IDEMPOTENCY_RETENTION_MS}), ('older', 'fp', '{}', ${NOW - IDEMPOTENCY_RETENTION_MS - 1})`,
    );
    sweepRetentionSync(sql, NOW);
    const keys = (db.prepare(`SELECT key FROM idempotency`).all() as Array<{ key: string }>).map((r) => r.key);
    expect(keys).toEqual(['edge']);
  });

  it('keeps the outbox sequence counter after every row is deleted', () => {
    const { db, sql } = open();
    seedOutbox(db, 'a-', 1200, NOW - 9 * DAY, 1);
    const before = (db.prepare(`SELECT MAX(seq) AS s FROM outbox`).get() as { s: number }).s;
    sweepRetentionSync(sql, NOW);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox`)).toBe(0);
    db.exec(`INSERT INTO outbox (event_id, event_type, payload, acked, created_at) VALUES ('next', 'x.y', '{}', 0, ${NOW})`);
    const after = (db.prepare(`SELECT seq FROM outbox WHERE event_id = 'next'`).get() as { seq: number }).seq;
    expect(after).toBeGreaterThan(before);
    const counter = (db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'outbox'`).get() as { seq: number }).seq;
    expect(counter).toBe(after);
  });

  it('respects the batch cap, reports more, and drains over repeated runs', () => {
    const { db, sql } = open();
    seedIdempotency(db, 'old-', 2500, NOW - 9 * DAY);
    seedIdempotency(db, 'new-', 10, NOW - 1000);
    const first = sweepRetentionSync(sql, NOW, { batchSize: 100, maxBatches: 5 });
    expect(first).toMatchObject({ idempotencyDeleted: 500, outboxDeleted: 0, more: true });
    expect(count(db, `SELECT COUNT(*) AS n FROM idempotency`)).toBe(2010);
    let runs = 1;
    let more = first.more;
    while (more && runs < 20) {
      more = sweepRetentionSync(sql, NOW, { batchSize: 100, maxBatches: 5 }).more;
      runs += 1;
    }
    expect(more).toBe(false);
    expect(runs).toBe(6);
    expect(count(db, `SELECT COUNT(*) AS n FROM idempotency`)).toBe(10);
  });

  it('walks past old unacked outbox rows at the front without deleting them', () => {
    const { db, sql } = open();
    seedOutbox(db, 'stuck-', 30, NOW - 20 * DAY, 0);
    seedOutbox(db, 'old-', 700, NOW - 9 * DAY, 1);
    seedOutbox(db, 'new-', 5, NOW - 1000, 1);
    const result = sweepRetentionSync(sql, NOW, { batchSize: 100, maxBatches: 20 });
    expect(result.outboxDeleted).toBe(700);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE event_id LIKE 'stuck-%'`)).toBe(30);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE event_id LIKE 'new-%'`)).toBe(5);
  });

  it('does not ask for an early re-run when a stuck backlog of unacked rows fills the cap', () => {
    const { db, sql } = open();
    seedOutbox(db, 'stuck-', 1000, NOW - 20 * DAY, 0);
    seedOutbox(db, 'new-', 5, NOW - 1000, 1);
    const result = sweepRetentionSync(sql, NOW, { batchSize: 100, maxBatches: 5 });
    expect(result).toMatchObject({ idempotencyDeleted: 0, outboxDeleted: 0, more: false });
    expect(nextRetentionRunAt(NOW, result.more)).toBe(NOW + RETENTION_SWEEP_INTERVAL_MS);
    expect(count(db, `SELECT COUNT(*) AS n FROM outbox WHERE event_id LIKE 'stuck-%'`)).toBe(1000);
  });

  it('is a cheap no-op when nothing is old, and re-running after a full sweep deletes nothing', () => {
    const { db, sql } = open();
    seedIdempotency(db, 'new-', 5000, NOW - 2 * DAY);
    seedOutbox(db, 'new-', 5000, NOW - 2 * DAY, 1);
    expect(sweepRetentionSync(sql, NOW)).toMatchObject({ idempotencyDeleted: 0, outboxDeleted: 0, more: false });
    seedIdempotency(db, 'old-', 10, NOW - 30 * DAY);
    sweepRetentionSync(sql, NOW);
    expect(sweepRetentionSync(sql, NOW)).toMatchObject({ idempotencyDeleted: 0, outboxDeleted: 0, more: false });
  });

  it('plans every window by primary key or rowid, never a full table scan', () => {
    const { db } = open();
    const plan = (q: string): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${q}`).all(0, 0, 500) as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ');
    const win = (table: string, walk: string): string =>
      `SELECT MAX(k) AS hi, COUNT(*) AS n FROM (SELECT ${walk} AS k, created_at FROM ${table} WHERE ${walk} > ? ORDER BY ${walk} LIMIT ?)`;
    const outboxPlan = (db.prepare(`EXPLAIN QUERY PLAN ${win('outbox', 'seq')}`).all(0, 500) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(' | ');
    const idemPlan = (db.prepare(`EXPLAIN QUERY PLAN ${win('idempotency', 'rowid')}`).all(0, 500) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(' | ');
    expect(outboxPlan).toMatch(/SEARCH outbox USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    expect(idemPlan).toMatch(/SEARCH idempotency USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    expect(outboxPlan).not.toMatch(/SCAN outbox/);
    expect(idemPlan).not.toMatch(/SCAN idempotency/);
    const del = plan(
      `DELETE FROM outbox WHERE seq > ? AND seq <= ? AND created_at < ? AND acked = 1 RETURNING 1 AS one`,
    );
    expect(del).toMatch(/SEARCH outbox USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/);
  });

  it('schedules daily, or one minute out while a backlog remains', () => {
    expect(nextRetentionRunAt(NOW, false)).toBe(NOW + RETENTION_SWEEP_INTERVAL_MS);
    expect(nextRetentionRunAt(NOW, true)).toBe(NOW + RETENTION_BACKLOG_DELAY_MS);
    expect(RETENTION_SWEEP_INTERVAL_MS).toBe(DAY);
  });
});
