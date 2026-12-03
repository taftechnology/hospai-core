import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { RES, d, putAudit, seedCashierHotel, ZONES } from './cashier-report-seed.js';

/**
 * Scaling audit G2: a cashier report reads what its date range or its reservation needs, not the
 * hotel's history. The hotel gets a few thousand old folio lines, payments, audit rows and
 * city-ledger entries on dates long before the range, then each report runs for a recent range
 * and the rows the DO's SQL cursors hand back (`toArray`) are counted.
 */

const OLD_PAIRS = 1500;
const OLD_PAYMENTS = 1000;
const OLD_AUDIT = 1000;
const OLD_ENTRIES = 500;
/** What a bounded report may read: the recent seed is a couple of hundred rows, the history is 6,000+. */
const LIMIT = 900;

type RowCursor = { toArray(): unknown[] };

async function addHistory(
  hotel: Awaited<ReturnType<typeof seedCashierHotel>>,
): Promise<void> {
  await runInDurableObject(hotel.stub, async (_instance, state) => {
    const sql = state.storage.sql;
    const old = d(-90);
    const oldNoon = hotel.mid(old) + 12 * 3_600_000;
    sql.exec(
      `INSERT INTO folio_window (folio_window_id, reservation_id, kind, status, closed_at)
       VALUES ('res_old:GUEST', 'res_old', 'GUEST', 'CLOSED', 1)`,
    );
    // Charges and their offsetting payments: half dated by business date, half by instant only.
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                               ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at)
       SELECT 'old_a_' || i, 'res_old:GUEST', 'res_old', 'MISC', 100, 'USD', 100, '1', 0, 'DESK',
              CASE WHEN i % 2 = 0 THEN ? ELSE NULL END, ?
         FROM n
       UNION ALL
       SELECT 'old_b_' || i, 'res_old:GUEST', 'res_old', 'MISC', -100, 'USD', -100, '1', 0, 'DESK',
              CASE WHEN i % 2 = 0 THEN ? ELSE NULL END, ?
         FROM n`,
      OLD_PAIRS,
      old,
      oldNoon,
      old,
      oldNoon,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO payment (payment_id, reservation_id, folio_window_id, amount_minor, currency, status, idempotency_key,
                            request_fingerprint, created_at, updated_at, tender_type)
       SELECT 'oldp_' || i, 'res_old', 'res_old:GUEST', 100, 'USD', 'captured', 'k-oldp-' || i, 'fp', 0, 0, 'CARD' FROM n`,
      OLD_PAYMENTS,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                               ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at, payment_id)
       SELECT 'oldp_' || i || ':capture', 'res_old:GUEST', 'res_old', 'PAYMENT', -100, 'USD', -100, '1', 0, 'PAYMENT', ?, ?, 'oldp_' || i
         FROM n`,
      OLD_PAYMENTS,
      old,
      oldNoon,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                               ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at)
       SELECT 'oldp_' || i || ':offset', 'res_old:GUEST', 'res_old', 'MISC', 100, 'USD', 100, '1', 0, 'DESK', ?, ?
         FROM n`,
      OLD_PAYMENTS,
      old,
      oldNoon,
    );
    for (let i = 1; i <= OLD_AUDIT; i++) {
      putAudit(sql, {
        at: oldNoon + i * 1000,
        command: i % 3 === 0 ? 'folio.refund' : 'folio.capture',
        entity: `oldp_${i}`,
        shift: 'sh1',
        res: 'res_old',
      });
    }
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO city_ledger_entry (entry_id, account_id, reservation_id, folio_window_id, kind, amount_minor, currency,
                                      business_date, source, reference, created_at)
       SELECT 'old_e_' || i, 'acct_Co_A', NULL, NULL, CASE WHEN i % 2 = 0 THEN 'charge' ELSE 'payment' END, 100, 'USD', ?, 'desk', NULL, 0
         FROM n`,
      OLD_ENTRIES,
      old,
    );
  });
}

type Measured = { reportId: string; rows: number; output: number };

/** Runs one report with a counter on every cursor the DO's SQL hands back. */
async function measure(
  hotel: Awaited<ReturnType<typeof seedCashierHotel>>,
  reportId: string,
  params: Record<string, string>,
): Promise<Measured> {
  return runInDurableObject(hotel.stub, async (instance, state) => {
    const target = state.storage.sql as unknown as { exec: (q: string, ...b: unknown[]) => RowCursor };
    const original = target.exec;
    let rows = 0;
    target.exec = function (this: unknown, q: string, ...b: unknown[]): RowCursor {
      const cur = original.call(state.storage.sql, q, ...b);
      return new Proxy(cur, {
        get(t, prop) {
          if (prop === 'toArray') {
            return () => {
              const r = t.toArray();
              rows += r.length;
              return r;
            };
          }
          const v = Reflect.get(t, prop);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
    };
    try {
      const result = (await instance.readCashierReportView(reportId, params)) as { ok: boolean; rows?: unknown[] };
      expect(result.ok, `${reportId}: ${JSON.stringify(result).slice(0, 200)}`).toBe(true);
      return { reportId, rows, output: result.rows?.length ?? 0 };
    } finally {
      target.exec = original;
    }
  });
}

describe('cashier reports read a range, not the history (G2)', () => {
  for (const tz of [ZONES[0], ZONES[2]]) {
    it(`each report for a recent range or reservation reads few rows (${tz})`, async () => {
      const hotel = await seedCashierHotel(tz, 'scale');
      await addHistory(hotel);
      const range = { from: d(8), to: d(11) };
      const calls: Array<[string, Record<string, string>]> = [
        ['cashier_audit', range],
        ['cashier_corrections', range],
        ['cashier_deposit_activity', range],
        ['cashier_tax_report', range],
        ['cashier_trial_balance', range],
        ['cashier_guest_trial_balance', { date: d(11) }],
        ['cashier_open_folio_register', { date: d(11) }],
        ['cashier_detailed_folio', { reservationId: RES.D }],
      ];
      const results: Measured[] = [];
      for (const [id, params] of calls) results.push(await measure(hotel, id, params));
      console.log(`ROWS-READ ${tz} ${results.map((r) => `${r.reportId}=${r.rows}`).join(' ')}`);
      expect(results.filter((r) => r.rows >= LIMIT).map((r) => `${r.reportId} read ${r.rows} rows`)).toEqual([]);
    });
  }
});
