import { runInDurableObject } from 'cloudflare:test';
import type { PropertyDO } from '../src/property-do.js';
import { addCalendarDays } from './date-helpers.js';
import { idemFor, provisionedPropertyStub, TEST_OWNER_ACTOR } from './guest-helpers.js';

/**
 * One hotel with the cases the cashier reports must keep getting right (scaling audit G2): tax
 * children with and without a business date, split and transfer reversals of taxed lines, refunds
 * (two audited, a third chained to the first, one of an old payment), a payment with two PAYMENT
 * lines, holds, voids, discounts, an invoice void, an undone check-out, COMPANY windows with city
 * ledger entries, and history on many older dates. Every id, date and instant is fixed, so a
 * report's output is a pure function of the time zone.
 *
 * Dates are `d(n)`: n days from `BASE`. The business date is `d(12)`. `BASE` is a week before the
 * US spring-forward, so America/Los_Angeles crosses a DST change inside the data.
 */

export const BASE = '2026-03-06';
export const d = (n: number): string => addCalendarDays(BASE, n);
export const BUSINESS_DATE = d(12);
export const ZONES = ['Asia/Kolkata', 'America/Los_Angeles', 'UTC'] as const;

export function formatter(timeZone: string): (ms: number) => string {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ms) => f.format(new Date(ms));
}

/** The first instant of local date `date` in the zone (scans minute by minute around UTC midnight). */
export function localMidnight(dateOf: (ms: number) => string, date: string): number {
  const [y, m, day] = date.split('-').map(Number);
  let ms = Date.UTC(y!, m! - 1, day!) - 15 * 3_600_000;
  for (; ms < Date.UTC(y!, m! - 1, day!) + 15 * 3_600_000; ms += 60_000) {
    if (dateOf(ms) === date) return ms;
  }
  throw new Error(`no instant for ${date}`);
}

export type Sql = Parameters<Parameters<typeof runInDurableObject>[1]>[1]['storage']['sql'];

export type LineSeed = {
  w: string;
  res?: string;
  code?: string;
  amount: number;
  source?: string | null;
  bd?: string | null;
  at: number;
  pay?: string | null;
  taxOf?: string | null;
  splitOf?: string | null;
  ext?: string | null;
};

/** The ids the seed uses, so a test can point a report at them. */
export const RES = { A: 'res_g2_a', B: 'res_g2_b', C: 'res_g2_c', D: 'res_g2_d' } as const;

const MIN = 60_000;

