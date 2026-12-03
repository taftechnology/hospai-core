import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SqlStorageLike } from '@hospai/do-runtime';
import { buildJournalSnapshot } from '../src/accounting-journal.js';
import { loadLedger } from '../src/cashier-report.js';
import { NIGHT_AUDIT_STEPS } from '../src/property-do.js';
import { ensurePlatformSchema, insertProperty, resetPlatformSchemaGate } from '../src/registry.js';
import { addCalendarDays } from './date-helpers.js';
import { provisionedPropertyStub } from './guest-helpers.js';

/**
 * Scaling audit G1: the SNAPSHOT_REPORTS step must not materialise the hotel's whole folio history.
 * Before the fix it loaded every line twice (the day statistics, then the accounting journal).
 */

const OLD_LINES = 3000;

type RowCursor = { toArray(): unknown[] };

describe('night audit SNAPSHOT_REPORTS reads a day, not the history (G1)', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
  });

  it('materialises few folio_line rows, and the stored journal equals the full-ledger journal', async () => {
    const propertyId = `g1-${crypto.randomUUID()}`;
    const { stub, orgId } = await provisionedPropertyStub(propertyId, 'UTC', 'USD');
    await insertProperty(env, { propertyId, orgId, name: 'G1', jurisdiction: null, timeZone: 'UTC' });
    const d = (await stub.readBusinessDate())!;
    const old = addCalendarDays(d, -60);
    const oldNoon = Date.UTC(Number(old.slice(0, 4)), Number(old.slice(5, 7)) - 1, Number(old.slice(8, 10))) + 12 * 3_600_000;

    const out = await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO folio_window (folio_window_id, reservation_id, kind, status, closed_at)
         VALUES ('g1w', 'g1r', 'GUEST', 'CLOSED', 1)`,
      );
      sql.exec(
        `INSERT INTO payment (payment_id, reservation_id, folio_window_id, amount_minor, currency, status, idempotency_key,
                              request_fingerprint, created_at, updated_at, tender_type)
         VALUES ('g1p', 'g1r', 'g1w', 5000, 'USD', 'captured', 'k', 'fp', 0, 0, 'CARD')`,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                                 ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, created_at)
         SELECT 'old_' || i, 'g1w', 'g1r', 'MISC', 100, 'USD', 100, '1', 0, 'DESK',
                CASE WHEN i % 2 = 0 THEN ? ELSE NULL END, ?
           FROM n`,
        OLD_LINES,
        old,
        oldNoon,
      );
      // The old capture, and today's lines: a charge, a late-dated null line, a refund of the capture.
      const ins = (id: string, code: string, amount: number, source: string, bd: string | null, split: string | null, pay: string | null) =>
        sql.exec(
          `INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                                   ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, split_of, created_at, payment_id)
           VALUES (?, 'g1w', 'g1r', ?, ?, 'USD', ?, '1', 0, ?, ?, ?, ?, ?)`,
          id,
          code,
          amount,
          amount,
          source,
          bd,
          split,
          Date.now(),
          pay,
        );
      ins('cap_old', 'PAYMENT', -5000, 'PAYMENT', old, null, 'g1p');
      ins('today_misc', 'MISC', 1200, 'DESK', d, null, null);
      ins('today_null', 'MISC', 800, 'DESK', null, null, null);
      ins('today_refund', 'PAYMENT', 300, 'PAYMENT_REFUND', d, 'cap_old', null);

      // Steps up to and including SNAPSHOT_REPORTS, on the instance itself.
      const steps = NIGHT_AUDIT_STEPS.slice(0, NIGHT_AUDIT_STEPS.indexOf('SNAPSHOT_REPORTS') + 1);
      expect((await instance.runAuditStep(d, 'PRE_CHECK', { pendingOpenCount: 0 })).status).toBe('COMPLETED');
      for (const step of steps.filter((s) => s !== 'PRE_CHECK' && s !== 'SNAPSHOT_REPORTS')) {
        const r = await instance.runAuditStep(d, step);
        expect(r, `${step}: ${JSON.stringify(r)}`).toMatchObject({ status: 'COMPLETED' });
      }

      // Count the folio_line rows SNAPSHOT_REPORTS materialises.
      const target = sql as unknown as { exec: (q: string, ...b: unknown[]) => RowCursor };
      const original = target.exec;
      let rows = 0;
      const patched = function (this: unknown, q: string, ...b: unknown[]): RowCursor {
        const cur = original.call(sql, q, ...b);
        if (!/folio_line/i.test(q)) return cur;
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
      target.exec = patched;
      let snapshot: { status: string; error?: string };
      try {
        snapshot = await instance.runAuditStep(d, 'SNAPSHOT_REPORTS');
      } finally {
        target.exec = original;
      }
      expect(snapshot, JSON.stringify(snapshot)).toMatchObject({ status: 'COMPLETED' });

      // The journal that was stored, against one built from the full ledger on the same storage.
      const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const full = buildJournalSnapshot({
        sql: sql as unknown as SqlStorageLike,
        businessDate: d,
        currency: 'USD',
        dateOfInstant: dateOf,
        advanceClosingMinor: 0,
        previousAdvanceClosingMinor: 0,
        ledger: loadLedger({ sql: sql as unknown as SqlStorageLike, dateOfInstant: dateOf }),
      });
      const stored = sql
        .exec(
          `SELECT account_key AS accountKey, debit_minor AS debitMinor, credit_minor AS creditMinor
             FROM night_audit_journal_line WHERE business_date = ? ORDER BY account_key`,
          d,
        )
        .toArray();
      const day = sql.exec(`SELECT * FROM night_audit_journal_day WHERE business_date = ?`, d).toArray();
      return { rows, full, stored, day };
    });

    expect(out.day).toHaveLength(1);
    expect(out.full.lines.length).toBeGreaterThan(0);
    expect(out.stored).toEqual(out.full.lines);
    // The refund's tender resolves through the capture dated 60 days back.
    expect(out.stored).toEqual(expect.arrayContaining([expect.objectContaining({ accountKey: expect.stringMatching(/CARD/) })]));
    expect(out.rows).toBeLessThan(200);
  });
});
