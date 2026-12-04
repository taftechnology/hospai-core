import type { SqlStorageLike } from './index.js';

/**
 * G3 (scaling audit 2026-12-02): retention for the two tables every write grows.
 *
 * - `idempotency`: rows older than 7 days. This is the replay window ARCHITECTURE.md §10.1 promises
 *   ("long enough to cover OTA connectors that retry for days"). `DEDUPE_TTL_SEC` in
 *   `apps/pms-core/src/event-consumer.ts` (30 days) must stay at or above it; a spec pins that.
 * - `outbox`: rows that are acked AND older than 7 days. Unacked rows are never deleted, at any age.
 *   Nothing reads acked rows (drains read `acked = 0`); the sequence counter survives because
 *   `outbox.seq` is AUTOINCREMENT (`sqlite_sequence` keeps the high-water mark).
 *
 * `audit_log` and old folio history are legal/accounting records and are NOT touched here (G3b).
 */
export const IDEMPOTENCY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_ACKED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Normal cadence of the `retention` alarm schedule. */
export const RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Re-arm delay when a run hit its batch cap and more old rows remain. */
export const RETENTION_BACKLOG_DELAY_MS = 60 * 1000;
/** Rows examined (and at most deleted) per statement. */
export const RETENTION_BATCH_SIZE = 500;
/** Batches per table per run: one run reads/deletes at most `BATCH_SIZE * MAX_BATCHES` rows per table. */
export const RETENTION_MAX_BATCHES = 20;

export type RetentionSweepResult = {
  idempotencyDeleted: number;
  outboxDeleted: number;
  /** True when a table hit the batch cap with old rows still ahead: re-arm soon. */
  more: boolean;
  /** Rows read by the sweep's statements, when the SQL driver reports it (DO cursors do). */
  rowsRead: number;
};

export type RetentionSweepOptions = {
  batchSize?: number;
  maxBatches?: number;
};

type Table = {
  name: string;
  /** Column walked in ascending order: `seq` (INTEGER PRIMARY KEY) or `rowid`. */
  walk: string;
  /** Extra predicate a row must satisfy to be deleted (never delete unacked outbox rows). */
  deleteIf: string;
};

const IDEMPOTENCY: Table = { name: 'idempotency', walk: 'rowid', deleteIf: '1 = 1' };
const OUTBOX: Table = { name: 'outbox', walk: 'seq', deleteIf: 'acked = 1' };

function cursorRowsRead(cursor: unknown): number {
  const n = (cursor as { rowsRead?: unknown } | null)?.rowsRead;
  return typeof n === 'number' ? n : 0;
}

/**
 * Walks `table` from its oldest row in key order, one bounded window at a time. A window is the next
 * `batchSize` rows after the cursor; only rows in it that are older than `cutoff` (and pass
 * `deleteIf`) are deleted. The walk stops at the first window made only of rows newer than `cutoff`,
 * so a steady-state run reads one or two windows instead of the table. No schema change or index is
 * needed: both tables are walked by their primary key / rowid, and rows are inserted in time order.
 */
function sweepTable(
  sql: SqlStorageLike,
  table: Table,
  cutoff: number,
  batchSize: number,
  maxBatches: number,
): { deleted: number; more: boolean; rowsRead: number } {
  let deleted = 0;
  let rowsRead = 0;
  let cursor = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const windowCursor = sql.exec(
      `SELECT MAX(k) AS hi, COUNT(*) AS n, COALESCE(SUM(created_at >= ?), 0) AS young
         FROM (SELECT ${table.walk} AS k, created_at FROM ${table.name}
               WHERE ${table.walk} > ? ORDER BY ${table.walk} LIMIT ?)`,
      cutoff,
      cursor,
      batchSize,
    );
    const win = windowCursor.toArray()[0] as { hi: number | null; n: number; young: number } | undefined;
    rowsRead += cursorRowsRead(windowCursor);
    const n = Number(win?.n ?? 0);
    if (n === 0 || win?.hi == null) return { deleted, more: false, rowsRead };

    const delCursor = sql.exec(
      `DELETE FROM ${table.name}
        WHERE ${table.walk} > ? AND ${table.walk} <= ? AND created_at < ? AND ${table.deleteIf}
        RETURNING 1 AS one`,
      cursor,
      Number(win.hi),
      cutoff,
    );
    deleted += delCursor.toArray().length;
    rowsRead += cursorRowsRead(delCursor);
    cursor = Number(win.hi);

    // A window of only young rows, or a short window, is the end of the old prefix. A mixed window
    // (the boundary, or a row written slightly out of order) keeps the walk going one more window.
    if (Number(win.young) >= n || n < batchSize) return { deleted, more: false, rowsRead };
  }
  // Cap reached with every window so far entirely old: there may be more, but only ask for an early
  // re-run when this run made progress. A cap of old rows that cannot be deleted (unacked outbox rows
  // while the queue is stuck) would otherwise re-arm every minute and re-read the same rows forever;
  // the daily run picks up again once those rows are acked.
  return { deleted, more: deleted > 0, rowsRead };
}

/**
 * Delete idempotency rows older than 7 days and acked outbox rows older than 7 days, in bounded
 * batches. Synchronous SQL only (no `await`, no BEGIN/COMMIT): each statement commits on its own,
 * so a run can stop at any point. Safe to call on any DO that has both tables.
 */
export function sweepRetentionSync(
  sql: SqlStorageLike,
  now: number,
  opts: RetentionSweepOptions = {},
): RetentionSweepResult {
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? RETENTION_BATCH_SIZE));
  const maxBatches = Math.max(1, Math.floor(opts.maxBatches ?? RETENTION_MAX_BATCHES));
  const idem = sweepTable(sql, IDEMPOTENCY, now - IDEMPOTENCY_RETENTION_MS, batchSize, maxBatches);
  const out = sweepTable(sql, OUTBOX, now - OUTBOX_ACKED_RETENTION_MS, batchSize, maxBatches);
  return {
    idempotencyDeleted: idem.deleted,
    outboxDeleted: out.deleted,
    more: idem.more || out.more,
    rowsRead: idem.rowsRead + out.rowsRead,
  };
}

/** Next `retention` schedule time after a run. */
export function nextRetentionRunAt(now: number, more: boolean): number {
  return now + (more ? RETENTION_BACKLOG_DELAY_MS : RETENTION_SWEEP_INTERVAL_MS);
}
