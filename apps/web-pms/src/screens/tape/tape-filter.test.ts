import { describe, expect, it } from 'vitest';
import { tapeRoomConditions } from './tape-filter.js';

describe('tapeRoomConditions', () => {
  it('a checked-in overstay holds its room as occupied today', () => {
    const conditions = tapeRoomConditions({
      rooms: [{ roomId: 'rm_1', roomTypeId: 'rt_king', status: 'clean' }],
      blocks: [{ status: 'checked_in', roomId: 'rm_1', arrivalDate: '2026-08-10', invoiced: false }],
      ooo: [],
      today: '2026-08-14',
    });
    expect(conditions.get('rm_1')).toBe('occupied');
  });

  // The block comes from a window starting today, with a booked departure of today.
  it('a checked-in guest due out today still holds the room as occupied', () => {
    const conditions = tapeRoomConditions({
      rooms: [{ roomId: 'rm_1', roomTypeId: 'rt_king', status: 'clean' }],
      blocks: [
        {
          status: 'checked_in',
          roomId: 'rm_1',
          arrivalDate: '2026-08-12',
          invoiced: false,
        },
      ],
      ooo: [],
      today: '2026-08-14',
    });
    expect(conditions.get('rm_1')).toBe('occupied');
  });
});
