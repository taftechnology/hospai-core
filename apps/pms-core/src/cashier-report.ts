import type { SqlStorageLike } from '@hospai/do-runtime';
import {
  LIMIT_EXCEEDED,
  NOT_FOUND,
  REPORT_ROW_CAP,
  reportDefinition,
  type ReportDefinition,
  type ReportParams,
  type ReportResponse,
  type ReportRow,
  type ReportStay,
} from '@hospai/contracts';
import { reservationConfirmation } from './front-office-report.js';

/**
 * Cashier and financial operational reports (R4.14 Part B). Pure reads over the folio ledger
 * (`folio_line.ledger_amount_minor`, always in the ledger currency), payments, shifts, invoices,
 * holds, city-ledger entries and the audit log. Nothing here posts, converts or rounds: every figure
 * is a sum of amounts that already exist. Guests are `guestRef`s and staff are user ids; the SPA
 * resolves names.
 * Spec: docs/superpowers/specs/2026-11-20-reports-b-cashier-financial-design.md
 */

type TenderTotals = { cardMinor: number; upiMinor: number; cashMinor?: number };

/** What the PropertyDO lends the reads: the shift and folio helpers stay private to the DO. */
export type CashierReportDeps = {
  sql: SqlStorageLike;
  businessDate: string;
  currency: string;
  /** Property-local calendar date of an instant (the folio screen's date for a line with no business date). */
  dateOfInstant(ms: number): string;
  guestWindowId(reservationId: string): string;
  /** `windowBalanceMinorSync` */
  windowBalanceMinor(folioWindowId: string): number;
  /** `netAdvancePaidMinor` over the window's PAYMENT lines (the proforma rule). */
  advancePaidMinor(folioWindowId: string): number;
  /** The shift read's tender totals: an OPEN shift omits cash (blind count). */
  shiftTenderTotals(shiftId: string, status: string): TenderTotals;
  /** The shift close's expected cash: opening float plus captured cash. */
  shiftExpectedCash(shiftId: string, openingFloat: number): number;
};

export type CashierReportResult =
  | ReportResponse
  | { ok: false; error: typeof LIMIT_EXCEEDED; limit: 'rows'; max: number }
  | { ok: false; error: typeof NOT_FOUND };

type Built = { rows: ReportRow[]; totals: ReportRow | null; stay?: ReportStay };

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

const TENDER_WORD: Record<string, string> = { CARD: 'Card', CASH: 'Cash', UPI: 'UPI' };
const tenderWord = (t: string | null | undefined): string => (t ? (TENDER_WORD[t] ?? t) : '');
const yesNo = (v: boolean): string => (v ? 'Yes' : 'No');
const SHIFT_WORD: Record<string, string> = {
  OPEN: 'Open',
  CLOSED: 'Closed',
  FORCE_CLOSED: 'Force closed',
};

/** Operator words for a folio window (the folio screen's wording). */
export function windowWord(kind: string, billedParty: string | null): string {
  if (kind === 'GUEST') return 'Guest';
  if (kind === 'COMPANY') {
    const name = billedParty?.trim();
    return name ? `Company · ${name}` : 'Company';
  }
  if (kind === 'MASTER') return 'Master';
  return 'Other';
}

const WINDOW_RANK: Record<string, number> = { GUEST: 0, COMPANY: 1, MASTER: 2 };

// ---------------------------------------------------------------------------------------------
// The folio ledger, loaded once per run
// ---------------------------------------------------------------------------------------------

export type Line = {
  seq: number;
  id: string;
  windowId: string;
  windowKind: string;
  billedParty: string | null;
  reservationId: string;
  code: string;
  ledger: number;
  source: string | null;
  businessDate: string | null;
  createdAt: number;
  paymentId: string | null;
  taxOf: string | null;
  splitOf: string | null;
  externalReference: string | null;
  /** Report date: the business date, else (tax children) the parent's, else the local date of `createdAt`. */
  date: string;
  tax: boolean;
};

export type Ledger = {
  lines: Line[];
  byId: Map<string, Line>;
};

const REVERSAL_SOURCES = new Set(['SPLIT_REVERSAL', 'TRANSFER_REVERSAL']);

/** What the ledger load needs from the caller: the report deps, or the night audit's own reads. */
export type LedgerDeps = Pick<CashierReportDeps, 'sql' | 'dateOfInstant'>;

const LEDGER_SELECT = `SELECT fl.rowid AS seq, fl.folio_line_id, fl.folio_window_id, fw.kind AS window_kind,
              fw.billed_party, fl.reservation_id, fl.charge_code, fl.ledger_amount_minor,
              fl.source, fl.business_date, fl.created_at, fl.payment_id, fl.tax_of, fl.split_of,
              fl.external_reference
         FROM folio_line fl
         JOIN folio_window fw ON fw.folio_window_id = fl.folio_window_id`;

type RawLine = {
  seq: number;
  folio_line_id: string;
  folio_window_id: string;
  window_kind: string;
  billed_party: string | null;
  reservation_id: string;
  charge_code: string;
  ledger_amount_minor: number;
  source: string | null;
  business_date: string | null;
  created_at: number;
  payment_id: string | null;
  tax_of: string | null;
  split_of: string | null;
  external_reference: string | null;
};

/** One `LEDGER_SELECT` row as a line, its date and tax flag not yet set. */
function toLine(r: RawLine): Line {
  return {
    seq: Number(r.seq),
    id: r.folio_line_id,
    windowId: r.folio_window_id,
    windowKind: r.window_kind,
    billedParty: r.billed_party,
    reservationId: r.reservation_id,
    code: r.charge_code,
    ledger: Number(r.ledger_amount_minor),
    source: r.source,
    businessDate: r.business_date,
    createdAt: Number(r.created_at),
    paymentId: r.payment_id,
    taxOf: r.tax_of,
    splitOf: r.split_of,
    externalReference: r.external_reference,
    date: '',
    tax: false,
  };
}

/**
 * Sets `tax` and `date` on `lines` (in rowid order), looking other lines up in `byId`. The one
 * rule set behind `loadLedger` and `loadLedgerForDates`.
 */
function stampLines(lines: Line[], byId: ReadonlyMap<string, Line>, dateOfInstant: (ms: number) => string): void {
  // A tax line is a tax child, or the reversal (split / transfer) of one.
  for (const l of lines) {
    l.tax =
      l.taxOf != null ||
      (l.source != null &&
        REVERSAL_SOURCES.has(l.source) &&
        l.splitOf != null &&
        byId.get(l.splitOf)?.taxOf != null);
  }
  for (const l of lines) {
    l.date = l.businessDate ?? dateOfInstant(l.createdAt);
  }
  // Tax children sit on their parent's date, as the folio screen shows them.
  for (const l of lines) {
    if (l.taxOf == null) continue;
    const parent = byId.get(l.taxOf);
    if (parent && l.businessDate == null) l.date = parent.date;
  }
}

/** Every folio line, each with its report date and tax flag: the one ledger every report and the journal read. */
export function loadLedger(deps: LedgerDeps): Ledger {
  const raw = deps.sql.exec(`${LEDGER_SELECT} ORDER BY fl.rowid`).toArray() as RawLine[];
  const lines = raw.map(toLine);
  const byId = new Map(lines.map((l) => [l.id, l]));
  stampLines(lines, byId, deps.dateOfInstant);
  return { lines, byId };
}

/** Bound parameters per statement stay well under the SQLite limit the Durable Object enforces (100). */
const IN_CHUNK = 90;
/** Rounds of "fetch the lines the loaded lines point to"; a tender chain is three hops. */
const REFERENCE_ROUNDS = 5;
const DAY_MS = 86_400_000;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** SQL for "a line this report range might own": a business date in range, or none and a `created_at` in the padded range. */
function rangeCandidateSql(alias: string): string {
  return `(${alias}.business_date BETWEEN ? AND ? OR (${alias}.business_date IS NULL AND ${alias}.created_at >= ? AND ${alias}.created_at < ?))`;
}

/** The bindings for one `rangeCandidateSql`: the dates, then the `created_at` window padded by the widest time-zone offset. */
function rangeCandidateBindings(from: string, to: string): [string, string, number, number] {
  return [from, to, Date.parse(`${from}T00:00:00Z`) - 2 * DAY_MS, Date.parse(`${to}T00:00:00Z`) + 3 * DAY_MS];
}

/** `WHERE` text for the lines of a range: candidates, and no-business-date tax children of candidates. */
function rangeLinesSql(): string {
  return `${rangeCandidateSql('fl')}
           OR (fl.business_date IS NULL AND fl.tax_of IN (SELECT p.folio_line_id FROM folio_line p WHERE ${rangeCandidateSql('p')}))`;
}

/**
 * Adds to `byId` the lines its lines point to through `tax_of` and `split_of` (the tax flag, a tax
 * child's date and the three-hop tender lookup need them), round by round until nothing is missing.
 */
