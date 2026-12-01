import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  STAY_IN_WINDOW_SQL,
  deskDateOf,
  displayStayEnd,
  isStayShownInWindow,
  stayInWindowBinds,
} from '../src/overstay-display.js';
import { provisionedPropertyStub } from './guest-helpers.js';

describe('overstay display rule', () => {
  it('desk date is the later of the business date and the calendar date; unset is the calendar date', () => {
    expect(deskDateOf('2031-03-10', '2031-03-11')).toBe('2031-03-11');
    expect(deskDateOf('2031-03-12', '2031-03-11')).toBe('2031-03-12');
    expect(deskDateOf('2031-03-11', '2031-03-11')).toBe('2031-03-11');
    expect(deskDateOf(null, '2031-03-11')).toBe('2031-03-11');
  });

  it('only a checked-in stay past its departure is extended, to the day after the desk date', () => {
    expect(displayStayEnd('checked_in', '2031-03-09', '2031-03-11')).toBe('2031-03-12');
    expect(displayStayEnd('checked_in', '2031-03-11', '2031-03-11')).toBe('2031-03-11');
    expect(displayStayEnd('checked_in', '2031-03-13', '2031-03-11')).toBe('2031-03-13');
    expect(displayStayEnd('confirmed', '2031-03-09', '2031-03-11')).toBe('2031-03-09');
    expect(displayStayEnd('pending', '2031-03-09', '2031-03-11')).toBe('2031-03-09');
    expect(displayStayEnd('checked_out', '2031-03-09', '2031-03-11')).toBe('2031-03-09');
    expect(displayStayEnd('checked_in', '2031-02-27', '2031-02-28')).toBe('2031-03-01');
  });
});

type Case = {
  status: string;
  arrival: string;
  departure: string;
  from: string;
  to: string;
  desk: string;
  shown: boolean;
  why: string;
};

const CASES: Case[] = [
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-10', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: true, why: 'due out on the first day' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-10', from: '2031-03-10', to: '2031-03-10', desk: '2031-03-10', shown: true, why: 'one-day window on the due-out day' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-10', from: '2031-03-11', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'window starts a day after the due-out day' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-15', from: '2031-03-15', to: '2031-03-17', desk: '2031-03-10', shown: true, why: 'future window starting on the due-out day' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-15', from: '2031-03-16', to: '2031-03-17', desk: '2031-03-10', shown: false, why: 'future window a day later' },
  { status: 'confirmed', arrival: '2031-03-08', departure: '2031-03-10', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'confirmed keeps the half-open rule' },
  { status: 'pending', arrival: '2031-03-08', departure: '2031-03-10', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'pending keeps the half-open rule' },
  { status: 'checked_out', arrival: '2031-03-08', departure: '2031-03-10', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'checked out never shows' },
  { status: 'checked_in', arrival: '2031-03-10', departure: '2031-03-10', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'arrival = departure = first day' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-09', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: true, why: 'overstay, through the desk date' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-09', from: '2031-03-11', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'overstay, after the desk date' },
  { status: 'checked_in', arrival: '2031-03-08', departure: '2031-03-12', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: true, why: 'ordinary in-house stay' },
  { status: 'checked_in', arrival: '2031-03-13', departure: '2031-03-15', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: false, why: 'arrives after the window' },
  { status: 'confirmed', arrival: '2031-03-12', departure: '2031-03-14', from: '2031-03-10', to: '2031-03-12', desk: '2031-03-10', shown: true, why: 'arrives on the last day' },
];

describe('stay in window rule', () => {
  it.each(CASES)('$why', (c) => {
    expect(
      isStayShownInWindow(
        { status: c.status, arrivalDate: c.arrival, departureDate: c.departure },
        c.from,
        c.to,
        c.desk,
      ),
    ).toBe(c.shown);
  });

  it('the SQL fragment and the function agree on every case', async () => {
    const { stub } = await provisionedPropertyStub(`overstay-sql-${crypto.randomUUID()}`, 'UTC', 'USD');
    for (const [i, c] of CASES.entries()) {
      const deskEnd = displayStayEnd('checked_in', '2000-01-01', c.desk);
      const rows = await runInDurableObject(stub, (_i, state) =>
        state.storage.sql
          .exec(
            `WITH reservation(n, status, arrival_date, departure_date) AS (VALUES (?, ?, ?, ?))
             SELECT n FROM reservation WHERE ${STAY_IN_WINDOW_SQL}`,
            i,
            c.status,
            c.arrival,
            c.departure,
            ...stayInWindowBinds(c.from, c.to, c.desk, deskEnd),
          )
          .toArray(),
      );
      expect(rows.length === 1, c.why).toBe(c.shown);
    }
  });
});
