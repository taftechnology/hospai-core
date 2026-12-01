import { describe, expect, it } from 'vitest';
import { deskDateOf, displayStayEnd } from '../src/overstay-display.js';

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