function expandReferences(deps: LedgerDeps, byId: Map<string, Line>): void {
  const requested = new Set<string>();
  let frontier: Line[] = [...byId.values()];
  for (let round = 0; round < REFERENCE_ROUNDS && frontier.length > 0; round++) {
    const missing = new Set<string>();
    for (const l of frontier) {
      for (const ref of [l.taxOf, l.splitOf]) {
        if (ref != null && !byId.has(ref) && !requested.has(ref)) missing.add(ref);
      }
    }
    if (missing.size === 0) break;
    for (const id of missing) requested.add(id);
    frontier = [];
    for (const ids of chunks([...missing], IN_CHUNK)) {
      const rows = deps.sql
        .exec(`${LEDGER_SELECT} WHERE fl.folio_line_id IN (${ids.map(() => '?').join(',')})`, ...ids)
        .toArray() as RawLine[];
      for (const r of rows) {
        const line = toLine(r);
        byId.set(line.id, line);
        frontier.push(line);
      }
    }
  }
}

/** Lines by id, in rowid order, with their date and tax flag set (what every loader ends with). */
function stampedById(deps: LedgerDeps, byId: Map<string, Line>): Line[] {
  const loaded = [...byId.values()].sort((a, b) => a.seq - b.seq);
  stampLines(loaded, byId, deps.dateOfInstant);
  return loaded;
}

/**
 * The ledger for the report dates `from`..`to` (inclusive): `lines` are exactly the lines `loadLedger`
 * would give a `date` in that range, same order, same `date` and `tax`. `byId` also holds the lines
 * they point to through `tax_of` and `split_of` (the tax flag, a tax child's date and the three-hop
 * tender lookup need them); those are never in `lines`.
 *
 * Candidates are picked in SQL: a business date in range, or no business date and a `created_at`
 * inside the range padded by the widest time-zone offset, or a no-business-date tax child of such a
 * line. The exact `date` test then runs in JS, so the padding only has to be wide enough.
 */
export function loadLedgerForDates(deps: LedgerDeps, from: string, to: string): Ledger {
  const bind = rangeCandidateBindings(from, to);
  const raw = deps.sql
    .exec(`${LEDGER_SELECT} WHERE ${rangeLinesSql()} ORDER BY fl.rowid`, ...bind, ...bind)
    .toArray() as RawLine[];
  const byId = new Map<string, Line>();
  for (const r of raw) byId.set(r.folio_line_id, toLine(r));
  expandReferences(deps, byId);
  const loaded = stampedById(deps, byId);
  return { lines: loaded.filter((l) => l.date >= from && l.date <= to), byId };
}

/**
 * The ledger of one reservation: `lines` are the lines `loadLedger` would give with that
 * `reservationId`, same order, date and tax flag, and `byId` also holds the lines they point to.
 */
export function loadLedgerForReservation(deps: LedgerDeps, reservationId: string): Ledger {
  const raw = deps.sql
    .exec(`${LEDGER_SELECT} WHERE fl.reservation_id = ? ORDER BY fl.rowid`, reservationId)
    .toArray() as RawLine[];
  const byId = new Map<string, Line>();
  for (const r of raw) byId.set(r.folio_line_id, toLine(r));
  expandReferences(deps, byId);
  const loaded = stampedById(deps, byId);
  return { lines: loaded.filter((l) => l.reservationId === reservationId), byId };
}

// ---------------------------------------------------------------------------------------------
// Sums of the ledger dated before a date, without loading the lines
// ---------------------------------------------------------------------------------------------

/** What `sumLedgerBefore` knows of one folio window. */
export type WindowSum = {
  /** Sum of the window's ledger amounts dated before the date (less its city-ledger receivables when asked). */
  balance: number;
  /** Rowid of the window's first such line (the order `loadLedger` meets windows in). */
  firstSeq: number;
};

/**
 * Lines whose report date is certainly before `?` (a business date, or an instant below the padded
 * band), written against `folio_line fl LEFT JOIN folio_line p ON p.folio_line_id = fl.tax_of`.
 * The rule mirrors `stampLines`: a business date wins; else a tax child takes its parent's date
 * (the parent's business date, else the parent's instant); else the line's own instant.
 * Bindings: before, lo, before, lo.
 */
const CERTAINLY_BEFORE_SQL = `(
  (fl.business_date IS NOT NULL AND fl.business_date < ?)
  OR (fl.business_date IS NULL AND p.folio_line_id IS NULL AND fl.created_at < ?)
  OR (fl.business_date IS NULL AND p.folio_line_id IS NOT NULL
      AND ((p.business_date IS NOT NULL AND p.business_date < ?)
        OR (p.business_date IS NULL AND p.created_at < ?))))`;
const SUM_FROM = `FROM folio_line fl LEFT JOIN folio_line p ON p.folio_line_id = fl.tax_of`;
/** Window ids per statement, leaving room for the date bindings. */
const WINDOW_CHUNK = 80;

type BandLine = { windowId: string; ledger: number; seq: number };

/**
 * The lines dated before `before` that SQL cannot place: no business date, and the instant that
 * decides their date (their own, or their parent's for a tax child) inside the band around
 * `before`, which is wider than any time-zone offset. Decided here with `dateOfInstant`.
 */
function bandLinesBefore(deps: LedgerDeps, before: string, lo: number, hi: number, windowIds?: readonly string[]): BandLine[] {
  const out: BandLine[] = [];
  // Two selects, one per way a line's instant is decided, so each can seek `folio_line_undated_idx`
  // (G4, v60) instead of scanning every undated line: a line with no parent row, by its own instant;
  // a tax child of an undated parent, by the parent's. Same rows as one select with an OR across the
  // join (`COALESCE(p.created_at, fl.created_at)` is the governing instant either way).
  const run = (restriction: string, ids: readonly string[]) => {
    const rows = deps.sql
      .exec(
        `SELECT fl.rowid AS seq, fl.folio_window_id AS w, fl.ledger_amount_minor AS amount, fl.created_at AS gov
           FROM folio_line fl
          WHERE fl.business_date IS NULL AND fl.created_at >= ? AND fl.created_at < ?
            AND NOT EXISTS (SELECT 1 FROM folio_line p WHERE p.folio_line_id = fl.tax_of)
            ${restriction}
         UNION ALL
         SELECT fl.rowid AS seq, fl.folio_window_id AS w, fl.ledger_amount_minor AS amount, p.created_at AS gov
           FROM folio_line p JOIN folio_line fl ON fl.tax_of = p.folio_line_id
          WHERE p.business_date IS NULL AND p.created_at >= ? AND p.created_at < ?
            AND fl.business_date IS NULL
            ${restriction}`,
        lo,
        hi,
        ...ids,
        lo,
        hi,
        ...ids,
      )
      .toArray() as Array<{ seq: number; w: string; amount: number; gov: number }>;
    for (const r of rows) {
      if (deps.dateOfInstant(Number(r.gov)) < before) out.push({ windowId: r.w, ledger: Number(r.amount), seq: Number(r.seq) });
    }
  };
  if (windowIds === undefined) run('', []);
  else for (const ids of chunks([...windowIds], WINDOW_CHUNK)) run(`AND fl.folio_window_id IN (${ids.map(() => '?').join(',')})`, ids);
  return out;
}

/**
 * The sum of the ledger lines whose report date is before `before` (a `YYYY-MM-DD`, exclusive), as
 * `loadLedger` would date them, without loading the lines: SQL sums the lines whose date is certain,
 * and only the lines dated by an instant near `before` come back to be decided in JS.
 *
 * Without `by`, the one total. With `by`, the sum per folio window (as a `WindowSum`): `windowIds`
 * limits it to those windows (every one that has a line), else it is the windows whose balance is
 * not zero; `cityLedgerThrough` takes the window's city-ledger receivables (charge and adjustment
 * entries with a business date up to it) off its balance, as the guest trial balance does.
 */
export type SumBy = { windowIds?: readonly string[]; cityLedgerThrough?: string };

export function sumLedgerBefore<B extends SumBy | undefined = undefined>(
  deps: LedgerDeps,
  before: string,
  by?: B,
): B extends SumBy ? Map<string, WindowSum> : number {
  return sumLedgerBeforeImpl(deps, before, by) as B extends SumBy ? Map<string, WindowSum> : number;
}

