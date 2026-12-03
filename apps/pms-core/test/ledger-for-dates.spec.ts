import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SqlStorageLike } from '@hospai/do-runtime';
import { buildJournalSnapshot } from '../src/accounting-journal.js';
import * as cashier from '../src/cashier-report.js';
import { loadLedger, loadPayments, tenderOfLine, type Ledger, type LedgerDeps } from '../src/cashier-report.js';
import { addCalendarDays, propertyToday } from './date-helpers.js';
import { provisionedPropertyStub } from './guest-helpers.js';

/**
 * Scaling audit G1: `loadLedgerForDates` loads only the lines a night-audit day needs (the lines whose
 * report date is in the range, plus the lines they reference), and must agree with `loadLedger` on
 * every line it returns.
 */

type LoadForDates = (deps: LedgerDeps, from: string, to: string) => Ledger;
const loadLedgerForDates = (cashier as unknown as { loadLedgerForDates: LoadForDates }).loadLedgerForDates;
const loadPaymentsFor = loadPayments as unknown as (
  deps: { sql: SqlStorageLike },
  ids?: Iterable<string>,
) => ReturnType<typeof loadPayments>;

const ZONES = ['Asia/Kolkata', 'America/Los_Angeles', 'UTC'] as const;

function formatter(timeZone: string): (ms: number) => string {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ms) => f.format(new Date(ms));
}

/** The first instant of local date `date` in the zone (scans minute by minute around UTC midnight). */
function localMidnight(dateOf: (ms: number) => string, date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  let ms = Date.UTC(y!, m! - 1, d!) - 15 * 3_600_000;
  for (; ms < Date.UTC(y!, m! - 1, d!) + 15 * 3_600_000; ms += 60_000) {
    if (dateOf(ms) === date) return ms;
  }
  throw new Error(`no instant for ${date}`);
}

type Sql = Parameters<Parameters<typeof runInDurableObject>[1]>[1]['storage']['sql'];

