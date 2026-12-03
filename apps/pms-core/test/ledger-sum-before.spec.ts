import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SqlStorageLike } from '@hospai/do-runtime';
import { loadLedger, sumLedgerBefore, type LedgerDeps } from '../src/cashier-report.js';
import { addCalendarDays } from './date-helpers.js';
import { BASE, d, putLine, seedCashierHotel, ZONES } from './cashier-report-seed.js';

/**
 * Scaling audit G2: `sumLedgerBefore` is the sum of the lines `loadLedger` dates before a day,
 * computed in SQL with only the lines dated by an instant near that day brought back. It must equal
 * the full-ledger sum for every day, in every time zone, including lines a minute either side of
 * local midnight and tax children whose parent sits on another date.
 */

const MIN = 60_000;

describe('sumLedgerBefore equals the full ledger (G2)', () => {
  for (const tz of ZONES) {
    it(`total, per window, per listed window and net of city ledger (${tz})`, async () => {
      const hotel = await seedCashierHotel(tz, 'sum');
      await runInDurableObject(hotel.stub, async (_i, state) => {
        const sql = state.storage.sql;
        // Lines a minute either side of local midnight on every day, and the padded band's edges
        // (2 days before and 2 days after each midnight), with and without a tax parent.
        let n = 0;
        for (let day = -8; day <= 18; day++) {
          const m = hotel.mid(d(day));
          for (const off of [-2 * 24 * 60 * MIN, -MIN, MIN, 2 * 24 * 60 * MIN - MIN, 2 * 24 * 60 * MIN, 2 * 24 * 60 * MIN + MIN]) {
            n += 1;
            putLine(sql, `edge_${n}`, { w: 'res_g2_a:GUEST', res: 'res_g2_a', code: 'MISC', amount: 7 + n, at: m + off });
            if (n % 3 === 0) {
              putLine(sql, `edge_${n}_t`, {
                w: 'res_g2_a:GUEST', res: 'res_g2_a', code: 'TAX', amount: 3 + n, source: 'TAX', taxOf: `edge_${n}`, at: m + off + 5 * MIN,
              });
            }
            if (n % 5 === 0) {
              // A null-business-date tax child of a parent that has a business date elsewhere.
              putLine(sql, `edge_${n}_p`, { w: 'res_g2_d:GUEST', res: 'res_g2_d', amount: 11 + n, bd: d(day - 6), at: m + off });
              putLine(sql, `edge_${n}_pt`, {
                w: 'res_g2_d:GUEST', res: 'res_g2_d', code: 'TAX', amount: 2 + n, source: 'TAX', taxOf: `edge_${n}_p`, at: m + off,
              });
            }
          }
        }
        const deps: LedgerDeps = { sql: sql as unknown as SqlStorageLike, dateOfInstant: hotel.dateOf };
        const full = loadLedger(deps);
        const clRows = sql
          .exec(`SELECT folio_window_id AS w, kind, amount_minor AS a, business_date AS bd FROM city_ledger_entry`)
          .toArray() as Array<{ w: string | null; kind: string; a: number; bd: string }>;
        const allWindows = [
          ...new Set((sql.exec(`SELECT folio_window_id AS w FROM folio_window`).toArray() as Array<{ w: string }>).map((r) => r.w)),
        ];

        let checked = 0;
        for (let day = -50; day <= 20; day += day < -10 ? 7 : 1) {
          const before = addCalendarDays(BASE, day);
          const dated = full.lines.filter((l) => l.date < before);

          const total = dated.reduce((sum, l) => sum + l.ledger, 0);
          expect(sumLedgerBefore(deps, before), `total before ${before}`).toBe(total);

          const perWindow = new Map<string, { balance: number; firstSeq: number }>();
          for (const l of dated) {
            const cur = perWindow.get(l.windowId);
            if (cur) cur.balance += l.ledger;
            else perWindow.set(l.windowId, { balance: l.ledger, firstSeq: l.seq });
          }
          const nonZero = new Map([...perWindow].filter(([, w]) => w.balance !== 0));
          expect(sumLedgerBefore(deps, before, {}), `non-zero windows before ${before}`).toEqual(nonZero);
          expect(sumLedgerBefore(deps, before, { windowIds: allWindows }), `listed windows before ${before}`).toEqual(perWindow);
          const some = allWindows.filter((_w, i) => i % 2 === 0);
          expect(sumLedgerBefore(deps, before, { windowIds: some }), `half the windows before ${before}`).toEqual(
            new Map([...perWindow].filter(([w]) => some.includes(w))),
          );

          // The guest trial balance: net of the receivables posted to the city ledger up to the day.
          const through = addCalendarDays(before, -1);
          const net = new Map<string, { balance: number; firstSeq: number }>();
          for (const [w, v] of perWindow) {
            const cl = clRows
              .filter((e) => e.w === w && e.kind !== 'payment' && e.bd <= through)
              .reduce((sum, e) => sum + Number(e.a), 0);
            if (v.balance - cl !== 0) net.set(w, { balance: v.balance - cl, firstSeq: v.firstSeq });
          }
          expect(sumLedgerBefore(deps, before, { cityLedgerThrough: through }), `net balances before ${before}`).toEqual(net);
          checked += 1;
        }
        expect(checked).toBeGreaterThan(30);
        // The seed puts real balances on the board, so the equalities above are not all zeros.
        expect(sumLedgerBefore(deps, d(14))).not.toBe(0);
        expect(sumLedgerBefore(deps, d(14), { cityLedgerThrough: d(13) }).size).toBeGreaterThan(2);
      });
    });
  }
});