function sumLedgerBeforeImpl(deps: LedgerDeps, before: string, by?: SumBy): number | Map<string, WindowSum> {
  const mid = Date.parse(`${before}T00:00:00Z`);
  const lo = mid - 2 * DAY_MS;
  const hi = mid + 2 * DAY_MS;
  if (by === undefined) {
    const row = deps.sql
      .exec(`SELECT COALESCE(SUM(fl.ledger_amount_minor), 0) AS s ${SUM_FROM} WHERE ${CERTAINLY_BEFORE_SQL}`, before, lo, before, lo)
      .toArray()[0] as { s: number };
    let total = Number(row.s);
    for (const l of bandLinesBefore(deps, before, lo, hi)) total += l.ledger;
    return total;
  }

  const clDate = by.cityLedgerThrough;
  type Certain = { sum: number; cl: number; firstSeq: number };
  const certain = new Map<string, Certain>();
  const certainRows = (restriction: string, ids: readonly string[], nonZeroOnly: boolean) => {
    const cl = clDate !== undefined;
    const rows = deps.sql
      .exec(
        `SELECT fl.folio_window_id AS w, SUM(fl.ledger_amount_minor) AS s, MIN(fl.rowid) AS first_seq,
                ${cl ? 'COALESCE(c.cl, 0)' : '0'} AS cl
           ${SUM_FROM}
           ${
             cl
               ? `LEFT JOIN (SELECT folio_window_id AS cw, SUM(amount_minor) AS cl FROM city_ledger_entry
                              WHERE kind != 'payment' AND folio_window_id IS NOT NULL AND business_date <= ?
                              GROUP BY folio_window_id) c ON c.cw = fl.folio_window_id`
               : ''
           }
          WHERE ${CERTAINLY_BEFORE_SQL} ${restriction}
          GROUP BY fl.folio_window_id
          ${nonZeroOnly ? `HAVING SUM(fl.ledger_amount_minor) - ${cl ? 'COALESCE(c.cl, 0)' : '0'} != 0` : ''}`,
        ...(cl ? [clDate] : []),
        before,
        lo,
        before,
        lo,
        ...ids,
      )
      .toArray() as Array<{ w: string; s: number; first_seq: number; cl: number }>;
    for (const r of rows) certain.set(r.w, { sum: Number(r.s), cl: Number(r.cl), firstSeq: Number(r.first_seq) });
  };
  const inList = (ids: readonly string[]) => `AND fl.folio_window_id IN (${ids.map(() => '?').join(',')})`;

  const band = new Map<string, { sum: number; firstSeq: number }>();
  for (const l of bandLinesBefore(deps, before, lo, hi, by.windowIds)) {
    const cur = band.get(l.windowId);
    if (cur) {
      cur.sum += l.ledger;
      cur.firstSeq = Math.min(cur.firstSeq, l.seq);
    } else band.set(l.windowId, { sum: l.ledger, firstSeq: l.seq });
  }

  if (by.windowIds === undefined) {
    certainRows('', [], true);
    // A window whose certain lines net to nothing can still be moved by a band line.
    const extra = [...band.keys()].filter((w) => !certain.has(w));
    for (const ids of chunks(extra, WINDOW_CHUNK)) certainRows(inList(ids), ids, false);
  } else {
    for (const ids of chunks([...by.windowIds], WINDOW_CHUNK)) certainRows(inList(ids), ids, false);
  }
  // A window with band lines and no certain ones still owes its city-ledger receivables.
  const clOnly = new Map<string, number>();
  if (clDate !== undefined) {
    const need = [...band.keys()].filter((w) => !certain.has(w));
    for (const ids of chunks(need, WINDOW_CHUNK)) {
      const rows = deps.sql
        .exec(
          `SELECT folio_window_id AS w, SUM(amount_minor) AS cl FROM city_ledger_entry
            WHERE kind != 'payment' AND business_date <= ? AND folio_window_id IN (${ids.map(() => '?').join(',')})
            GROUP BY folio_window_id`,
          clDate,
          ...ids,
        )
        .toArray() as Array<{ w: string; cl: number }>;
      for (const r of rows) clOnly.set(r.w, Number(r.cl));
    }
  }

  const out = new Map<string, WindowSum>();
  for (const w of new Set([...certain.keys(), ...band.keys()])) {
    const c = certain.get(w);
    const b = band.get(w);
    const balance = (c?.sum ?? 0) + (b?.sum ?? 0) - (c ? c.cl : (clOnly.get(w) ?? 0));
    if (by.windowIds === undefined && balance === 0) continue;
    out.set(w, { balance, firstSeq: Math.min(c?.firstSeq ?? Infinity, b?.firstSeq ?? Infinity) });
  }
  return out;
}

/**
 * The tender of a PAYMENT line. A refund or chargeback line carries no payment id: its tender is the
 * original capture line's, found through `splitOf` (at most three hops). Null when none resolves.
 * The journal and the day statistics share this rule.
 */
export function tenderOfLine(
  line: Pick<Line, 'paymentId' | 'splitOf'>,
  byId: ReadonlyMap<string, Pick<Line, 'paymentId' | 'splitOf'>>,
  payments: ReadonlyMap<string, { tender: string }>,
): string | null {
  let cur: Pick<Line, 'paymentId' | 'splitOf'> | undefined = line;
  for (let hop = 0; cur !== undefined && hop < 3; hop++) {
    const tender = cur.paymentId ? payments.get(cur.paymentId)?.tender : undefined;
    if (tender) return tender;
    cur = cur.splitOf ? byId.get(cur.splitOf) : undefined;
  }
  return null;
}

type Column = 'charges' | 'taxes' | 'payments' | 'adjustments' | 'transfers';
const ADJUSTMENT_CODES = new Set(['DISCOUNT', 'FX_GAIN', 'FX_LOSS', 'CHARGEBACK_FEE']);

/**
 * The one movement column a ledger line belongs to. Every line lands in exactly one, so
 * opening + movements = closing by construction:
 *   payments    - charge code PAYMENT (payments, refunds, chargeback reversals)
 *   taxes       - tax children and the reversals of them
 *   transfers   - TRANSFER and TRANSFER_REVERSAL legs (net zero inside the combined ledger)
 *   adjustments - DISCOUNT, FX gain / loss and chargeback fee lines
 *   charges     - everything else (room, misc, fees, damage, split reversals and their parts)
 */
export function movementColumn(l: {
  code: string;
  source: string | null;
  tax: boolean;
}): Column {
  if (l.code === 'PAYMENT') return 'payments';
  if (l.tax) return 'taxes';
  if (l.source === 'TRANSFER' || l.source === 'TRANSFER_REVERSAL') return 'transfers';
  if (ADJUSTMENT_CODES.has(l.code)) return 'adjustments';
  return 'charges';
}

// ---------------------------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------------------------

export type PaymentInfo = {
  paymentId: string;
  reservationId: string;
  amountMinor: number;
  currency: string;
  tender: string;
  shiftId: string | null;
  externalReference: string | null;
};

/** The payment ids on the ledger's lines (the lines `tenderOfLine` can reach). */
export function paymentIdsOf(ledger: Ledger): string[] {
  const ids = new Set<string>();
  for (const l of ledger.byId.values()) if (l.paymentId) ids.add(l.paymentId);
  return [...ids];
}

/** Payments, all of them or (with `paymentIds`) just those ids. */
export function loadPayments(
  deps: Pick<CashierReportDeps, 'sql'>,
  paymentIds?: Iterable<string>,
): Map<string, PaymentInfo> {
  const select = `SELECT payment_id, reservation_id, amount_minor, currency, tender_type, shift_id, external_reference
         FROM payment`;
  let found: unknown[];
  if (paymentIds === undefined) {
    found = deps.sql.exec(select).toArray();
  } else {
    found = [];
    for (const ids of chunks([...new Set(paymentIds)], IN_CHUNK)) {
      found.push(...deps.sql.exec(`${select} WHERE payment_id IN (${ids.map(() => '?').join(',')})`, ...ids).toArray());
    }
  }
  const rows = found as Array<{
    payment_id: string;
    reservation_id: string;
    amount_minor: number;
    currency: string;
    tender_type: string;
    shift_id: string | null;
    external_reference: string | null;
  }>;
  return new Map(
    rows.map((r) => [
      r.payment_id,
      {
        paymentId: r.payment_id,
        reservationId: r.reservation_id,
        amountMinor: Number(r.amount_minor),
        currency: r.currency,
        tender: r.tender_type,
        shiftId: r.shift_id,
        externalReference: r.external_reference,
      },
    ]),
  );
}

type StayInfo = {
  reservationId: string;
  guestRef: string;
  status: string;
  arrival: string;
  departure: string;
  room: string | null;
  roomType: string | null;
};

const STAY_SQL = `SELECT r.reservation_id, r.guest_ref, r.status, r.arrival_date, r.departure_date,
        rm.code AS room_code, COALESCE(rt_alloc.name, rt_book.name) AS room_type_name
   FROM reservation r
   LEFT JOIN room rm ON rm.room_id = r.room_id
   LEFT JOIN room_type rt_alloc ON rt_alloc.room_type_id = r.allocated_room_type_id
   LEFT JOIN room_type rt_book ON rt_book.room_type_id = r.room_type_id`;

type StayRow = {
  reservation_id: string;
  guest_ref: string;
  status: string;
  arrival_date: string;
  departure_date: string;
  room_code: string | null;
  room_type_name: string | null;
};

const stayOf = (r: StayRow): StayInfo => ({
  reservationId: r.reservation_id,
  guestRef: r.guest_ref,
  status: r.status,
  arrival: r.arrival_date,
  departure: r.departure_date,
  room: r.room_code,
  roomType: r.room_type_name,
});

function stayLookup(deps: CashierReportDeps): (reservationId: string | null) => StayInfo | null {
  const cache = new Map<string, StayInfo | null>();
  return (id) => {
    if (!id) return null;
    if (cache.has(id)) return cache.get(id)!;
    const rows = deps.sql.exec(`${STAY_SQL} WHERE r.reservation_id = ?`, id).toArray() as StayRow[];
    const info = rows[0] ? stayOf(rows[0]) : null;
    cache.set(id, info);
    return info;
  };
}