let seq = 0;
function seedBase(sql: Sql, tz: string, base: string) {
  const dateOf = formatter(tz);
  const mid = (d: string) => localMidnight(dateOf, d);
  const noon = (d: string) => mid(d) + 12 * 3_600_000;
  const MIN = 60_000;
  sql.exec(
    `INSERT INTO folio_window (folio_window_id, reservation_id, kind, status) VALUES ('w1', 'r1', 'GUEST', 'OPEN')`,
  );
  sql.exec(
    `INSERT INTO folio_window (folio_window_id, reservation_id, kind, status) VALUES ('w2', 'r1', 'MASTER', 'OPEN')`,
  );
  for (const [id, tender] of [['p1', 'CARD'], ['p2', 'CASH']] as const) {
    sql.exec(
      `INSERT INTO payment (payment_id, reservation_id, folio_window_id, amount_minor, currency, status, idempotency_key,
                            request_fingerprint, created_at, updated_at, tender_type)
       VALUES (?, 'r1', 'w1', 5000, 'USD', 'captured', ?, 'fp', 0, 0, ?)`,
      id,
      `k-${id}`,
      tender,
    );
  }
  const put = (
    id: string,
    o: {
      w?: string;
      code?: string;
      amount?: number;
      source?: string | null;
      bd?: string | null;
      at: number;
      pay?: string | null;
      taxOf?: string | null;
      splitOf?: string | null;
    },
  ) => {
    seq += 1;
    sql.exec(
      `INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                               ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, split_of, created_at,
                               payment_id, tax_of)
       VALUES (?, ?, 'r1', ?, ?, 'USD', ?, '1', 0, ?, ?, ?, ?, ?, ?)`,
      id,
      o.w ?? 'w1',
      o.code ?? 'MISC',
      o.amount ?? 100 + seq,
      o.amount ?? 100 + seq,
      o.source ?? null,
      o.bd ?? null,
      o.splitOf ?? null,
      o.at,
      o.pay ?? null,
      o.taxOf ?? null,
    );
  };
  const D = base;
  // Several dates, business date set.
  put('a1', { bd: addCalendarDays(D, -2), at: mid(addCalendarDays(D, -2)) + 60 * MIN });
  put('a2', { bd: D, at: mid(D) + 5 * 60 * MIN, w: 'w2' });
  put('a3', { bd: addCalendarDays(D, 1), at: mid(addCalendarDays(D, 1)) + 5 * 60 * MIN });
  // NULL business date around local midnight.
  put('n_before', { at: mid(D) - MIN });
  put('n_after', { at: mid(D) + MIN });
  put('n_end', { at: mid(addCalendarDays(D, 1)) - MIN });
  put('n_next', { at: mid(addCalendarDays(D, 1)) + MIN });
  // Tax child of a parent dated D but created on D+1 (night-audit style).
  put('P1', { code: 'ROOM', source: 'NIGHT_AUDIT', bd: D, at: mid(addCalendarDays(D, 1)) + 2 * 60 * MIN });
  put('T1', { source: 'TAX', taxOf: 'P1', at: mid(addCalendarDays(D, 1)) + 2 * 60 * MIN });
  // Tax child created on D whose parent is dated D-30.
  const old = addCalendarDays(D, -30);
  put('P2', { code: 'ROOM', source: 'NIGHT_AUDIT', bd: old, at: noon(old) });
  put('T2', { source: 'TAX', taxOf: 'P2', at: mid(D) + 3 * 60 * MIN });
  // Reversals: a split reversal of a tax child (the child itself is dated elsewhere), a transfer reversal of a plain line.
  put('SR1', { source: 'SPLIT_REVERSAL', splitOf: 'T1', bd: D, at: mid(D) + 6 * 60 * MIN });
  put('SR2', { source: 'SPLIT_REVERSAL', splitOf: 'T2', bd: D, at: mid(D) + 7 * 60 * MIN });
  put('TR1', { source: 'TRANSFER_REVERSAL', splitOf: 'a1', bd: D, at: mid(D) + 8 * 60 * MIN });
  // Payments: a capture weeks earlier, a payment-less middle line, and refunds on D chaining 1 to 3 hops back.
  const c0 = addCalendarDays(D, -20);
  put('C0', { code: 'PAYMENT', source: 'PAYMENT', pay: 'p1', amount: -5000, bd: c0, at: noon(c0) });
  put('C1', { code: 'PAYMENT', source: 'PAYMENT_REFUND', splitOf: 'C0', amount: 700, bd: addCalendarDays(D, -15), at: noon(addCalendarDays(D, -15)) });
  put('R1', { code: 'PAYMENT', source: 'CHARGEBACK', splitOf: 'C1', amount: 300, bd: D, at: mid(D) + 9 * 60 * MIN });
  put('R2', { code: 'PAYMENT', source: 'PAYMENT_REFUND', splitOf: 'C0', amount: 200, bd: D, at: mid(D) + 10 * 60 * MIN });
  put('C2', { code: 'PAYMENT', source: 'PAYMENT', pay: 'p2', amount: -2500, bd: D, at: mid(D) + 11 * 60 * MIN });
  // Same two cases with a NULL business date, so they are picked by created_at.
  put('R3', { code: 'PAYMENT', source: 'PAYMENT_REFUND', splitOf: 'C1', amount: 50, at: mid(D) + 12 * 60 * MIN });
  return { dateOf, mid };
}

const eachZone = (name: string, fn: (tz: string) => Promise<void>) => {
  for (const tz of ZONES) it(`${name} (${tz})`, () => fn(tz));
};

