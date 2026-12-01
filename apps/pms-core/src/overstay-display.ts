import { enumerateFromDate } from '@hospai/pms-inventory';

/**
 * Rules for what the front desk shows and checks for an overstay (a guest still `checked_in`
 * after their booked departure).
 *
 * Uses the desk-date end (`displayStayEnd` / `DISPLAY_STAY_END_SQL`): the Room Plan, the
 * occupancy count, the live-update window filter, and the out-of-order block check (a block
 * cannot overlap the stay the Room Plan draws).
 * Uses the window rule (`isStayShownInWindow` / `STAY_IN_WINDOW_SQL`): the Room Plan and its live
 * updates only. It also shows a guest due out on the window's first day (a half-day bar).
 * Does not use either: availability (`availability_day`), free rooms, room assignment and the
 * night audit. Those use booked dates, or `overstayHoldSync` (business date + 1).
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

/**
 * Is a stay on the Room Plan for the window `fromDate`..`toDate` (inclusive)? A stay is in the
 * window when it starts on or before `toDate` and its display end is after `fromDate`. A
 * `checked_in` stay whose booked departure is `fromDate` and that arrived earlier is also in it
 * (the first-half-day bar of a guest who has not left yet). Pending, confirmed and checked-out
 * stays keep the strict rule. Keep in step with `STAY_IN_WINDOW_SQL`.
 */
export function isStayShownInWindow(
  stay: { status: string; arrivalDate: string; departureDate: string },
  fromDate: string,
  toDate: string,
  deskDate: string,
): boolean {
  if (stay.arrivalDate > toDate) return false;
  if (displayStayEnd(stay.status, stay.departureDate, deskDate) > fromDate) return true;
  return (
    stay.status === 'checked_in' && stay.departureDate === fromDate && stay.arrivalDate < fromDate
  );
}

/**
 * SQL for `isStayShownInWindow`, usable in a `reservation` query (the caller still filters
 * status). Binds, in order: toDate, deskDate, deskEnd, fromDate, fromDate, fromDate; build them
 * with `stayInWindowBinds`.
 */
export const STAY_IN_WINDOW_SQL = `(arrival_date <= ?
  AND (${DISPLAY_STAY_END_SQL} > ?
    OR (status = 'checked_in' AND departure_date = ? AND arrival_date < ?)))`;

export function stayInWindowBinds(
  fromDate: string,
  toDate: string,
  deskDate: string,
  deskEnd: string,
): [string, string, string, string, string, string] {
  return [toDate, deskDate, deskEnd, fromDate, fromDate, fromDate];
}