/** Inserts one folio line (the ledger the reports read). */
export function putLine(sql: Sql, id: string, o: LineSeed): void {
  const res = o.res ?? o.w.split(':')[0]!;
  sql.exec(
    `INSERT INTO folio_line (folio_line_id, folio_window_id, reservation_id, charge_code, amount_minor, txn_currency,
                             ledger_amount_minor, fx_rate, fx_rate_at, source, business_date, split_of, created_at,
                             payment_id, tax_of, external_reference)
     VALUES (?, ?, ?, ?, ?, 'USD', ?, '1', 0, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    o.w,
    res,
    o.code ?? 'ROOM',
    o.amount,
    o.amount,
    o.source ?? 'DESK',
    o.bd ?? null,
    o.splitOf ?? null,
    o.at,
    o.pay ?? null,
    o.taxOf ?? null,
    o.ext ?? null,
  );
}

export function putAudit(
  sql: Sql,
  o: { at: number; actor?: string; command: string; entity: string; shift?: string | null; res?: string | null; after?: unknown },
): void {
  sql.exec(
    `INSERT INTO audit_log (at, actor, command_id, entity_type, entity_id, before_json, after_json, shift_id, reservation_id, created_at)
     VALUES (?, ?, ?, 'x', ?, NULL, ?, ?, ?, ?)`,
    o.at,
    o.actor ?? 'user_cashier',
    o.command,
    o.entity,
    JSON.stringify(o.after ?? {}),
    o.shift ?? null,
    o.res ?? null,
    o.at,
  );
}

export function putPayment(
  sql: Sql,
  o: {
    id: string;
    res: string;
    w: string;
    amount: number;
    tender: string;
    status: string;
    shift?: string | null;
    currency?: string;
    ext?: string | null;
  },
): void {
  sql.exec(
    `INSERT INTO payment (payment_id, reservation_id, folio_window_id, amount_minor, currency, status, idempotency_key,
                          request_fingerprint, created_at, updated_at, tender_type, shift_id, external_reference)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'fp', 0, 0, ?, ?, ?)`,
    o.id,
    o.res,
    o.w,
    o.amount,
    o.currency ?? 'USD',
    o.status,
    `k-${o.id}`,
    o.tender,
    o.shift ?? null,
    o.ext ?? null,
  );
}

export type SeededHotel = {
  stub: DurableObjectStub<PropertyDO>;
  tz: string;
  dateOf: (ms: number) => string;
  /** First instant of local date `date`. */
  mid: (date: string) => number;
};

/**
 * Provisions a property in `tz` and seeds it. `extra` runs inside the DO after the seed, so a test
 * can add more rows (the scale test adds thousands of old ones).
 */
export async function seedCashierHotel(tz: string, label: string): Promise<SeededHotel> {
  const propertyId = `g2-${label}-${crypto.randomUUID()}`;
  const { stub } = await provisionedPropertyStub(propertyId, tz, 'USD');
  const dateOf = formatter(tz);
  const mid = (date: string) => localMidnight(dateOf, date);

  const rt = { roomTypeId: 'rt_king', code: 'KNG', name: 'King', roomCount: 6, maxOccupancy: 4, maxAdults: 3 };
  const added = await stub.tryAddRoomType(TEST_OWNER_ACTOR, rt, await idemFor('g2-rt', rt));
  if (!added.ok) throw new Error('room type');
  await stub.setBusinessDateForTest(BUSINESS_DATE);

  await runInDurableObject(stub, async (instance, state) => {
    const sql = state.storage.sql;
    const at = (n: number, minutes = 0) => mid(d(n)) + minutes * MIN;
    for (const [id, code] of [['rm_101', '101'], ['rm_102', '102'], ['rm_103', '103']] as const) {
      sql.exec(
        `INSERT INTO room (room_id, room_type_id, code, status, created_at, updated_at) VALUES (?, 'rt_king', ?, 'clean', 0, 0)`,
        id,
        code,
      );
    }
    for (const name of ['Co A', 'Co B']) {
      sql.exec(
        `INSERT INTO city_ledger_account (account_id, name, status, credit_limit_minor, terms_days, created_at, updated_at)
         VALUES (?, ?, 'active', 1000000, 30, 0, 0)`,
        `acct_${name.replace(' ', '_')}`,
        name,
      );
    }
    const stay = (id: string, status: string, arrive: number, depart: number, room: string | null) =>
      instance.insertReservationForTest({
        reservationId: id,
        roomTypeId: 'rt_king',
        guestRef: `guest_${id.slice(-1)}`,
        piiKeyId: 'pii',
        arrivalDate: d(arrive),
        departureDate: d(depart),
        status,
        ...(room ? { roomId: room } : {}),
      });
    await Promise.all([
      stay(RES.A, 'checked_in', 0, 14, 'rm_101'),
      stay(RES.B, 'confirmed', 14, 16, null),
      stay(RES.C, 'checked_out', 2, 5, 'rm_102'),
      stay(RES.D, 'checked_in', 8, 15, 'rm_103'),
    ]);
    const window = (id: string, kind: string, party: string | null, closed = false) =>
      sql.exec(
        `INSERT INTO folio_window (folio_window_id, reservation_id, kind, billed_party, status, closed_at) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        id.split(':')[0],
        kind,
        party,
        closed ? 'CLOSED' : 'OPEN',
        closed ? 1 : null,
      );
    window(`${RES.A}:GUEST`, 'GUEST', null);
    window(`${RES.A}:CO`, 'COMPANY', 'Co A');
    window(`${RES.A}:MASTER`, 'MASTER', null);
    window(`${RES.B}:GUEST`, 'GUEST', null);
    window(`${RES.C}:GUEST`, 'GUEST', null, true);
    window(`${RES.D}:GUEST`, 'GUEST', null);
    window(`${RES.D}:CO1`, 'COMPANY', 'Co B');
    window(`${RES.D}:CO2`, 'COMPANY', 'Co B');
    sql.exec(`DROP INDEX IF EXISTS folio_line_payment_uidx`);

    const wA = `${RES.A}:GUEST`;
    const wAc = `${RES.A}:CO`;
    const wAm = `${RES.A}:MASTER`;
    const wB = `${RES.B}:GUEST`;
    const wC = `${RES.C}:GUEST`;
    const wD = `${RES.D}:GUEST`;
    const wD1 = `${RES.D}:CO1`;
    const wD2 = `${RES.D}:CO2`;

    // One shift open (the unique index allows one per cashier), one closed.
    for (const [id, open, status] of [['sh1', 0, 'CLOSED'], ['sh2', 8, 'OPEN']] as const) {
      sql.exec(
        `INSERT INTO shift (shift_id, cashier_user_id, business_date, opened_at, closed_at, opening_float, status, created_at, updated_at)
         VALUES (?, 'user_cashier', ?, ?, ?, 1000, ?, 0, 0)`,
        id,
        d(open),
        at(open, 5),
        status === 'CLOSED' ? at(open, 600) : null,
        status,
      );
    }

    // Payments (every one a row; their folio lines follow).
    const pays: Array<[string, string, string, number, string, string, string | null, string?, string?]> = [
      ['p_old', RES.A, wA, 20000, 'CARD', 'captured', 'sh1'],
      ['p_cash', RES.A, wA, 3000, 'CASH', 'captured', 'sh1'],
      ['p_upi', RES.A, wA, 2000, 'UPI', 'captured', 'sh1', 'USD', 'UTR1'],
      ['p_dup', RES.A, wA, 700, 'CARD', 'captured', 'sh1'],
      ['p_hold', RES.A, wA, 1500, 'CARD', 'voided', 'sh1'],
      ['p_hold2', RES.A, wA, 900, 'CARD', 'voided', null],
      ['p_hold3', RES.A, wA, 800, 'CARD', 'authorized', 'sh2'],
      ['p_noline', RES.A, wA, 400, 'CASH', 'captured', 'sh2'],
      ['p_fx', RES.D, wD, 100, 'CARD', 'authorized', 'sh2', 'EUR'],
      ['p_b_adv', RES.B, wB, 5000, 'CASH', 'captured', 'sh1'],
      ['p_c', RES.C, wC, 2200, 'CARD', 'captured', 'sh1'],
      ['p_d', RES.D, wD, 1800, 'UPI', 'captured', 'sh2', 'USD', 'UTR2'],
    ];
    for (const [id, res, w, amount, tender, status, shift, currency, ext] of pays) {
      putPayment(sql, { id, res, w, amount, tender, status, shift, currency: currency ?? 'USD', ext: ext ?? null });
    }

    // ---- rA guest window: charges, taxes and their reversals -------------------------------
    putLine(sql, 'a1', { w: wA, amount: 10000, bd: d(1), at: at(1, 60) });
    putLine(sql, 'a1t', { w: wA, code: 'TAX', amount: 1000, source: 'TAX', taxOf: 'a1', at: at(2, 2) });
    putLine(sql, 'a2', { w: wA, amount: 8000, at: at(2, 30) });
    putLine(sql, 'a2t', { w: wA, code: 'TAX', amount: 800, source: 'TAX', taxOf: 'a2', at: at(3, 1) });
    putLine(sql, 'a3', { w: wA, amount: 6000, bd: d(3), at: at(3, 20) });
    putLine(sql, 'a3t', { w: wA, code: 'TAX', amount: 600, source: 'TAX', taxOf: 'a3', at: at(3, -1) });
    putLine(sql, 'a4', { w: wA, amount: 5000, bd: d(4), at: at(4, 30) });
    putLine(sql, 'a4t', { w: wA, code: 'TAX', amount: 500, source: 'TAX', taxOf: 'a4', bd: d(4), at: at(4, 30) });
    putLine(sql, 'a4r', { w: wA, amount: -5000, source: 'SPLIT_REVERSAL', splitOf: 'a4', bd: d(5), at: at(5, 10) });
    putLine(sql, 'a4tr', { w: wA, code: 'TAX', amount: -500, source: 'SPLIT_REVERSAL', splitOf: 'a4t', bd: d(5), at: at(5, 10) });
    putLine(sql, 'a4a', { w: wA, amount: 3000, source: 'SPLIT', splitOf: 'a4', bd: d(5), at: at(5, 11) });
    putLine(sql, 'a4at', { w: wA, code: 'TAX', amount: 300, source: 'TAX', taxOf: 'a4a', bd: d(5), at: at(5, 11) });
    putLine(sql, 'a4b', { w: wA, amount: 2000, source: 'SPLIT', splitOf: 'a4', bd: d(5), at: at(5, 12) });
    putLine(sql, 'a4bt', { w: wA, code: 'TAX', amount: 200, source: 'TAX', taxOf: 'a4b', bd: d(5), at: at(5, 12) });
    // A second reversal of the same line: the later one is the one the tax report names as the parent.
    putLine(sql, 'a4r2', { w: wA, amount: -4999, source: 'SPLIT_REVERSAL', splitOf: 'a4', bd: d(5), at: at(5, 13) });
    putLine(sql, 'a5', { w: wA, amount: 4000, bd: d(4), at: at(4, 40) });
    putLine(sql, 'a5t', { w: wA, code: 'TAX', amount: 400, source: 'TAX', taxOf: 'a5', bd: d(4), at: at(4, 40) });
    putLine(sql, 'a5r', { w: wA, amount: -4000, source: 'TRANSFER_REVERSAL', splitOf: 'a5', bd: d(6), at: at(6, 10) });
    putLine(sql, 'a5tr', { w: wA, code: 'TAX', amount: -400, source: 'TRANSFER_REVERSAL', splitOf: 'a5t', bd: d(6), at: at(6, 10) });
    putLine(sql, 'x5', { w: wAc, amount: 4000, source: 'TRANSFER', splitOf: 'a5', bd: d(6), at: at(6, 11) });
    putLine(sql, 'x5t', { w: wAc, code: 'TAX', amount: 400, source: 'TAX', taxOf: 'x5', bd: d(6), at: at(6, 11) });
    putLine(sql, 'a6', { w: wA, amount: 2000, bd: d(2), at: at(2, 90) });
    putLine(sql, 'a6t', { w: wA, code: 'TAX', amount: 200, source: 'TAX', taxOf: 'a6', bd: d(2), at: at(2, 90) });
    putLine(sql, 'a6r', { w: wA, amount: -2000, source: 'TRANSFER_REVERSAL', splitOf: 'a6', at: at(7, 10) });
    putLine(sql, 'a6tr', { w: wA, code: 'TAX', amount: -200, source: 'TRANSFER_REVERSAL', splitOf: 'a6t', at: at(7, 10) });
    putLine(sql, 'a7', { w: wA, amount: 1200, bd: d(8), at: at(8, 100) });
    putLine(sql, 'a7t', { w: wA, code: 'TAX', amount: 120, source: 'TAX', taxOf: 'a7', at: at(9, -2) });
    // Discounts: one with a business date (and a tax child), one dated by its instant.
    putLine(sql, 'disc1', { w: wA, code: 'DISCOUNT', amount: -1000, splitOf: 'a1', bd: d(9), at: at(9, 5) });
    putLine(sql, 'disc1t', { w: wA, code: 'TAX', amount: -100, source: 'TAX', taxOf: 'disc1', bd: d(9), at: at(9, 5) });
    putLine(sql, 'disc2', { w: wA, code: 'DISCOUNT', amount: -500, at: at(9, 90) });
    // A MASTER window.
    putLine(sql, 'm1', { w: wAm, amount: 900, bd: d(6), at: at(6, 50) });
    putLine(sql, 'm2', { w: wAm, code: 'MISC', amount: 450, at: at(6, 55) });
    // Lines right at local midnight (their date depends on the zone).
    putLine(sql, 'nb1', { w: wA, code: 'MISC', amount: 111, at: at(5, -1) });
    putLine(sql, 'nb2', { w: wA, code: 'MISC', amount: 222, at: at(5, 1) });
    putLine(sql, 'nb3', { w: wA, code: 'MISC', amount: 333, at: at(10, -1) });
    putLine(sql, 'nb4', { w: wAc, code: 'MISC', amount: 444, at: at(10, 1) });
    putLine(sql, 'dst1', { w: wA, code: 'MISC', amount: 55, at: at(2, -1) });
    putLine(sql, 'dst2', { w: wA, code: 'MISC', amount: 66, at: at(2, 90) });
    // History on many older dates.
    putLine(sql, 'h0', { w: wA, code: 'MISC', amount: 700, bd: d(-40), at: at(-40, 120) });
    putLine(sql, 'h0n', { w: wA, code: 'MISC', amount: 300, at: at(-40, 300) });
    putLine(sql, 'h1', { w: wA, code: 'MISC', amount: 900, bd: d(-5), at: at(-5, 120) });
    putLine(sql, 'h1t', { w: wA, code: 'TAX', amount: 90, source: 'TAX', taxOf: 'h1', at: at(-4, 30) });
    putLine(sql, 'h2', { w: wB, code: 'MISC', amount: 250, at: at(-2, 400) });
    putLine(sql, 'h3', { w: wD, code: 'MISC', amount: 1500, bd: d(-1), at: at(-1, 200) });

    // ---- Payments and their lines ----------------------------------------------------------
    putLine(sql, 'p_old:capture', { w: wA, code: 'PAYMENT', amount: -20000, source: 'PAYMENT', pay: 'p_old', bd: d(0), at: at(0, 60) });
    putLine(sql, 'p_old:refund:1', { w: wA, code: 'PAYMENT', amount: 1000, source: 'PAYMENT_REFUND', splitOf: 'p_old:capture', bd: d(5), at: at(5, 200), ext: 'RF1' });
    putLine(sql, 'p_old:refund:2', { w: wA, code: 'PAYMENT', amount: 500, source: 'PAYMENT_REFUND', splitOf: 'p_old:capture', bd: d(7), at: at(7, 200), ext: 'RF2' });
    putLine(sql, 'p_old:refund:3', { w: wA, code: 'PAYMENT', amount: 100, source: 'PAYMENT_REFUND', splitOf: 'p_old:refund:1', at: at(8, 5), ext: 'RF3' });
    putLine(sql, 'p_cash:capture', { w: wA, code: 'PAYMENT', amount: -3000, source: 'PAYMENT', pay: 'p_cash', bd: d(4), at: at(4, 120) });
    putLine(sql, 'p_cash:refund:1', { w: wA, code: 'PAYMENT', amount: 500, source: 'PAYMENT_REFUND', splitOf: 'p_cash:capture', at: at(8, 30) });
    putLine(sql, 'p_upi:capture', { w: wA, code: 'PAYMENT', amount: -2000, source: 'PAYMENT', pay: 'p_upi', at: at(6, 5) });
    putLine(sql, 'p_dup:capture', { w: wA, code: 'PAYMENT', amount: -700, source: 'PAYMENT', pay: 'p_dup', bd: d(2), at: at(2, 200) });
    putLine(sql, 'p_dup:capture2', { w: wA, code: 'PAYMENT', amount: -700, source: 'PAYMENT', pay: 'p_dup', bd: d(8), at: at(8, 200) });
    putLine(sql, 'p_b_adv:capture', { w: wB, code: 'PAYMENT', amount: -5000, source: 'PAYMENT', pay: 'p_b_adv', bd: d(1), at: at(1, 70) });
    putLine(sql, 'p_b_adv:refund:1', { w: wB, code: 'PAYMENT', amount: 1000, source: 'PAYMENT_REFUND', splitOf: 'p_b_adv:capture', bd: d(9), at: at(9, 40) });
    putLine(sql, 'c1', { w: wC, amount: 3000, bd: d(2), at: at(2, 15) });
    putLine(sql, 'c1t', { w: wC, code: 'TAX', amount: 300, source: 'TAX', taxOf: 'c1', at: at(2, 15) });
    putLine(sql, 'p_c:capture', { w: wC, code: 'PAYMENT', amount: -2200, source: 'PAYMENT', pay: 'p_c', bd: d(3), at: at(3, 10) });
    putLine(sql, 'p_c:cb', { w: wC, code: 'PAYMENT', amount: 200, source: 'CHARGEBACK', splitOf: 'p_c:capture', bd: d(4), at: at(4, 10) });
    // rD: a guest balance and two COMPANY windows of one reservation (a tie in the guest trial balance).
    putLine(sql, 'd1', { w: wD, amount: 7000, bd: d(8), at: at(8, 60) });
    putLine(sql, 'd1t', { w: wD, code: 'TAX', amount: 700, source: 'TAX', taxOf: 'd1', at: at(8, 61) });
    putLine(sql, 'p_d:capture', { w: wD, code: 'PAYMENT', amount: -1800, source: 'PAYMENT', pay: 'p_d', bd: d(9), at: at(9, 60) });
    putLine(sql, 'd2', { w: wD2, code: 'MISC', amount: 3000, source: 'TRANSFER', bd: d(9), at: at(9, 90) });
    putLine(sql, 'd3', { w: wD1, code: 'MISC', amount: 1000, source: 'TRANSFER', bd: d(9), at: at(9, 91) });
    putLine(sql, 'd4', { w: wD1, code: 'MISC', amount: -1000, source: 'DESK', bd: d(10), at: at(10, 91) });

    // ---- Audit log -------------------------------------------------------------------------
    const A = (o: Parameters<typeof putAudit>[1]) => putAudit(sql, o);
    A({ at: at(0, 50), command: 'folio.authorize', entity: 'p_old', shift: 'sh1', res: RES.A });
    A({ at: at(0, 60), command: 'folio.capture', entity: 'p_old', shift: 'sh1', res: RES.A });
    A({ at: at(5, 200), command: 'folio.refund', entity: 'p_old', res: RES.A, shift: 'sh1' });
    A({ at: at(7, 200), command: 'folio.refund', entity: 'p_old', res: RES.A });
    A({ at: at(4, 120), command: 'folio.record_cash_payment', entity: 'p_cash', shift: 'sh1', res: RES.A });
    A({ at: at(8, 30), command: 'folio.refund', entity: 'p_cash', actor: 'user_other' });
    A({ at: at(6, 5), command: 'folio.record_upi_payment', entity: 'p_upi', shift: 'sh1' });
    A({ at: at(2, 200), command: 'folio.capture', entity: 'p_dup', shift: 'sh1' });
    A({ at: at(8, 200), command: 'folio.capture', entity: 'p_dup', shift: 'sh1' });
    A({ at: at(9, 60), command: 'folio.authorize', entity: 'p_hold', shift: 'sh1', res: RES.A });
    A({ at: at(9, 120), command: 'folio.void', entity: 'p_hold', after: { automated: true } });
    A({ at: at(9, 130), command: 'folio.authorize', entity: 'p_hold2', res: RES.A });
    A({ at: at(9, 140), command: 'folio.void', entity: 'p_hold2', res: RES.A, actor: 'user_other', after: { automated: false } });
    A({ at: at(10, -1), command: 'folio.authorize', entity: 'p_hold3', shift: 'sh2' });
    A({ at: at(9, 180), command: 'folio.record_cash_payment', entity: 'p_noline', shift: 'sh2' });
    A({ at: at(9, 200), command: 'folio.authorize', entity: 'p_fx', shift: 'sh2' });
    A({ at: at(1, 70), command: 'folio.record_cash_payment', entity: 'p_b_adv', shift: 'sh1', res: RES.B });
    A({ at: at(9, 40), command: 'folio.refund', entity: 'p_b_adv', res: RES.B });
    A({ at: at(3, 10), command: 'folio.capture', entity: 'p_c', shift: 'sh1', res: RES.C });
    A({ at: at(9, 60), command: 'folio.record_upi_payment', entity: 'p_d', shift: 'sh2', res: RES.D });
    A({ at: at(9, 10), command: 'folio.post_discount', entity: 'disc1', res: RES.A, after: { reason: 'loyalty' } });
    A({ at: at(9, 95), command: 'folio.post_discount', entity: 'disc2', after: { reason: 'service' } });
    A({ at: at(9, 99), command: 'folio.post_discount', entity: 'disc_missing', after: { reason: 'gone' } });
    A({ at: at(-30, 10), command: 'folio.capture', entity: 'p_ancient', shift: 'sh1' });
    A({ at: at(-30, 20), command: 'folio.refund', entity: 'p_ancient' });
    // Check-ins (the first one counts): keyed by reservation id, or by entity id when that is null.
    A({ at: at(1, 5), command: 'reservations.check_in', entity: RES.A, res: RES.A });
    A({ at: at(2, 60), command: 'reservations.check_in', entity: RES.C });
    A({ at: at(8, 5), command: 'reservations.check_in', entity: RES.D, res: RES.D });
    A({ at: at(9, 5), command: 'reservations.check_in', entity: RES.D, res: RES.D });
    // Invoice void and undone check-out, now and long ago.
    sql.exec(
      `INSERT INTO invoice (invoice_id, invoice_number, reservation_id, folio_window_id, r2_key, sha256, generated_at, generated_by, voided_at, voided_by)
       VALUES ('inv1', 'INV-0001', ?, ?, 'k', 's', ?, 'user_cashier', ?, 'user_cashier'),
              ('inv0', 'INV-0000', ?, ?, 'k0', 's0', 1, 'user_cashier', 2, 'user_cashier')`,
      RES.C,
      wC,
      at(10, 30),
      at(10, 60),
      RES.C,
      wC,
    );
    A({ at: at(10, 60), command: 'invoice.void', entity: 'inv1', res: RES.C, after: { reason: 'wrong name' } });
    A({ at: at(-20, 60), command: 'invoice.void', entity: 'inv0', after: { reason: 'old' } });
    A({ at: at(10, 120), command: 'reservations.undo_check_out', entity: RES.C, after: { reason: 'came back' } });
    A({ at: at(5, -1), command: 'reservations.undo_check_out', entity: RES.D, res: RES.D });
    A({ at: at(-20, 70), command: 'reservations.undo_check_out', entity: RES.B, res: RES.B });

    // ---- Holds and city ledger -------------------------------------------------------------
    const hold = (id: string, res: string, w: string, status: string, placed: number, ended: number | null) =>
      sql.exec(
        `INSERT INTO folio_hold (hold_id, reservation_id, folio_window_id, status, reason, follow_up_date, close_by_date,
                                 approved_by, placed_at, ended_at)
         VALUES (?, ?, ?, ?, 'r', ?, ?, 'u', ?, ?)`,
        id,
        res,
        w,
        status,
        d(14),
        d(20),
        placed,
        ended,
      );
    hold('h_a', RES.A, wA, 'ACTIVE', at(3, 30), null);
    hold('h_ac', RES.A, wAc, 'RELEASED', at(4, 30), at(7, 30));
    hold('h_d', RES.D, wD, 'ACTIVE', at(10, 30), null);
    hold('h_d1', RES.D, wD1, 'CLOSED', at(9, 100), at(10, 100));
    hold('h_d2', RES.D, wD2, 'ACTIVE', at(9, 100), null);
    const entry = (
      id: string,
      account: string,
      w: string | null,
      res: string | null,
      kind: string,
      amount: number,
      date: string,
    ) =>
      sql.exec(
        `INSERT INTO city_ledger_entry (entry_id, account_id, reservation_id, folio_window_id, kind, amount_minor, currency,
                                        business_date, source, reference, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 'desk', NULL, 0)`,
        id,
        account,
        res,
        w,
        kind,
        amount,
        date,
      );
    entry('e1', 'acct_Co_A', wAc, RES.A, 'charge', 4400, d(6));
    entry('e2', 'acct_Co_A', null, null, 'payment', 2000, d(8));
    entry('e3', 'acct_Co_A', null, null, 'adjustment', 100, d(9));
    entry('e4', 'acct_Co_A', null, null, 'charge', 800, d(-3));
    entry('e5', 'acct_Co_B', wD2, RES.D, 'charge', 3000, d(9));
    entry('e6', 'acct_Co_B', wD1, RES.D, 'charge', 1000, d(9));
    entry('e7', 'acct_Co_B', null, null, 'payment', 300, d(11));
  });
  return { stub, tz, dateOf, mid };
}

