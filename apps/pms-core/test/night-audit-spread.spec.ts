import { describe, expect, it } from 'vitest';
import {
  NIGHT_AUDIT_SPREAD_MINUTES,
  nextAuditRunAtMs,
  nightAuditSpreadMs,
} from '../src/property-do';
import { provisionedPropertyStub } from './fixtures';

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

describe('nightAuditSpreadMs (J1)', () => {
  it('is deterministic and a whole number of minutes in [0, 14]', () => {
    expect(NIGHT_AUDIT_SPREAD_MINUTES).toBe(15);
    for (const id of ['a', 'prop_1', 'na-spread-0001', '', 'ünï-😀']) {
      const v = nightAuditSpreadMs(id);
      expect(nightAuditSpreadMs(id)).toBe(v);
      expect(v % MIN).toBe(0);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(14 * MIN);
    }
  });

  it('spreads 1,000 ids across all 15 buckets, none above 2x the mean', () => {
    const buckets = new Array<number>(15).fill(0);
    for (let i = 0; i < 1000; i += 1) buckets[nightAuditSpreadMs(`prop_${i}`) / MIN]! += 1;
    const mean = 1000 / 15;
    for (const n of buckets) {
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(2 * mean);
    }
  });
});

describe('nextAuditRunAtMs with spread (J1)', () => {
  const seven = 7 * MIN;

  it('(a) Asia/Kolkata 02:00 + 7 min is 02:07 local', () => {
    const instant = new Date('2026-06-10T12:00:00.000Z'); // 17:30 IST
    // 02:07 IST on 2026-06-11 = 20:37Z on 2026-06-10
    expect(iso(nextAuditRunAtMs('Asia/Kolkata', '02:00', instant, null, seven))).toBe(
      '2026-06-10T20:37:00.000Z',
    );
  });

  it('(b) instant at 02:03 local returns today 02:07, not tomorrow', () => {
    const instant = new Date('2026-06-10T20:33:00.000Z'); // 02:03 IST on 06-11
    expect(iso(nextAuditRunAtMs('Asia/Kolkata', '02:00', instant, null, seven))).toBe(
      '2026-06-10T20:37:00.000Z',
    );
  });

  it('(c) instant at 02:10 local returns tomorrow 02:07', () => {
    const instant = new Date('2026-06-10T20:40:00.000Z'); // 02:10 IST on 06-11
    expect(iso(nextAuditRunAtMs('Asia/Kolkata', '02:00', instant, null, seven))).toBe(
      '2026-06-11T20:37:00.000Z',
    );
  });

  it('(d) business-date rule is decided on the base occurrence, unchanged by spread', () => {
    const instant = new Date('2026-11-22T00:33:00.000Z');
    expect(iso(nextAuditRunAtMs('UTC', '02:00', instant, '2026-11-22', seven))).toBe(
      '2026-11-23T02:07:00.000Z',
    );
    expect(iso(nextAuditRunAtMs('UTC', '02:00', instant, '2026-11-21', seven))).toBe(
      '2026-11-22T02:07:00.000Z',
    );
    // An instant exactly at the base occurrence still gets today's spread-adjusted run.
    expect(iso(nextAuditRunAtMs('UTC', '00:00', new Date('2026-11-22T00:00:00.000Z'), null, 14 * MIN))).toBe(
      '2026-11-22T00:14:00.000Z',
    );
  });

  it('(e) DST spring-forward: gap resolves to the next real instant, then the spread', () => {
    const ny = new Date('2026-03-08T04:30:00.000Z'); // 23:30 EST on 03-07
    // 02:30 on 03-08 does not exist in New York; the helper resolves it to 07:00Z (03:00 EDT).
    expect(iso(nextAuditRunAtMs('America/New_York', '02:30', ny, '2026-03-07', seven))).toBe(
      '2026-03-08T07:07:00.000Z',
    );
    // Europe/London 2026-03-29: 01:30 does not exist; the next real instant is 02:00 BST (01:00Z).
    const ld = new Date('2026-03-28T22:00:00.000Z');
    expect(iso(nextAuditRunAtMs('Europe/London', '01:30', ld, '2026-03-28', seven))).toBe(
      '2026-03-29T01:07:00.000Z',
    );
  });

  it('(f) DST fall-back: first occurrence, then the spread', () => {
    const instant = new Date('2026-10-31T12:00:00.000Z');
    expect(iso(nextAuditRunAtMs('America/New_York', '01:30', instant, '2026-10-31', seven))).toBe(
      '2026-11-01T05:37:00.000Z',
    );
  });

  it('(g) spreadMs = 0 equals the old result', () => {
    const cases: Array<[string, string, string, string | null]> = [
      ['UTC', '02:00', '2026-11-22T00:33:00.000Z', null],
      ['UTC', '02:00', '2026-11-22T00:33:00.000Z', '2026-11-22'],
      ['Asia/Kolkata', '02:00', '2026-06-10T12:00:00.000Z', null],
      ['America/New_York', '02:00', '2026-03-08T04:30:00.000Z', '2026-03-07'],
      ['America/New_York', '01:30', '2026-10-31T12:00:00.000Z', '2026-10-31'],
    ];
    for (const [tz, at, inst, bd] of cases) {
      const d = new Date(inst);
      expect(nextAuditRunAtMs(tz, at, d, bd, 0)).toBe(nextAuditRunAtMs(tz, at, d, bd));
    }
    expect(iso(nextAuditRunAtMs('UTC', '02:00', new Date('2026-11-22T00:33:00.000Z'), null, 0))).toBe(
      '2026-11-22T02:00:00.000Z',
    );
  });
});

describe('PropertyDO night-audit schedule spread (J1)', () => {
  it('two same-zone properties with different spreads get base + their own spread', async () => {
    const tz = 'Asia/Kolkata';
    const ids: string[] = [];
    for (let i = 0; ids.length < 2; i += 1) {
      const id = `na-spread-${i}-${crypto.randomUUID()}`;
      if (ids.length === 0 || nightAuditSpreadMs(id) !== nightAuditSpreadMs(ids[0]!)) ids.push(id);
    }
    const times: number[] = [];
    for (const id of ids) {
      const { stub } = await provisionedPropertyStub(id, tz, 'INR');
      const bd = (await stub.readBusinessDate())!;
      const schedule = await stub.getAlarmSchedule('night-audit');
      const base = nextAuditRunAtMs(tz, '02:00', new Date(), bd);
      expect(schedule!.nextRunAt).toBe(base + nightAuditSpreadMs(id));
      times.push(schedule!.nextRunAt);
    }
    expect(times[0]).not.toBe(times[1]);
  });
});