describe('loadLedgerForDates (scaling audit G1)', () => {
  eachZone('day ledgers equal the full ledger filtered to that date', async (tz) => {
    const base = addCalendarDays(propertyToday('UTC'), -3);
    const { stub } = await provisionedPropertyStub(`lfd-${crypto.randomUUID()}`, tz, 'USD');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      const { dateOf } = seedBase(sql, tz, base);
      const deps: LedgerDeps = { sql: sql as unknown as SqlStorageLike, dateOfInstant: dateOf };
      const full = loadLedger(deps);
      const allPayments = loadPayments(deps);

      const dates = [-30, -20, -15, -5, -2, -1, 0, 1, 5].map((n) => addCalendarDays(base, n));
      for (const d of dates) {
        const day = loadLedgerForDates(deps, d, d);
        expect(day.lines, `lines of ${d}`).toEqual(full.lines.filter((l) => l.date === d));
        for (const l of day.lines) expect(day.byId.get(l.id)).toBe(l);
        const ids = [...day.byId.values()].map((l) => l.paymentId).filter((p): p is string => p != null);
        const payments = loadPaymentsFor(deps, ids);
        for (const l of day.lines.filter((x) => x.code === 'PAYMENT')) {
          const expected = tenderOfLine(full.byId.get(l.id)!, full.byId, allPayments);
          expect(tenderOfLine(l, day.byId, payments), `tender of ${l.id} on ${d}`).toBe(expected);
        }
        const input = {
          sql: sql as unknown as SqlStorageLike,
          businessDate: d,
          currency: 'USD',
          dateOfInstant: dateOf,
          advanceClosingMinor: 0,
          previousAdvanceClosingMinor: 0,
        };
        expect(buildJournalSnapshot({ ...input, ledger: day, payments } as never), `journal of ${d}`).toEqual(
          buildJournalSnapshot({ ...input, ledger: full }),
        );
      }

      // The cases the seed is for.
      const on = (d: string) => loadLedgerForDates(deps, d, d).lines.map((l) => l.id);
      const D = base;
      expect(on(D)).toEqual(expect.arrayContaining(['n_after', 'n_end', 'T1', 'SR1', 'SR2', 'TR1', 'R1', 'R2', 'R3', 'C2']));
      expect(on(D)).not.toContain('n_before');
      expect(on(D)).not.toContain('T2');
      expect(on(addCalendarDays(D, -30))).toEqual(expect.arrayContaining(['P2', 'T2']));
      expect(on(addCalendarDays(D, -1))).toContain('n_before');
      expect(on(addCalendarDays(D, -5))).toEqual([]);
      const d0 = loadLedgerForDates(deps, D, D);
      expect(d0.lines.find((l) => l.id === 'SR2')!.tax).toBe(true);
      expect(d0.lines.find((l) => l.id === 'TR1')!.tax).toBe(false);
      expect(d0.byId.has('C0')).toBe(true);
      expect(d0.lines.some((l) => l.id === 'C0')).toBe(false);
      expect(tenderOfLine(d0.lines.find((l) => l.id === 'R1')!, d0.byId, loadPaymentsFor(deps, ['p1']))).toBe('CARD');

      // A range.
      const from = addCalendarDays(D, -2);
      const to = addCalendarDays(D, 1);
      expect(loadLedgerForDates(deps, from, to).lines).toEqual(
        full.lines.filter((l) => l.date >= from && l.date <= to),
      );
    });
  });

  it('loadPayments with ids returns only those, and chunks long id lists', async () => {
    const { stub } = await provisionedPropertyStub(`lfd-pay-${crypto.randomUUID()}`, 'UTC', 'USD');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      seedBase(sql, 'UTC', addCalendarDays(propertyToday('UTC'), -3));
      const deps = { sql: sql as unknown as SqlStorageLike };
      expect([...loadPaymentsFor(deps, ['p2']).keys()]).toEqual(['p2']);
      expect([...loadPaymentsFor(deps, []).keys()]).toEqual([]);
      expect([...loadPaymentsFor(deps).keys()].sort()).toEqual(['p1', 'p2']);
      const many = Array.from({ length: 250 }, (_, i) => `nope_${i}`).concat(['p1']);
      expect([...loadPaymentsFor(deps, many).keys()]).toEqual(['p1']);
    });
  });

  it('materialises only the day and what it references out of thousands of old lines', async () => {
    const base = addCalendarDays(propertyToday('UTC'), -3);
    const { stub } = await provisionedPropertyStub(`lfd-size-${crypto.randomUUID()}`, 'UTC', 'USD');
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      const { dateOf } = seedBase(sql, 'UTC', base);
      const old = addCalendarDays(base, -60);
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                                 ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at)
         SELECT 'bulk_' || i, 'w1', 'r1', 'MISC', 100, 'USD', 100, '1', 0, 'DESK',
                CASE WHEN i % 2 = 0 THEN ? ELSE NULL END, ?
           FROM n`,
        old,
        Date.UTC(Number(old.slice(0, 4)), Number(old.slice(5, 7)) - 1, Number(old.slice(8, 10))) + 3_600_000,
      );
      const counter = { rows: 0 };
      const real = sql as unknown as { exec(q: string, ...b: unknown[]): any };
      const counting: SqlStorageLike = {
        exec(q: string, ...b: unknown[]) {
          const cur = real.exec(q, ...b);
          if (!/folio_line/i.test(q)) return cur;
          return {
            toArray() {
              const rows = cur.toArray() as unknown[];
              counter.rows += rows.length;
              return rows;
            },
          };
        },
      };
      const day = loadLedgerForDates({ sql: counting, dateOfInstant: dateOf }, base, base);
      expect(day.lines.length).toBeGreaterThan(5);
      expect(counter.rows).toBeLessThan(200);
      counter.rows = 0;
      loadLedger({ sql: counting, dateOfInstant: dateOf });
      expect(counter.rows).toBeGreaterThan(3000);
    });
  });
});