/** Charge code to operator name, for reports that show a category (cashier and night-audit reports). */
export function chargeCodeNames(deps: { sql: SqlStorageLike }): Map<string, string> {
  const rows = deps.sql.exec(`SELECT code, name FROM charge_code`).toArray() as Array<{
    code: string;
    name: string;
  }>;
  return new Map(rows.map((r) => [r.code, r.name]));
}

type AuditEvent = {
  seq: number;
  at: number;
  actor: string;
  commandId: string;
  entityId: string;
  after: Record<string, unknown>;
  shiftId: string | null;
  reservationId: string | null;
};

const AUDIT_SELECT = `SELECT seq, at, actor, command_id, entity_id, after_json, shift_id, reservation_id FROM audit_log`;

type AuditRow = {
  seq: number;
  at: number;
  actor: string;
  command_id: string;
  entity_id: string;
  after_json: string;
  shift_id: string | null;
  reservation_id: string | null;
};

/** The audit rows of `commandIds` whose `at` is inside the instants the report dates `from`..`to` can fall on. */
function readAuditInRange(deps: CashierReportDeps, commandIds: readonly string[], from: string, to: string): AuditEvent[] {
  const [, , lo, hi] = rangeCandidateBindings(from, to);
  const rows = deps.sql
    .exec(
      `${AUDIT_SELECT}
        WHERE command_id IN (${commandIds.map(() => '?').join(', ')}) AND at >= ? AND at < ?
        ORDER BY seq`,
      ...commandIds,
      lo,
      hi,
    )
    .toArray() as AuditRow[];
  return rows.map(toAuditEvent);
}

function toAuditEvent(r: AuditRow): AuditEvent {
  let after: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(r.after_json) as unknown;
    if (parsed && typeof parsed === 'object') after = parsed as Record<string, unknown>;
  } catch {
    /* an unreadable payload reads as empty */
  }
  return {
    seq: Number(r.seq),
    at: Number(r.at),
    actor: r.actor,
    commandId: r.command_id,
    entityId: r.entity_id,
    after,
    shiftId: r.shift_id,
    reservationId: r.reservation_id,
  };
}

