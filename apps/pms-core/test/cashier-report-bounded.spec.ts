import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { reportCalls, seedCashierHotel, sweepCalls, ZONES } from './cashier-report-seed.js';
import golden from './cashier-report-bounded.golden.json';

/**
 * Scaling audit G2, characterization: one hotel with the awkward cases (see cashier-report-seed.ts),
 * every cashier report run for several ranges, dates and reservations in three time zones. The
 * outputs are pinned in cashier-report-bounded.golden.json, captured from the full-ledger
 * implementation before the reports were bounded. A report that reads less must still print the
 * same thing.
 *
 * To regenerate the file, empty the zone's entry and read the JSON this test logs between the
 * GOLDEN markers; do that only when a report's output is meant to change.
 */

type Golden = Record<string, Record<string, string>>;
const pinned = golden as Golden;

const wire = (r: unknown): string => {
  // `generatedAt` is the wall clock, nothing else in a report is.
  const { generatedAt: _gen, ...rest } = r as Record<string, unknown>;
  return JSON.stringify(rest);
};

const hash = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};

describe('cashier reports keep their output when they read less (G2)', () => {
  for (const tz of ZONES) {
    it(`prints the pinned rows and totals (${tz})`, async () => {
      const hotel = await seedCashierHotel(tz, 'char');
      const actual: Record<string, string> = {};
      await runInDurableObject(hotel.stub, async (instance) => {
        for (const call of reportCalls()) {
          actual[call.key] = wire(await instance.readCashierReportView(call.reportId, call.params));
        }
        // The sweep is pinned by hash: every day of the data, as a one-day and a two-day range.
        for (const call of sweepCalls()) {
          actual[call.key] = await hash(wire(await instance.readCashierReportView(call.reportId, call.params)));
        }
      });
      const expected = pinned[tz];
      if (!expected || Object.keys(expected).length === 0) {
        console.log(`GOLDEN-BEGIN ${tz}\n${JSON.stringify(actual)}\nGOLDEN-END ${tz}`);
      }
      expect(Object.keys(actual).sort()).toEqual(Object.keys(expected ?? {}).sort());
      for (const [key, value] of Object.entries(actual)) {
        expect(value, key).toBe(expected![key]);
      }
    });
  }

  it('the seed really exercises each report (a pinned empty output would prove nothing)', async () => {
    const hotel = await seedCashierHotel('UTC', 'cover');
    await runInDurableObject(hotel.stub, async (instance) => {
      const rows = async (reportId: string, params: Record<string, string>) => {
        const r = (await instance.readCashierReportView(reportId, params)) as { ok: boolean; rows: unknown[] };
        expect(r.ok).toBe(true);
        return r.rows.length;
      }
      for (const c of reportCalls()) {
        if (c.key.includes('res_unknown')) continue;
        if (c.params.from === '2025-12-16') continue; // the quiet range before everything
        if (c.key.startsWith('cashier_audit user_other') || c.key.includes('CARD')) {
          expect(await rows(c.reportId, c.params), c.key).toBeGreaterThan(0);
        }
      }
      expect(await rows('cashier_audit', { from: '2026-03-06', to: '2026-03-16' })).toBeGreaterThan(8);
      expect(await rows('cashier_corrections', { from: '2026-03-06', to: '2026-03-16' })).toBeGreaterThan(6);
      expect(await rows('cashier_deposit_activity', { from: '2026-03-06', to: '2026-03-16' })).toBeGreaterThan(0);
      expect(await rows('cashier_tax_report', { from: '2026-03-06', to: '2026-03-16' })).toBeGreaterThan(5);
      expect(await rows('cashier_guest_trial_balance', { date: '2026-03-18' })).toBeGreaterThan(2);
      expect(await rows('cashier_open_folio_register', { date: '2026-03-16' })).toBeGreaterThan(2);
      expect(await rows('cashier_detailed_folio', { reservationId: 'res_g2_a' })).toBeGreaterThan(30);
    });
  });
});
