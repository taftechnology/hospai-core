import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SqlStorageLike } from '@hospai/do-runtime';
import { drainOutbox, outboxBacklogSnapshot } from '@hospai/do-runtime';
import {
  loadLedgerForDates,
  loadLedgerForReservation,
  sumLedgerBefore,
  type LedgerDeps,
} from '../src/cashier-report.js';
import { STAY_IN_WINDOW_SQL, stayInWindowBinds } from '../src/overstay.js';
import { provisionedPropertyStub } from './fixtures.js';
import { addCalendarDays } from './date-helpers.js';

/**
 * Scaling audit G4, PropertyDO v60 (2026-12-07): the hot reads of a hotel with years of history must
 * be index lookups, not table scans. Each test seeds a history in a real PropertyDO, then asks SQLite
 * for the plan of the real query. Queries that live inside `property-do.ts` are copied here and
 * marked with their site; queries in `cashier-report.ts` are captured by running the real function.
 * `EXPLAIN QUERY PLAN` ignores table size, so the volumes only keep the rows honest.
 */

type Sql = Parameters<Parameters<typeof runInDurableObject>[1]>[1]['storage']['sql'];

const BUSINESS_DATE = '2026-12-06';
const OLD = '2025-06-15';
const DAY = 86_400_000;
const mid = (date: string): number => Date.parse(`${date}T00:00:00Z`);

function plan(sql: Sql, query: string, ...bindings: unknown[]): string {
  return sql
    .exec(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
    .toArray()
    .map((r) => String((r as { detail: string }).detail))
    .join(' | ');
}

/** Wraps the DO's sql so a real function's statements can be replayed under EXPLAIN. */
function spy(sql: Sql): { sql: SqlStorageLike; seen: Array<{ query: string; bindings: unknown[] }> } {
  const seen: Array<{ query: string; bindings: unknown[] }> = [];
  const wrapped = {
    exec(query: string, ...bindings: unknown[]) {
      seen.push({ query, bindings });
      return sql.exec(query, ...bindings);
    },
  } as unknown as SqlStorageLike;
  return { sql: wrapped, seen };
}

function plansOf(sql: Sql, seen: Array<{ query: string; bindings: unknown[] }>, table: RegExp): string[] {
  return seen.filter((s) => table.test(s.query)).map((s) => plan(sql, s.query, ...s.bindings));
}

/** A hotel with ~3 years of reservations, ledger, payments, audit rows and outbox rows. */
async function seedHistory(sql: Sql): Promise<void> {
  const fromMs = mid('2023-12-07');
  sql.exec(`INSERT INTO shift (shift_id, cashier_user_id, business_date, opened_at, opening_float, status, created_at, updated_at)
            VALUES ('sh_hist', 'u1', '2025-06-15', 1, 0, 'CLOSED', 1, 1)`);
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 3999)
     INSERT INTO reservation (reservation_id, room_type_id, guest_ref, pii_key_id, arrival_date, departure_date, status,
                              adults, children, created_at, updated_at, checked_out_business_date)
     SELECT 'res_h' || i, 'rt1', 'g' || (i % 900), 'k', date(?, '+' || (i % 1000) || ' days'),
            date(?, '+' || ((i % 1000) + 2) || ' days'),
            CASE WHEN i % 1000 < 995 THEN 'checked_out' WHEN i % 1000 < 998 THEN 'checked_in' ELSE 'confirmed' END,
            1, 0, 1, 1,
            CASE WHEN i % 1000 < 995 THEN date(?, '+' || ((i % 1000) + 2) || ' days') ELSE NULL END
       FROM n`,
    '2023-12-07',
    '2023-12-07',
    '2023-12-07',
  );
  sql.exec(`INSERT INTO folio_window (folio_window_id, reservation_id, kind, status) VALUES ('res_h1:GUEST', 'res_h1', 'GUEST', 'CLOSED')`);
  // Dated lines: one per day-bucket, many reservations; undated lines (manual charges); payments.
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5999)
     INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                             ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at)
     SELECT 'hist_d_' || i, 'res_h1:GUEST', 'res_h' || (i % 4000), 'MISC', 100, 'USD', 100, '1', 0, 'DESK',
            date(?, '+' || (i % 1000) || ' days'), ? + (i % 1000) * ?
       FROM n`,
    '2023-12-07',
    fromMs,
    DAY,
  );
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999)
     INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                             ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at)
     SELECT 'hist_u_' || i, 'res_h1:GUEST', 'res_h' || (i % 4000), 'MISC', 50, 'USD', 50, '1', 0, 'DESK',
            NULL, ? + (i % 1000) * ?
       FROM n`,
    fromMs,
    DAY,
  );
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1499)
     INSERT INTO payment (payment_id, reservation_id, folio_window_id, amount_minor, currency, status, idempotency_key,
                          request_fingerprint, created_at, updated_at, tender_type, shift_id)
     SELECT 'hist_p_' || i, 'res_h' || i, 'res_h1:GUEST', 100, 'USD', 'captured', 'k-hist-p-' || i, 'fp', 1, 1, 'CASH',
            CASE WHEN i % 3 = 0 THEN 'sh_hist' ELSE NULL END
       FROM n`,
  );
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2999)
     INSERT INTO audit_log (at, actor, command_id, entity_type, entity_id, after_json, shift_id, reservation_id, created_at)
     SELECT ? + (i % 1000) * ?, 'u1', CASE WHEN i % 3 = 0 THEN 'folio.capture' ELSE 'reservations.check_in' END,
            CASE WHEN i % 3 = 0 THEN 'payment' ELSE 'reservation' END,
            CASE WHEN i % 3 = 0 THEN 'hist_p_' || (i % 1500) ELSE 'res_h' || (i % 4000) END,
            '{}', NULL, 'res_h' || (i % 4000), 1
       FROM n`,
    fromMs,
    DAY,
  );
  // Outbox: a long acked prefix (a stuck retention sweep) and a small unacked tail.
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2999)
     INSERT INTO outbox (event_id, event_type, payload, acked, created_at)
     SELECT 'ev_hist_' || i, 'reservation.status_changed', '{}', CASE WHEN i < 2990 THEN 1 ELSE 0 END, 1000 + i FROM n`,
  );
}

