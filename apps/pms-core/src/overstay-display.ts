import { enumerateFromDate } from '@hospai/pms-inventory';

/**
 * Display-only rule for an overstay (a guest still `checked_in` after their booked departure).
 * The Room Plan, the occupancy count and the live-update window filter use it; availability,
 * assignment and free-room reads do not (they use `overstayHoldSync`, which holds the room only
 * until the day after the business date).
 *
 * The desk date is the later of the business date and the property's calendar date. Between
 * midnight and the night audit the calendar date is ahead, and the SPA asks for it; a lagging
 * audit makes that gap longer. The audit can also roll the business date before midnight.
 * An overstay ends, for display, the day after the desk date (exclusive), so it occupies its
 * room through the desk date and never counts on a future date.
 */
export function deskDateOf(businessDate: string | null, calendarDate: string): string {
  return businessDate !== null && businessDate > calendarDate ? businessDate : calendarDate;
}

/** The date a stay ends for display: booked departure, or the day after the desk date for an overstay. */
export function displayStayEnd(status: string, departureDate: string, deskDate: string): string {
  return status === 'checked_in' && departureDate < deskDate
    ? enumerateFromDate(deskDate, 2)[1]!
    : departureDate;
}

/**
 * SQL for the same rule, usable in a `reservation` query. Binds, in order: deskDate, deskEnd
 * (the day after the desk date). Compare it, e.g. `${DISPLAY_STAY_END_SQL} > ?`.
 */
export const DISPLAY_STAY_END_SQL = `(CASE WHEN status = 'checked_in' AND departure_date < ? THEN ? ELSE departure_date END)`;