/** When each of the given shifts was opened. */
function shiftOpenedAtMap(deps: CashierReportDeps, shiftIds: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const ids of chunks([...new Set(shiftIds)], IN_CHUNK)) {
    const rows = deps.sql
      .exec(`SELECT shift_id, opened_at FROM shift WHERE shift_id IN (${ids.map(() => '?').join(',')})`, ...ids)
      .toArray() as Array<{ shift_id: string; opened_at: number }>;
    for (const r of rows) out.set(r.shift_id, Number(r.opened_at));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 1. Cashier summary
// ---------------------------------------------------------------------------------------------

function buildCashierSummary(deps: CashierReportDeps, p: { from: string; to: string }): Built | null {
  const shifts = deps.sql
    .exec(
      `SELECT shift_id, cashier_user_id, business_date, opened_at, closed_at, opening_float,
              closing_count, variance, status
         FROM shift
        WHERE business_date >= ? AND business_date <= ?
        ORDER BY opened_at, shift_id
        LIMIT ?`,
      p.from,
      p.to,
      REPORT_ROW_CAP + 1,
    )
    .toArray() as Array<{
    shift_id: string;
    cashier_user_id: string;
    business_date: string;
    opened_at: number;
    closed_at: number | null;
    opening_float: number;
    closing_count: number | null;
    variance: number | null;
    status: string;
  }>;
  if (shifts.length > REPORT_ROW_CAP) return null;
  const sums = {
    openingFloat: 0,
    expectedCash: 0,
    countedCash: 0,
    variance: 0,
    cash: 0,
    card: 0,
    upi: 0,
  };
  const rows = shifts.map((s) => {
    const tender = deps.shiftTenderTotals(s.shift_id, s.status);
    const open = s.status === 'OPEN';
    // An open shift keeps its cash hidden (blind count), here as on the shift screen.
    const cash = open ? null : (tender.cashMinor ?? 0);
    const expected = open ? null : deps.shiftExpectedCash(s.shift_id, Number(s.opening_float));
    sums.openingFloat += Number(s.opening_float);
    if (expected !== null) sums.expectedCash += expected;
    if (s.closing_count !== null) sums.countedCash += Number(s.closing_count);
    if (s.variance !== null) sums.variance += Number(s.variance);
    if (cash !== null) sums.cash += cash;
    sums.card += tender.cardMinor;
    sums.upi += tender.upiMinor;
    return {
      cashier: s.cashier_user_id,
      businessDate: s.business_date,
      status: SHIFT_WORD[s.status] ?? s.status,
      openedAt: Number(s.opened_at),
      closedAt: s.closed_at === null ? null : Number(s.closed_at),
      openingFloat: Number(s.opening_float),
      expectedCash: expected,
      countedCash: s.closing_count === null ? null : Number(s.closing_count),
      variance: s.variance === null ? null : Number(s.variance),
      cash,
      card: tender.cardMinor,
      upi: tender.upiMinor,
    };
  });
  return { rows, totals: sums };
}

// ---------------------------------------------------------------------------------------------
// 2. Cashier audit and 3. corrections (both read the audit log, with amounts from the ledger)
// ---------------------------------------------------------------------------------------------

const PAYMENT_RECEIVED_COMMANDS = new Set([
  'folio.capture',
  'folio.record_cash_payment',
  'folio.record_upi_payment',
]);

/** Refund lines of a payment, oldest first (`<payment>:refund:<n>`). */
function refundLinesByPayment(ledger: Ledger): Map<string, Line[]> {
  const out = new Map<string, Line[]>();
  for (const l of ledger.lines) {
    if (l.source !== 'PAYMENT_REFUND' || l.splitOf == null) continue;
    const capture = ledger.byId.get(l.splitOf);
    const paymentId = capture?.paymentId ?? l.id.split(':refund:')[0]!;
    const list = out.get(paymentId) ?? [];
    list.push(l);
    out.set(paymentId, list);
  }
  return out;
}

function captureLineByPayment(ledger: Ledger): Map<string, Line> {
  const out = new Map<string, Line>();
  for (const l of ledger.lines) {
    if (l.source === 'PAYMENT' && l.paymentId != null && !out.has(l.paymentId)) out.set(l.paymentId, l);
  }
  return out;
}

type PaymentSideEvent = {
  at: number;
  seq: number;
  date: string;
  actor: string;
  shiftId: string | null;
  kind: 'received' | 'refund' | 'hold' | 'voided' | 'discount';
  payment: PaymentInfo | null;
  reservationId: string | null;
  /** Ledger-currency amount, signed as cash moves (received +, refund -); null when unknown. */
  amount: number | null;
  reference: string | null;
  reason: string | null;
};

const PAYMENT_SIDE_COMMANDS = [
  'folio.authorize',
  'folio.capture',
  'folio.record_cash_payment',
  'folio.record_upi_payment',
  'folio.refund',
  'folio.void',
  'folio.post_discount',
];

/**
 * The payment-side audit rows that can belong to an event dated `from`..`to`. An event is dated by
 * its ledger line (received, refund, discount) or by `at` (everything else), so a row qualifies by:
 *   - `at` inside the instants those dates can fall on; or
 *   - its entity being a line that might be dated in range (a discount), the payment on such a line
 *     (a capture), or the payment a refund line in range belongs to (the capture's payment id, else
 *     the id prefix before `:refund:`, as `refundLinesByPayment` reads it).
 * Both are supersets: the exact date test still runs on the events.
 */
function readPaymentSideAudit(deps: CashierReportDeps, from: string, to: string): Map<number, AuditEvent> {
  const out = new Map<number, AuditEvent>();
  for (const e of readAuditInRange(deps, PAYMENT_SIDE_COMMANDS, from, to)) out.set(e.seq, e);
  const bind = rangeCandidateBindings(from, to);
  const rows = deps.sql
    .exec(
      `WITH cand AS MATERIALIZED (
         SELECT fl.folio_line_id AS id, fl.payment_id AS payment_id, fl.source AS source, fl.split_of AS split_of
           FROM folio_line fl
          WHERE ${rangeLinesSql()})
       ${AUDIT_SELECT}
        WHERE command_id IN (${PAYMENT_SIDE_COMMANDS.map(() => '?').join(', ')})
          AND entity_id IN (
            SELECT id FROM cand
            UNION SELECT payment_id FROM cand WHERE payment_id IS NOT NULL
            UNION SELECT c.payment_id FROM cand r JOIN folio_line c ON c.folio_line_id = r.split_of
                   WHERE r.source = 'PAYMENT_REFUND' AND c.payment_id IS NOT NULL
            UNION SELECT CASE WHEN instr(id, ':refund:') > 0 THEN substr(id, 1, instr(id, ':refund:') - 1) ELSE id END
                    FROM cand WHERE source = 'PAYMENT_REFUND' AND split_of IS NOT NULL)
        ORDER BY seq`,
      ...bind,
      ...bind,
      ...PAYMENT_SIDE_COMMANDS,
    )
    .toArray() as AuditRow[];
  for (const r of rows) out.set(Number(r.seq), toAuditEvent(r));
  return out;
}

/**
 * Payment-side events dated `from`..`to` or near it, from the audit log, each joined to its ledger
 * line for the amount; the caller applies the exact date filter. Reads the rows that can matter
 * (`readPaymentSideAudit`), then for the payments they name every line the event rules look at:
 * all lines with that payment id (the first `PAYMENT` one is the capture), every refund line that
 * belongs to the payment, and every `folio.refund` audit row of the payment (the n-th audit row
 * pairs with the n-th refund line). So captures, refund indices and dates come out as from the
 * whole ledger and the whole log.
 */
function paymentSideEvents(deps: CashierReportDeps, from: string, to: string): PaymentSideEvent[] {
  const rows = readPaymentSideAudit(deps, from, to);
  const paymentIds = new Set<string>();
  const discountIds = new Set<string>();
  for (const e of rows.values()) (e.commandId === 'folio.post_discount' ? discountIds : paymentIds).add(e.entityId);

  for (const ids of chunks([...paymentIds], IN_CHUNK - 1)) {
    const refundRows = deps.sql
      .exec(
        `${AUDIT_SELECT} WHERE command_id = 'folio.refund' AND entity_id IN (${ids.map(() => '?').join(',')}) ORDER BY seq`,
        ...ids,
      )
      .toArray() as AuditRow[];
    for (const r of refundRows) rows.set(Number(r.seq), toAuditEvent(r));
  }
  const audit = [...rows.values()].sort((a, b) => a.seq - b.seq);

  const byId = new Map<string, Line>();
  const load = (where: string, ...bindings: unknown[]) => {
    for (const r of deps.sql.exec(`${LEDGER_SELECT} WHERE ${where}`, ...bindings).toArray() as RawLine[]) {
      byId.set(r.folio_line_id, toLine(r));
    }
  };
  const inList = (ids: readonly string[]) => ids.map(() => '?').join(',');
  for (const ids of chunks([...paymentIds], IN_CHUNK)) load(`fl.payment_id IN (${inList(ids)})`, ...ids);
  // Refund lines of those payments: those pointing at one of their lines, or named `<payment>:refund:<n>`.
  for (const ids of chunks([...byId.keys()], IN_CHUNK)) {
    load(`fl.source = 'PAYMENT_REFUND' AND fl.split_of IN (${inList(ids)})`, ...ids);
  }
  for (const ids of chunks([...paymentIds], 40)) {
    load(
      `fl.source = 'PAYMENT_REFUND' AND fl.split_of IS NOT NULL AND (${ids
        .map(() => '(fl.folio_line_id >= ? AND fl.folio_line_id < ?)')
        .join(' OR ')})`,
      ...ids.flatMap((id) => [`${id}:refund:`, `${id}:refund;`]),
    );
  }
  for (const ids of chunks([...discountIds], IN_CHUNK)) load(`fl.folio_line_id IN (${inList(ids)})`, ...ids);
  expandReferences(deps, byId);
  const ledger: Ledger = { lines: stampedById(deps, byId), byId };

  const payments = loadPayments(deps, paymentIds);
  const captures = captureLineByPayment(ledger);
  const refunds = refundLinesByPayment(ledger);
  const refundSeen = new Map<string, number>();
  const events: PaymentSideEvent[] = [];
  for (const a of audit) {
    const payment = payments.get(a.entityId) ?? null;
    const sameCurrency = payment !== null && payment.currency === deps.currency;
    if (PAYMENT_RECEIVED_COMMANDS.has(a.commandId)) {
      const line = captures.get(a.entityId);
      events.push({
        at: a.at,
        seq: a.seq,
        date: line?.date ?? deps.dateOfInstant(a.at),
        actor: a.actor,
        shiftId: a.shiftId ?? payment?.shiftId ?? null,
        kind: 'received',
        payment,
        reservationId: a.reservationId ?? payment?.reservationId ?? null,
        amount: line ? -line.ledger : null,
        reference: payment?.externalReference ?? null,
        reason: null,
      });
    } else if (a.commandId === 'folio.refund') {
      const n = refundSeen.get(a.entityId) ?? 0;
      refundSeen.set(a.entityId, n + 1);
      const line = refunds.get(a.entityId)?.[n];
      events.push({
        at: a.at,
        seq: a.seq,
        date: line?.date ?? deps.dateOfInstant(a.at),
        actor: a.actor,
        // A refund is not attributed to a shift.
        shiftId: a.shiftId,
        kind: 'refund',
        payment,
        reservationId: a.reservationId ?? payment?.reservationId ?? null,
        amount: line ? -line.ledger : null,
        reference: line?.externalReference ?? null,
        reason: null,
      });
    } else if (a.commandId === 'folio.authorize') {
      events.push({
        at: a.at,
        seq: a.seq,
        date: deps.dateOfInstant(a.at),
        actor: a.actor,
        shiftId: a.shiftId ?? payment?.shiftId ?? null,
        kind: 'hold',
        payment,
        reservationId: a.reservationId ?? payment?.reservationId ?? null,
        amount: sameCurrency ? payment!.amountMinor : null,
        reference: null,
        reason: null,
      });
    } else if (a.commandId === 'folio.void') {
      events.push({
        at: a.at,
        seq: a.seq,
        date: deps.dateOfInstant(a.at),
        actor: a.actor,
        shiftId: a.shiftId,
        kind: 'voided',
        payment,
        reservationId: a.reservationId ?? payment?.reservationId ?? null,
        amount: sameCurrency ? payment!.amountMinor : null,
        reference: null,
        reason: a.after.automated === true ? 'Hold lapsed and was released automatically' : null,
      });
    } else if (a.commandId === 'folio.post_discount') {
      const line = ledger.byId.get(a.entityId);
      events.push({
        at: a.at,
        seq: a.seq,
        date: line?.date ?? deps.dateOfInstant(a.at),
        actor: a.actor,
        shiftId: null,
        kind: 'discount',
        payment: null,
        reservationId: a.reservationId ?? line?.reservationId ?? null,
        amount: line ? line.ledger : null,
        reference: null,
        reason: typeof a.after.reason === 'string' ? a.after.reason : null,
      });
    }
  }
  return events;
}

const AUDIT_KIND_WORD: Record<string, string> = {
  received: 'Payment received',
  refund: 'Refund',
  hold: 'Card hold placed',
  voided: 'Card hold voided',
};

function buildCashierAudit(
  deps: CashierReportDeps,
  p: { from: string; to: string; tender?: string; cashier?: string },
): Built | null {
  const stay = stayLookup(deps);
  const events = paymentSideEvents(deps, p.from, p.to)
    .filter((e) => e.kind !== 'discount')
    .filter((e) => e.date >= p.from && e.date <= p.to)
    .filter((e) => (p.tender ? e.payment?.tender === p.tender : true))
    .filter((e) => (p.cashier ? e.actor === p.cashier : true))
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
  if (events.length > REPORT_ROW_CAP) return null;
  const opened = shiftOpenedAtMap(
    deps,
    events.flatMap((e) => (e.shiftId ? [e.shiftId] : [])),
  );
  let net = 0;
  const rows = events.map((e) => {
    if ((e.kind === 'received' || e.kind === 'refund') && e.amount !== null) net += e.amount;
    const s = stay(e.reservationId);
    return {
      at: e.at,
      businessDate: e.date,
      cashier: e.actor,
      shiftOpenedAt: e.shiftId ? (opened.get(e.shiftId) ?? null) : null,
      tender: tenderWord(e.payment?.tender),
      kind: AUDIT_KIND_WORD[e.kind] ?? e.kind,
      amount: e.amount,
      reservation: e.reservationId ? reservationConfirmation(e.reservationId) : null,
      guest: s?.guestRef ?? null,
      reference: e.reference,
    };
  });
  return { rows, totals: { amount: net } };
}

function buildCorrections(deps: CashierReportDeps, p: { from: string; to: string }): Built | null {
  const stay = stayLookup(deps);
  type Row = { at: number; seq: number; row: ReportRow };
  const out: Row[] = [];
  const push = (
    at: number,
    seq: number,
    kind: string,
    actor: string,
    reservationId: string | null,
    amount: number | null,
    reason: string | null,
    reference: string | null,
  ) => {
    const s = stay(reservationId);
    out.push({
      at,
      seq,
      row: {
        kind,
        at,
        actor,
        reservation: reservationId ? reservationConfirmation(reservationId) : null,
        guest: s?.guestRef ?? null,
        amount,
        reason,
        reference,
      },
    });
  };
  for (const e of paymentSideEvents(deps, p.from, p.to)) {
    if (e.date < p.from || e.date > p.to) continue;
    if (e.kind === 'voided') {
      push(e.at, e.seq, 'Payment voided', e.actor, e.reservationId, e.amount, e.reason, tenderWord(e.payment?.tender) || null);
    } else if (e.kind === 'refund') {
      push(e.at, e.seq, 'Refund', e.actor, e.reservationId, e.amount, null, e.reference);
    } else if (e.kind === 'discount') {
      push(e.at, e.seq, 'Discount', e.actor, e.reservationId, e.amount, e.reason, null);
    }
  }
  const invoices = readAuditInRange(deps, ['invoice.void'], p.from, p.to);
  for (const a of invoices) {
    const date = deps.dateOfInstant(a.at);
    if (date < p.from || date > p.to) continue;
    const inv = deps.sql
      .exec(`SELECT invoice_number, reservation_id FROM invoice WHERE invoice_id = ?`, a.entityId)
      .toArray() as Array<{ invoice_number: string; reservation_id: string }>;
    push(
      a.at,
      a.seq,
      'Invoice voided',
      a.actor,
      a.reservationId ?? inv[0]?.reservation_id ?? null,
      null,
      typeof a.after.reason === 'string' ? a.after.reason : null,
      inv[0]?.invoice_number ?? null,
    );
  }
  for (const a of readAuditInRange(deps, ['reservations.undo_check_out'], p.from, p.to)) {
    const date = deps.dateOfInstant(a.at);
    if (date < p.from || date > p.to) continue;
    push(
      a.at,
      a.seq,
      'Check-out undone',
      a.actor,
      a.reservationId ?? a.entityId,
      null,
      typeof a.after.reason === 'string' ? a.after.reason : null,
      null,
    );
  }
  out.sort((x, y) => x.at - y.at || x.seq - y.seq);
  if (out.length > REPORT_ROW_CAP) return null;
  return { rows: out.map((o) => o.row), totals: null };
}

// ---------------------------------------------------------------------------------------------
// 4. Deposit activity, 5. Deposit ledger
// ---------------------------------------------------------------------------------------------

/**
 * When each of the given reservations first checked in, from the audit log. An audit row counts for
 * `reservation_id`, else `entity_id`; the first one by `seq` wins.
 */
function firstCheckInByReservation(deps: CashierReportDeps, reservationIds: Iterable<string>): Map<string, number> {
  const first = new Map<string, number>();
  // Each id is bound twice (the reservation column, the entity column): half a statement of ids per chunk.
  for (const ids of chunks([...new Set(reservationIds)], Math.floor((IN_CHUNK - 1) / 2))) {
    const list = ids.map(() => '?').join(',');
    const rows = deps.sql
      .exec(
        `${AUDIT_SELECT}
          WHERE command_id = 'reservations.check_in'
            AND (reservation_id IN (${list}) OR (reservation_id IS NULL AND entity_id IN (${list})))
          ORDER BY seq`,
        ...ids,
        ...ids,
      )
      .toArray() as AuditRow[];
    for (const row of rows) {
      const a = toAuditEvent(row);
      const id = a.reservationId ?? a.entityId;
      if (!first.has(id)) first.set(id, a.at);
    }
  }
  return first;
}

function buildDepositActivity(
  deps: CashierReportDeps,
  ledger: Ledger,
  p: { from: string; to: string },
): Built | null {
  const stay = stayLookup(deps);
  const payments = loadPayments(deps, paymentIdsOf(ledger));
  // Received before the stay checked in; a stay checked in with no record of when counts a payment
  // dated before its arrival.
  const preArrival = (line: Line): boolean => {
    const s = stay(line.reservationId);
    if (!s) return false;
    const at = firstCheckIn.get(line.reservationId);
    if (at !== undefined) return line.createdAt < at;
    if (s.status === 'checked_in' || s.status === 'checked_out') return line.date < s.arrival;
    return true;
  };
  const candidates = ledger.lines
    .filter(
      (l) =>
        l.windowKind === 'GUEST' &&
        l.code === 'PAYMENT' &&
        (l.source === 'PAYMENT' || l.source === 'PAYMENT_REFUND') &&
        l.date >= p.from &&
        l.date <= p.to,
    )
    .sort((a, b) => (a.date === b.date ? a.createdAt - b.createdAt || a.seq - b.seq : a.date < b.date ? -1 : 1));
  // When each candidate's stay checked in: only the stays of the candidates' captures matter.
  const captureOf = (l: Line): Line | undefined =>
    l.source === 'PAYMENT_REFUND' && l.splitOf ? ledger.byId.get(l.splitOf) : l;
  const firstCheckIn = firstCheckInByReservation(
    deps,
    candidates.flatMap((l) => {
      const capture = captureOf(l);
      return capture ? [capture.reservationId] : [];
    }),
  );
  const rows: ReportRow[] = [];
  let net = 0;
  for (const l of candidates) {
    const capture = captureOf(l);
    if (!capture || !preArrival(capture)) continue;
    const payment = capture.paymentId ? payments.get(capture.paymentId) : undefined;
    const s = stay(l.reservationId);
    const amount = -l.ledger;
    net += amount;
    rows.push({
      date: l.date,
      kind: l.source === 'PAYMENT_REFUND' ? 'Advance refunded' : 'Advance received',
      reservation: reservationConfirmation(l.reservationId),
      guest: s?.guestRef ?? null,
      arrival: s?.arrival ?? null,
      tender: tenderWord(payment?.tender),
      amount,
    });
  }
  if (rows.length > REPORT_ROW_CAP) return null;
  return { rows, totals: { amount: net } };
}

function buildDepositLedger(deps: CashierReportDeps, date: string): Built | null {
  const stays = deps.sql
    .exec(
      `${STAY_SQL}
        WHERE r.status IN ('pending', 'confirmed') AND r.arrival_date > ?
        ORDER BY r.arrival_date, r.reservation_id`,
      date,
    )
    .toArray() as StayRow[];
  const rows: ReportRow[] = [];
  let total = 0;
  for (const r of stays) {
    const advance = deps.advancePaidMinor(deps.guestWindowId(r.reservation_id));
    if (advance <= 0) continue;
    total += advance;
    rows.push({
      reservation: reservationConfirmation(r.reservation_id),
      guest: r.guest_ref,
      arrival: r.arrival_date,
      departure: r.departure_date,
      advance,
    });
  }
  if (rows.length > REPORT_ROW_CAP) return null;
  return { rows, totals: { advance: total } };
}

// ---------------------------------------------------------------------------------------------
// 6. Detailed folio
// ---------------------------------------------------------------------------------------------

function buildDetailedFolio(
  deps: CashierReportDeps,
  ledger: Ledger,
  reservationId: string,
): Built | { notFound: true } | null {
  const stays = deps.sql
    .exec(`${STAY_SQL} WHERE r.reservation_id = ?`, reservationId)
    .toArray() as StayRow[];
  if (!stays[0]) return { notFound: true };
  const s = stayOf(stays[0]);
  const names = chargeCodeNames(deps);
  const payments = loadPayments(deps, paymentIdsOf(ledger));
  const nameOf = (code: string) => names.get(code) ?? code;

  const mine = ledger.lines.filter((l) => l.reservationId === reservationId);
  const windows = new Map<string, { kind: string; billedParty: string | null; lines: Line[] }>();
  for (const l of mine) {
    const w = windows.get(l.windowId) ?? { kind: l.windowKind, billedParty: l.billedParty, lines: [] };
    w.lines.push(l);
    windows.set(l.windowId, w);
  }
  // A window with no lines yet still belongs in the statement; it has nothing to show.
  const orderedWindows = [...windows.entries()].sort(
    ([ida, a], [idb, b]) =>
      (WINDOW_RANK[a.kind] ?? 3) - (WINDOW_RANK[b.kind] ?? 3) || (ida < idb ? -1 : ida > idb ? 1 : 0),
  );

  const describe = (l: Line): string => {
    if (l.code === 'PAYMENT') {
      const capture = l.source === 'PAYMENT_REFUND' && l.splitOf ? ledger.byId.get(l.splitOf) : l;
      const tender = capture?.paymentId ? payments.get(capture.paymentId)?.tender : undefined;
      const word = tenderWord(tender);
      if (l.source === 'PAYMENT_REFUND') return `${word ? `${word} ` : ''}refund`.replace(/^./, (c) => c.toUpperCase());
      if (l.source === 'CHARGEBACK') return 'Chargeback';
      return `${word ? `${word} ` : ''}payment`.replace(/^./, (c) => c.toUpperCase());
    }
    if (l.taxOf != null) {
      const parent = ledger.byId.get(l.taxOf);
      return `Tax · ${parent ? nameOf(parent.code) : nameOf(l.code)}`;
    }
    if (l.tax) return `Tax · ${nameOf(l.code)} (reversed)`;
    if (l.source === 'SPLIT_REVERSAL') return `${nameOf(l.code)} · split reversal`;
    if (l.source === 'TRANSFER_REVERSAL') return `${nameOf(l.code)} · moved to another window`;
    if (l.source === 'TRANSFER') return `${nameOf(l.code)} · moved from another window`;
    return nameOf(l.code);
  };

  const rows: ReportRow[] = [];
  const stay = { charge: 0, tax: 0, payment: 0 };
  for (const [, w] of orderedWindows) {
    const label = windowWord(w.kind, w.billedParty);
    const ordered = [...w.lines].sort((a, b) =>
      a.date === b.date ? a.createdAt - b.createdAt || a.seq - b.seq : a.date < b.date ? -1 : 1,
    );
    // Tax children follow their parent line, as the folio screen shows them.
    const children = new Map<string, Line[]>();
    const roots: Line[] = [];
    for (const l of ordered) {
      if (l.taxOf != null && w.lines.some((p) => p.id === l.taxOf)) {
        const list = children.get(l.taxOf) ?? [];
        list.push(l);
        children.set(l.taxOf, list);
      } else {
        roots.push(l);
      }
    }
    const seq: Line[] = [];
    for (const r of roots) {
      seq.push(r);
      seq.push(...(children.get(r.id) ?? []));
    }
    const sub = { charge: 0, tax: 0, payment: 0 };
    let running = 0;
    for (const l of seq) {
      const isPayment = l.code === 'PAYMENT';
      const col = isPayment ? 'payment' : l.tax ? 'tax' : 'charge';
      sub[col] += l.ledger;
      running += l.ledger;
      rows.push({
        date: l.date,
        window: label,
        code: nameOf(l.code),
        description: describe(l),
        charge: col === 'charge' ? l.ledger : null,
        tax: col === 'tax' ? l.ledger : null,
        payment: col === 'payment' ? l.ledger : null,
        balance: running,
      });
    }
    stay.charge += sub.charge;
    stay.tax += sub.tax;
    stay.payment += sub.payment;
    if (seq.length > 0) {
      rows.push({
        subtotal: 1,
        date: null,
        window: label,
        code: null,
        description: 'Window total',
        charge: sub.charge,
        tax: sub.tax,
        payment: sub.payment,
        balance: running,
      });
    }
  }
  if (rows.length > REPORT_ROW_CAP) return null;
  return {
    rows,
    totals: {
      description: 'Stay total',
      charge: stay.charge,
      tax: stay.tax,
      payment: stay.payment,
      balance: stay.charge + stay.tax + stay.payment,
    },
    stay: {
      confirmation: reservationConfirmation(s.reservationId),
      guest: s.guestRef,
      arrival: s.arrival,
      departure: s.departure,
      status: s.status,
      room: s.room,
      roomType: s.roomType,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 7. Open-folio register
// ---------------------------------------------------------------------------------------------

function buildOpenFolioRegister(deps: CashierReportDeps, date: string): Built | null {
  const holds = deps.sql
    .exec(
      `SELECT h.hold_id, h.reservation_id, h.folio_window_id, h.status, h.reason, h.follow_up_date,
              h.close_by_date, h.placed_at, h.ended_at,
              r.guest_ref, r.departure_date, rm.code AS room_code
         FROM folio_hold h
         JOIN reservation r ON r.reservation_id = h.reservation_id
         LEFT JOIN room rm ON rm.room_id = r.room_id
        ORDER BY h.close_by_date, h.hold_id`,
    )
    .toArray() as Array<{
    hold_id: string;
    reservation_id: string;
    folio_window_id: string;
    status: string;
    reason: string;
    follow_up_date: string;
    close_by_date: string;
    placed_at: number;
    ended_at: number | null;
    guest_ref: string;
    departure_date: string;
    room_code: string | null;
  }>;
  const active = holds.filter((h) => {
    if (deps.dateOfInstant(Number(h.placed_at)) > date) return false;
    if (h.status === 'ACTIVE') return true;
    return h.ended_at !== null && deps.dateOfInstant(Number(h.ended_at)) > date;
  });
  if (active.length === 0) return { rows: [], totals: { balance: 0 } };
  // The balance as at the end of the date; today's is the live window balance.
  let asOf: Map<string, number> | null = null;
  if (date < deps.businessDate) {
    // Lines dated up to the end of `date`, summed for the hold windows only.
    const sums = sumLedgerBefore(deps, addDays(date, 1), {
      windowIds: [...new Set(active.map((h) => h.folio_window_id))],
    });
    asOf = new Map([...sums].map(([windowId, w]) => [windowId, w.balance]));
  }
  let total = 0;
  const rows = active.map((h) => {
    const balance = asOf ? (asOf.get(h.folio_window_id) ?? 0) : deps.windowBalanceMinor(h.folio_window_id);
    total += balance;
    return {
      reservation: reservationConfirmation(h.reservation_id),
      guest: h.guest_ref,
      room: h.room_code,
      departure: h.departure_date,
      reason: h.reason,
      followUp: h.follow_up_date,
      closeBy: h.close_by_date,
      overdue: yesNo(h.close_by_date < date),
      balance,
    };
  });
  if (rows.length > REPORT_ROW_CAP) return null;
  return { rows, totals: { balance: total } };
}

// ---------------------------------------------------------------------------------------------
// 8. Tax report
// ---------------------------------------------------------------------------------------------

function buildTaxReport(
  deps: CashierReportDeps,
  ledger: Ledger,
  p: { from: string; to: string },
): Built | null {
  const names = chargeCodeNames(deps);
  const nameOf = (code: string) => names.get(code) ?? code;
  // Non-tax reversal lines by (original line, source): the reversed parent of a reversed tax line.
  // Only those of the parents the range's reversed tax lines point at are read; the last one by rowid wins.
  const wantedParents = new Set<string>();
  for (const l of ledger.lines) {
    if (!l.tax || l.date < p.from || l.date > p.to || l.taxOf != null || l.splitOf == null || l.source == null) continue;
    const original = ledger.byId.get(l.splitOf);
    if (original?.taxOf != null) wantedParents.add(original.taxOf);
  }
  const reversalParents = new Map<string, Line>();
  for (const ids of chunks([...wantedParents], IN_CHUNK - 2)) {
    const raw = deps.sql
      .exec(
        `${LEDGER_SELECT}
          WHERE fl.source IN ('SPLIT_REVERSAL', 'TRANSFER_REVERSAL') AND fl.split_of IN (${ids.map(() => '?').join(',')})
          ORDER BY fl.rowid`,
        ...ids,
      )
      .toArray() as RawLine[];
    for (const r of raw) {
      const l = toLine(r);
      // A tax line is a tax child or the reversal of one; a reversal here points at a parent that has no tax parent.
      if (l.taxOf != null || ledger.byId.get(l.splitOf!)?.taxOf != null) continue;
      reversalParents.set(`${l.splitOf}|${l.source}`, l);
    }
  }
  type Cell = { date: string; code: string; taxable: number; tax: number; parents: Set<string> };
  const cells = new Map<string, Cell>();
  for (const l of ledger.lines) {
    if (!l.tax || l.date < p.from || l.date > p.to) continue;
    let parent: Line | undefined;
    if (l.taxOf != null) {
      parent = ledger.byId.get(l.taxOf);
    } else if (l.splitOf != null && l.source != null) {
      const original = ledger.byId.get(l.splitOf);
      if (original?.taxOf != null) parent = reversalParents.get(`${original.taxOf}|${l.source}`);
    }
    const key = `${l.date}|${l.code}`;
    const cell = cells.get(key) ?? { date: l.date, code: l.code, taxable: 0, tax: 0, parents: new Set() };
    cell.tax += l.ledger;
    if (parent && !cell.parents.has(parent.id)) {
      cell.parents.add(parent.id);
      cell.taxable += parent.ledger;
    }
    cells.set(key, cell);
  }
  const sorted = [...cells.values()]
    .filter((c) => c.tax !== 0 || c.taxable !== 0)
    .sort((a, b) => (a.date === b.date ? (a.code < b.code ? -1 : 1) : a.date < b.date ? -1 : 1));
  const rows: ReportRow[] = sorted.map((c) => ({
    date: c.date,
    taxCode: nameOf(c.code),
    taxable: c.taxable,
    tax: c.tax,
  }));
  // A totals row for each tax, after the dated rows.
  const perCode = new Map<string, { taxable: number; tax: number }>();
  let taxTotal = 0;
  for (const c of sorted) {
    const t = perCode.get(c.code) ?? { taxable: 0, tax: 0 };
    t.taxable += c.taxable;
    t.tax += c.tax;
    perCode.set(c.code, t);
    taxTotal += c.tax;
  }
  for (const [code, t] of [...perCode.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    rows.push({ subtotal: 1, date: null, taxCode: `${nameOf(code)} total`, taxable: t.taxable, tax: t.tax });
  }
  if (rows.length > REPORT_ROW_CAP) return null;
  return { rows, totals: { tax: taxTotal } };
}

// ---------------------------------------------------------------------------------------------
// 9. Trial balance, 10. Guest trial balance
// ---------------------------------------------------------------------------------------------

function buildTrialBalance(
  deps: CashierReportDeps,
  ledger: Ledger,
  p: { from: string; to: string },
): Built | null {
  const zero = () => ({ charges: 0, taxes: 0, payments: 0, adjustments: 0, transfers: 0 });
  const byDate = new Map<string, ReturnType<typeof zero>>();
  // `ledger` holds the lines dated in the range; what came before is a sum, never loaded.
  const opening = sumLedgerBefore(deps, p.from);
  for (const l of ledger.lines) {
    const m = byDate.get(l.date) ?? zero();
    m[movementColumn(l)] += l.ledger;
    byDate.set(l.date, m);
  }
  // City ledger entries: a receivable (charge, adjustment) is posted for a COMPANY window with no
  // folio line, so the window keeps its balance. It leaves the guest ledger here, as a transfer to
  // the city ledger dated by the entry's business date, so the two sections never count it twice.
  const before = deps.sql
    .exec(
      `SELECT COALESCE(SUM(CASE WHEN kind = 'payment' THEN -amount_minor ELSE amount_minor END), 0) AS ar,
              COALESCE(SUM(CASE WHEN kind != 'payment' THEN amount_minor ELSE 0 END), 0) AS receivables
         FROM city_ledger_entry WHERE business_date < ?`,
      p.from,
    )
    .toArray()[0] as { ar: number; receivables: number };
  const arOpening = Number(before.ar);
  const receivablesBefore = Number(before.receivables);
  const entries = deps.sql
    .exec(
      `SELECT kind, amount_minor, business_date FROM city_ledger_entry WHERE business_date >= ? AND business_date <= ?`,
      p.from,
      p.to,
    )
    .toArray() as Array<{ kind: string; amount_minor: number; business_date: string }>;
  const arByDate = new Map<string, { receivables: number; settlements: number }>();
  for (const e of entries) {
    const amount = Number(e.amount_minor);
    const cell = arByDate.get(e.business_date) ?? { receivables: 0, settlements: 0 };
    if (e.kind === 'payment') cell.settlements += amount;
    else cell.receivables += amount;
    arByDate.set(e.business_date, cell);
  }
  const rows: ReportRow[] = [];
  let running = opening - receivablesBefore;
  for (const d of dateRange(p.from, p.to)) {
    const m = byDate.get(d) ?? zero();
    m.transfers -= arByDate.get(d)?.receivables ?? 0;
    const closing = running + m.charges + m.taxes + m.payments + m.adjustments + m.transfers;
    rows.push({
      section: 'Guest ledger',
      date: d,
      opening: running,
      charges: m.charges,
      taxes: m.taxes,
      payments: m.payments,
      adjustments: m.adjustments,
      transfers: m.transfers,
      closing,
    });
    running = closing;
  }
  let arRunning = arOpening;
  for (const d of dateRange(p.from, p.to)) {
    const cell = arByDate.get(d) ?? { receivables: 0, settlements: 0 };
    const closing = arRunning + cell.receivables - cell.settlements;
    rows.push({
      section: 'City ledger',
      date: d,
      opening: arRunning,
      charges: cell.receivables,
      taxes: null,
      payments: -cell.settlements,
      adjustments: null,
      transfers: null,
      closing,
    });
    arRunning = closing;
  }
  return { rows, totals: null };
}

function buildGuestTrialBalance(deps: CashierReportDeps, date: string): Built | null {
  // Windows with a line dated up to the end of `date` and a balance left after the receivables
  // posted to the city ledger for them (those left the guest ledger, see the trial balance).
  const open = sumLedgerBefore(deps, addDays(date, 1), { cityLedgerThrough: date });
  if (open.size === 0) return { rows: [], totals: { balance: 0 } };

  // Each window as its first dated line shows it (`loadLedger` met windows in that order), and its stay.
  type Open = { windowId: string; balance: number; firstSeq: number; reservationId: string; windowKind: string; billedParty: string | null };
  const first = new Map<number, { reservationId: string; windowKind: string; billedParty: string | null }>();
  for (const seqs of chunks([...open.values()].map((w) => w.firstSeq), IN_CHUNK)) {
    const rows = deps.sql
      .exec(
        `SELECT fl.rowid AS seq, fl.reservation_id, fw.kind AS window_kind, fw.billed_party
           FROM folio_line fl JOIN folio_window fw ON fw.folio_window_id = fl.folio_window_id
          WHERE fl.rowid IN (${seqs.map(() => '?').join(',')})`,
        ...seqs,
      )
      .toArray() as Array<{ seq: number; reservation_id: string; window_kind: string; billed_party: string | null }>;
    for (const r of rows) {
      first.set(Number(r.seq), { reservationId: r.reservation_id, windowKind: r.window_kind, billedParty: r.billed_party });
    }
  }
  const balances: Open[] = [...open.entries()]
    .map(([windowId, w]) => ({ windowId, balance: w.balance, firstSeq: w.firstSeq, ...first.get(w.firstSeq)! }))
    .sort((a, b) => a.firstSeq - b.firstSeq);

  const stayById = new Map<string, StayInfo>();
  for (const ids of chunks([...new Set(balances.map((b) => b.reservationId))], IN_CHUNK)) {
    const stays = deps.sql
      .exec(`${STAY_SQL} WHERE r.reservation_id IN (${ids.map(() => '?').join(',')})`, ...ids)
      .toArray() as StayRow[];
    for (const r of stays) stayById.set(r.reservation_id, stayOf(r));
  }
  const sorted = balances.sort((a, b) => {
    const sa = stayById.get(a.reservationId);
    const sb = stayById.get(b.reservationId);
    const ra = sa?.room ?? '\uffff';
    const rb = sb?.room ?? '\uffff';
    if (ra !== rb) return ra < rb ? -1 : 1;
    if (a.reservationId !== b.reservationId) return a.reservationId < b.reservationId ? -1 : 1;
    return (WINDOW_RANK[a.windowKind] ?? 3) - (WINDOW_RANK[b.windowKind] ?? 3);
  });
  let total = 0;
  const rows = sorted.map((b) => {
    const s = stayById.get(b.reservationId);
    total += b.balance;
    return {
      reservation: reservationConfirmation(b.reservationId),
      guest: s?.guestRef ?? null,
      room: s?.room ?? null,
      status: s?.status ?? null,
      window: windowWord(b.windowKind, b.billedParty),
      balance: b.balance,
    };
  });
  if (rows.length > REPORT_ROW_CAP) return null;
  return { rows, totals: { balance: total } };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/** Fills the business-date defaults the route left open. */
export function resolveCashierParams(
  def: ReportDefinition,
  params: ReportParams,
  businessDate: string,
): ReportParams {
  if (def.params.kind === 'date') return { date: params.date ?? businessDate };
  if (def.params.kind === 'reservation') return { reservationId: params.reservationId ?? '' };
  if (def.params.kind !== 'range') return {};
  const from = params.from ?? businessDate;
  const to = params.to ?? addDays(from, def.params.defaultSpan - 1);
  const out: ReportParams = { from, to };
  if (params.tender) out.tender = params.tender;
  if (params.cashier) out.cashier = params.cashier;
  return out;
}

/** Runs one cashier / financial report; the definition (columns, totals) is the contracts registry's. */
export function readCashierReport(
  deps: CashierReportDeps,
  reportId: string,
  rawParams: ReportParams,
  now: Date = new Date(),
): CashierReportResult {
  const def = reportDefinition(reportId);
  if (!def || def.routeId !== 'get_cashier_report') return { ok: false, error: NOT_FOUND };
  const params = resolveCashierParams(def, rawParams, deps.businessDate);
  const range = { from: params.from ?? '', to: params.to ?? '' };
  const date = params.date ?? deps.businessDate;

  let built: Built | { notFound: true } | null;
  switch (def.id) {
    case 'cashier_summary':
      built = buildCashierSummary(deps, range);
      break;
    case 'cashier_audit':
      built = buildCashierAudit(deps, {
        ...range,
        ...(params.tender ? { tender: params.tender } : {}),
        ...(params.cashier ? { cashier: params.cashier } : {}),
      });
      break;
    case 'cashier_corrections':
      built = buildCorrections(deps, range);
      break;
    case 'cashier_deposit_activity':
      built = buildDepositActivity(deps, loadLedgerForDates(deps, range.from, range.to), range);
      break;
    case 'cashier_deposit_ledger':
      built = buildDepositLedger(deps, date);
      break;
    case 'cashier_detailed_folio':
      built = buildDetailedFolio(deps, loadLedgerForReservation(deps, params.reservationId ?? ''), params.reservationId ?? '');
      break;
    case 'cashier_open_folio_register':
      built = buildOpenFolioRegister(deps, date);
      break;
    case 'cashier_tax_report':
      built = buildTaxReport(deps, loadLedgerForDates(deps, range.from, range.to), range);
      break;
    case 'cashier_trial_balance':
      built = buildTrialBalance(deps, loadLedgerForDates(deps, range.from, range.to), range);
      break;
    case 'cashier_guest_trial_balance':
      built = buildGuestTrialBalance(deps, date);
      break;
    default:
      return { ok: false, error: NOT_FOUND };
  }
  if (built && 'notFound' in built) return { ok: false, error: NOT_FOUND };
  if (!built) return { ok: false, error: LIMIT_EXCEEDED, limit: 'rows', max: REPORT_ROW_CAP };
  return {
    ok: true,
    reportId: def.id,
    generatedAt: now.toISOString(),
    businessDate: deps.businessDate,
    currency: deps.currency,
    params,
    columns: def.columns,
    rows: built.rows,
    totals: def.hasTotals ? built.totals : null,
    ...(built.stay ? { stay: built.stay } : {}),
  };
}