/** What every report is asked, per time zone. */
export const RANGES: Array<[string, string]> = [
  [d(5), d(5)],
  [d(3), d(7)],
  [d(0), d(10)],
  [d(8), d(11)],
  [d(-3), d(0)],
  [d(-45), d(-35)],
];
export const DATES = [d(0), d(3), d(6), d(9), d(11), d(12), d(13)];
export const FOLIOS = [RES.A, RES.B, RES.C, RES.D, 'res_unknown'];
export const RANGE_REPORTS = [
  'cashier_audit',
  'cashier_corrections',
  'cashier_deposit_activity',
  'cashier_tax_report',
  'cashier_trial_balance',
] as const;
export const DATE_REPORTS = ['cashier_guest_trial_balance', 'cashier_open_folio_register', 'cashier_deposit_ledger'] as const;

export type ReportCall = { key: string; reportId: string; params: Record<string, string> };

/** Every (report, params) the characterization runs. */
export function reportCalls(): ReportCall[] {
  const calls: ReportCall[] = [];
  for (const id of RANGE_REPORTS) {
    for (const [from, to] of RANGES) calls.push({ key: `${id} ${from}..${to}`, reportId: id, params: { from, to } });
  }
  calls.push({ key: 'cashier_audit CARD', reportId: 'cashier_audit', params: { from: d(0), to: d(10), tender: 'CARD' } });
  calls.push({ key: 'cashier_audit user_other', reportId: 'cashier_audit', params: { from: d(0), to: d(10), cashier: 'user_other' } });
  for (const id of DATE_REPORTS) for (const date of DATES) calls.push({ key: `${id} ${date}`, reportId: id, params: { date } });
  for (const r of FOLIOS) calls.push({ key: `cashier_detailed_folio ${r}`, reportId: 'cashier_detailed_folio', params: { reservationId: r } });
  return calls;
}

/** A sweep of single days and day pairs across the whole seed, pinned by hash (every day of the data, and a few around it). */
export function sweepCalls(): ReportCall[] {
  const calls: ReportCall[] = [];
  for (let n = -3; n <= 14; n++) {
    for (const id of RANGE_REPORTS) {
      calls.push({ key: `sweep ${id} ${d(n)}`, reportId: id, params: { from: d(n), to: d(n) } });
      calls.push({ key: `sweep ${id} ${d(n)}..+1`, reportId: id, params: { from: d(n), to: d(n + 1) } });
    }
  }
  for (let n = -2; n <= 15; n++) {
    for (const id of ['cashier_guest_trial_balance', 'cashier_open_folio_register'] as const) {
      calls.push({ key: `sweep ${id} ${d(n)}`, reportId: id, params: { date: d(n) } });
    }
  }
  return calls;
}