const noFullScan = (text: string, table: RegExp): void => {
  expect(text, text).not.toMatch(new RegExp(`SCAN (${table.source})(?! USING)`));
};

describe('scaling audit G4 v60: PropertyDO indexes', () => {
  it('outbox: the drain, the backlog count and the oldest-unacked read use outbox_unacked_idx', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-outbox', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      // Real functions, real statements (`packages/do-runtime/src/outbox.ts`).
      const { sql: spied, seen } = spy(sql);
      const drained = drainOutbox(spied, { source: { service: 'pms-core', propertyId: 'scale-v60-outbox' } as never });
      outboxBacklogSnapshot(spied);
      expect(drained.rows).toHaveLength(10);
      const plans = plansOf(sql, seen, /FROM outbox/);
      expect(plans).toHaveLength(3);
      for (const p of plans) {
        expect(p, p).toMatch(/USING (COVERING )?INDEX outbox_unacked_idx/);
        expect(p, p).not.toMatch(/SCAN outbox(?! USING)/);
      }
      // The ack and the retention sweep's delete stay on the primary key / the partial index.
      expect(plan(sql, `UPDATE outbox SET acked = 1 WHERE seq <= ? AND acked = 0`, 5)).toMatch(/INDEX outbox_unacked_idx|INTEGER PRIMARY KEY/);
    });
  });

  it('folio_line: business-date reads use folio_line_business_date_idx', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-folio-date', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      const queries: Array<[string, string]> = [
        // property-do.ts: night audit revenue rows.
        [`SELECT charge_code, source, COALESCE(SUM(ledger_amount_minor), 0) AS total FROM folio_line WHERE business_date = ? GROUP BY charge_code, source`, 'folio_line'],
        // property-do.ts: night audit tender rows.
        [`SELECT f.folio_line_id, f.txn_currency, f.source, f.amount_minor, f.ledger_amount_minor, p.tender_type
            FROM folio_line f LEFT JOIN payment p ON p.payment_id = f.payment_id
           WHERE f.business_date = ? AND f.charge_code = 'PAYMENT'`, 'f'],
        // manager-report.ts: source mix revenue.
        [`SELECT COALESCE(r.source_code, ?) AS code, COALESCE(SUM(f.ledger_amount_minor), 0) AS total
            FROM folio_line f LEFT JOIN reservation r ON r.reservation_id = f.reservation_id
           WHERE f.business_date = ? AND f.charge_code = 'ROOM' AND f.source IN ('NIGHT_AUDIT', 'SPLIT_REVERSAL') GROUP BY code`, 'f'],
        // property-do.ts: unattributed cash for a business date.
        [`SELECT COUNT(*) AS n FROM payment p JOIN folio_line fl ON fl.payment_id = p.payment_id AND fl.charge_code = 'PAYMENT'
           WHERE p.tender_type = 'CASH' AND p.status = 'captured' AND p.shift_id IS NULL AND fl.business_date = ?`, 'fl'],
      ];
      for (const [q, alias] of queries) {
        const bindings = q.includes('COALESCE(r.source_code, ?)') ? ['none', BUSINESS_DATE] : [BUSINESS_DATE];
        const p = plan(sql, q, ...bindings);
        expect(p, p).toMatch(/INDEX folio_line_business_date_idx \(business_date=\?\)/);
        noFullScan(p, new RegExp(`${alias}|folio_line`));
      }
    });
  });

  it('folio_line: the report ledger loads (dated, undated and tax-child candidates) are index lookups', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-folio-ledger', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      const mk = (): { deps: LedgerDeps; seen: Array<{ query: string; bindings: unknown[] }> } => {
        const s = spy(sql);
        const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
        return { deps: { sql: s.sql, dateOfInstant: (ms) => f.format(new Date(ms)) }, seen: s.seen };
      };

      const day = mk();
      loadLedgerForDates(day.deps, OLD, OLD);
      const dayPlans = plansOf(sql, day.seen, /FROM folio_line/);
      expect(dayPlans.length).toBeGreaterThan(0);
      const candidate = dayPlans.find((p) => /MULTI-INDEX OR|folio_line_business_date_idx/.test(p) || /SCAN fl/.test(p));
      expect(candidate, dayPlans.join('\n')).toMatch(/folio_line_business_date_idx/);
      expect(candidate, dayPlans.join('\n')).toMatch(/folio_line_undated_idx/);
      for (const p of dayPlans) noFullScan(p, /fl|folio_line|p/);

      const week = mk();
      loadLedgerForDates(week.deps, addCalendarDays(OLD, -3), OLD);
      for (const p of plansOf(sql, week.seen, /FROM folio_line/)) noFullScan(p, /fl|folio_line|p/);
    });
  });

  it('folio_line: the band query of sumLedgerBefore does not scan the undated index or the table', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-folio-band', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      const s = spy(sql);
      const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
      const deps: LedgerDeps = { sql: s.sql, dateOfInstant: (ms) => f.format(new Date(ms)) };
      sumLedgerBefore(deps, BUSINESS_DATE);
      const isBand = (x: { query: string }): boolean =>
        /fl\.business_date IS NULL AND fl\.created_at >= \?/.test(x.query) && !/SUM\(/.test(x.query);
      const whole = s.seen.filter(isBand);
      expect(whole).toHaveLength(1);
      const p = plan(sql, whole[0]!.query, ...whole[0]!.bindings);
      // Both halves of the UNION seek the undated index; neither scans folio_line.
      expect(p.match(/folio_line_undated_idx \(created_at>\? AND created_at<\?\)/g), p).toHaveLength(2);
      expect(p, p).not.toMatch(/SCAN (fl|p)/);

      // Restricted to windows (the trial balance), the window index bounds it instead.
      s.seen.length = 0;
      sumLedgerBefore(deps, BUSINESS_DATE, { windowIds: ['res_h1:GUEST'] });
      const limited = s.seen.filter(isBand);
      expect(limited).toHaveLength(1);
      const q = plan(sql, limited[0]!.query, ...limited[0]!.bindings);
      expect(q, q).not.toMatch(/SCAN (fl|p)/);
    });
  });

  it('folio_line: a reservation\'s lines and balance use folio_line_reservation_idx', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-folio-res', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      const s = spy(sql);
      const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
      loadLedgerForReservation({ sql: s.sql, dateOfInstant: (ms) => f.format(new Date(ms)) }, 'res_h7');
      const [first] = plansOf(sql, s.seen, /fl\.reservation_id = \?/);
      expect(first, String(first)).toMatch(/INDEX folio_line_reservation_idx \(reservation_id=\?\)/);
      for (const q of [
        // property-do.ts: balance of a reservation at check-out hold capture.
        `SELECT COALESCE(SUM(ledger_amount_minor), 0) AS balance FROM folio_line WHERE reservation_id = ?`,
        // property-do.ts: every line of a reservation (split / transfer guards).
        `SELECT fl.folio_line_id, fl.folio_window_id, fl.charge_code, fl.amount_minor, fl.ledger_amount_minor, fl.source, fl.business_date, fl.tax_of, fl.split_of FROM folio_line fl WHERE fl.reservation_id = ?`,
      ]) {
        expect(plan(sql, q, 'res_h7')).toMatch(/INDEX folio_line_reservation_idx \(reservation_id=\?\)/);
      }
    });
  });

  it('reservation: checked_out_business_date reads use reservation_checked_out_idx', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-res-co', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      for (const q of [
        // manager-report.ts, audit-report.ts: departures of a business date.
        `SELECT COUNT(*) AS n FROM reservation WHERE checked_out_business_date = ?`,
        // property-do.ts: night audit departed_with_balance and the folio hold sweep candidates.
        `SELECT r.reservation_id FROM reservation r
          WHERE r.status = 'checked_out' AND r.checked_out_business_date = ?
            AND (SELECT COALESCE(SUM(fl.ledger_amount_minor), 0) FROM folio_line fl
                  INNER JOIN folio_window fw ON fw.folio_window_id = fl.folio_window_id
                  WHERE fw.reservation_id = r.reservation_id AND fw.kind = 'GUEST') > 0`,
      ]) {
        const p = plan(sql, q, BUSINESS_DATE);
        expect(p, p).toMatch(/INDEX reservation_checked_out_idx \(checked_out_business_date=\?\)/);
        expect(p, p).not.toMatch(/SCAN (reservation|r)(?! USING)/);
      }
    });
  });

  it('reservation: the Room Plan stay window uses reservation_live_arrival_idx, not the arrival index', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-res-plan', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      // property-do.ts (Room Plan blocks): `STAY_IN_WINDOW_SQL` is the real constant.
      const q = `SELECT reservation_id, room_type_id, guest_ref, arrival_date, departure_date, status, room_id
                   FROM reservation
                  WHERE status IN ('pending', 'confirmed', 'checked_in')
                    AND ${STAY_IN_WINDOW_SQL}`;
      const p = plan(sql, q, ...stayInWindowBinds('2026-12-07', '2026-12-13', '2026-12-07', '2026-12-08'));
      expect(p, p).toMatch(/INDEX reservation_live_arrival_idx \(arrival_date<\?\)/);
      expect(p, p).not.toMatch(/reservation_arrival_idx/);
    });
  });

  it('audit_log: lookups by entity_id use audit_log_entity_idx', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-audit', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      const ids = Array.from({ length: 40 }, (_, i) => `hist_p_${i * 3}`);
      const list = ids.map(() => '?').join(',');
      const cases: Array<[string, unknown[]]> = [
        // cashier-report.ts: refund audit rows of the payments a report names.
        [`SELECT seq, at, actor, command_id, entity_id, after_json, shift_id, reservation_id FROM audit_log
           WHERE command_id = 'folio.refund' AND entity_id IN (${list}) ORDER BY seq`, ids],
        // property-do.ts: history of a provisional exception.
        [`SELECT at, actor, command_id, after_json FROM audit_log
           WHERE entity_type = 'provisional_exception' AND entity_id = ? ORDER BY at ASC, seq ASC`, ['exc_1']],
        // property-do.ts: note limit per exception.
        [`SELECT COUNT(*) AS n FROM audit_log WHERE entity_type = 'provisional_exception' AND entity_id = ? AND command_id = ?`, ['exc_1', 'x']],
        // audit-report.ts: who started the night audit run of a date.
        [`SELECT actor, at FROM audit_log WHERE command_id = 'night_audit.run' AND entity_type = 'night_audit_run' AND entity_id = ? ORDER BY seq LIMIT 1`, [BUSINESS_DATE]],
      ];
      for (const [q, bindings] of cases) {
        const p = plan(sql, q, ...bindings);
        expect(p, p).toMatch(/INDEX audit_log_entity_idx \(entity_id=\?\)/);
        expect(p, p).not.toMatch(/SCAN audit_log/);
      }
      // cashier-report.ts: payment-side audit rows named by the day's ledger lines (real function).
      const named = `WITH cand AS MATERIALIZED (SELECT fl.folio_line_id AS id, fl.payment_id AS payment_id FROM folio_line fl WHERE fl.business_date = ?)
                     SELECT seq FROM audit_log WHERE command_id IN ('folio.capture', 'folio.refund')
                        AND entity_id IN (SELECT id FROM cand UNION SELECT payment_id FROM cand WHERE payment_id IS NOT NULL)`;
      const p = plan(sql, named, OLD);
      expect(p, p).toMatch(/INDEX audit_log_entity_idx/);
    });
  });

  it('payment: shift reads use payment_shift_idx', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-pay', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      await seedHistory(sql);
      for (const q of [
        // property-do.ts: cash payments attributed to a shift.
        `SELECT COUNT(*) AS n FROM payment WHERE shift_id = ? AND tender_type = 'CASH' AND status = 'captured'`,
        // property-do.ts: expected cash of a shift at close.
        `SELECT COALESCE(SUM(ABS(fl.ledger_amount_minor)), 0) AS total FROM payment p
           JOIN folio_line fl ON fl.payment_id = p.payment_id AND fl.charge_code = 'PAYMENT'
          WHERE p.shift_id = ? AND p.tender_type = 'CASH' AND p.status = 'captured'`,
        // property-do.ts: tender totals of a shift.
        `SELECT p.tender_type AS tender_type, COALESCE(SUM(ABS(fl.ledger_amount_minor)), 0) AS total FROM payment p
           JOIN folio_line fl ON fl.payment_id = p.payment_id AND fl.charge_code = 'PAYMENT'
          WHERE p.shift_id = ? AND p.status = 'captured' GROUP BY p.tender_type`,
      ]) {
        const p = plan(sql, q, 'sh_hist');
        expect(p, p).toMatch(/INDEX payment_shift_idx \(shift_id=\?\)/);
        expect(p, p).not.toMatch(/SCAN (payment|p)(?! USING)/);
      }
    });
  });

  it('every v60 index exists, and the planner never needs the dropped candidates', async () => {
    const { stub } = await provisionedPropertyStub('scale-v60-names', 'Asia/Kolkata', 'INR');
    await runInDurableObject(stub, async (_i, state) => {
      const names = (state.storage.sql
        .exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'`)
        .toArray() as Array<{ name: string }>).map((r) => r.name);
      for (const n of [
        'outbox_unacked_idx',
        'folio_line_business_date_idx',
        'folio_line_undated_idx',
        'folio_line_reservation_idx',
        'reservation_checked_out_idx',
        'reservation_live_arrival_idx',
        'audit_log_entity_idx',
        'payment_shift_idx',
      ]) {
        expect(names, n).toContain(n);
      }
      // Measured and dropped (docs/audit/2026-12-02-scaling-audit.md, G4 status): the planner already
      // bounds `departure_date > ?` with reservation_departure_idx, `command_id` is never looked up
      // without `at`, `entity_id` or `reservation_id`, and a full (status, arrival_date) index turns
      // three report queries into multi-index ORs over every checked-out stay.
      for (const n of ['reservation_stay_idx', 'audit_log_command_idx', 'reservation_status_arrival_idx', 'outbox_acked_seq_idx']) {
        expect(names, n).not.toContain(n);
      }
    });
  });
});
