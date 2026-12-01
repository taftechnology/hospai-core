import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getFrontOfficeTape = vi.fn();
const postGuestsBatch = vi.fn();
const listRoomTypes = vi.fn();
const getFrontOfficeSummary = vi.fn();
const getMe = vi.fn();
const getFolio = vi.fn();
const getAvailability = vi.fn();

vi.mock('../../client.js', () => ({
  tenant: { orgId: 'org_demo', propertyId: 'prop_demo' },
  asClassified: () => ({
    class: 'server_error' as const,
    status: 500,
    body: {},
    retryAfterMs: null,
  }),
  api: {
    getFrontOfficeTape: (...args: unknown[]) => getFrontOfficeTape(...args),
    postGuestsBatch: (...args: unknown[]) => postGuestsBatch(...args),
    listRoomTypes: (...args: unknown[]) => listRoomTypes(...args),
    getFrontOfficeSummary: (...args: unknown[]) => getFrontOfficeSummary(...args),
    getMe: (...args: unknown[]) => getMe(...args),
    getFolio: (...args: unknown[]) => getFolio(...args),
    getAvailability: (...args: unknown[]) => getAvailability(...args),
  },
}));

vi.mock('../../shell/PropertyFormat.js', async () => {
  const { propertyFormatTestModule } = await import('../../shell/property-format-test-stub.js');
  return propertyFormatTestModule(() => 'UTC');
});

vi.mock('../../status/property-local-today.js', () => ({
  propertyLocalToday: () => '2026-08-14',
}));

import { TapeChartScreen } from '../TapeChartScreen.js';

function renderTape(search = '?from=2026-08-13&to=2026-08-15') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[{ pathname: '/board', search }]}>
        <TapeChartScreen />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

describe('tape keyboard grid', () => {
  beforeEach(() => {
    getFrontOfficeTape.mockResolvedValue({
      ok: true,
      fromDate: '2026-08-13',
      toDate: '2026-08-15',
      asOf: 1,
      rooms: [{ roomId: 'rm_1', roomTypeId: 'rt_king', code: '101', status: 'clean', floor: '1' }],
      blocks: [
        {
          reservationId: 'res_kb_1',
          guestRef: 'g1',
          status: 'confirmed',
          arrivalDate: '2026-08-14',
          departureDate: '2026-08-16',
          roomId: 'rm_1',
        },
      ],
      ooo: [],
    });
    listRoomTypes.mockResolvedValue({
      ok: true,
      roomTypes: [{ roomTypeId: 'rt_king', name: 'King' }],
    });
    postGuestsBatch.mockResolvedValue({
      ok: true,
      guests: {},
      states: { g1: { kind: 'resolved', displayName: 'Ada Lovelace' } },
    });
    getFrontOfficeSummary.mockResolvedValue({
      ok: true,
      date: '2026-08-14',
      asOf: 1,
      arrivals: 0,
      departuresDue: 0,
      departed: 0,
      inHouse: 0,
      overstay: 0,
      occupancy: { occupiedRooms: 0, sellableRooms: 1 },
    });
    getMe.mockResolvedValue({ permissions: ['inventory:read', 'folio:read'] });
    getFolio.mockResolvedValue({ balanceMinor: 500 });
    getAvailability.mockResolvedValue({ ok: true, items: [] });
  });

  afterEach(() => cleanup());

  it('ArrowRight moves DOM focus to the next day cell', async () => {
    getFrontOfficeTape.mockResolvedValue({
      ok: true,
      fromDate: '2026-08-13',
      toDate: '2026-08-15',
      asOf: 1,
      rooms: [{ roomId: 'rm_1', roomTypeId: 'rt_king', code: '101', status: 'clean', floor: '1' }],
      blocks: [],
      ooo: [],
    });
    renderTape();
    await screen.findByRole('grid', { name: 'Room plan' });
    const first = await screen.findByRole('gridcell', { name: /Book .+ on 14 Aug 2026/ });
    fireEvent.focus(first);
    fireEvent.keyDown(first, { key: 'ArrowRight', bubbles: true });
    const next = await screen.findByRole('gridcell', { name: /Book .+ on 15 Aug 2026/ });
    await waitFor(() => {
      expect(document.activeElement).toBe(next);
      expect(next.tabIndex).toBe(0);
    });
  });

  it('ArrowRight onto a stay moves focus to that bar', async () => {
    renderTape();
    await screen.findByRole('grid', { name: 'Room plan' });
    const roomRow = screen.getByText('101').closest('.tape-row') as HTMLElement;
    const day13 = roomRow.querySelector('[role="gridcell"]') as HTMLElement;
    day13.focus();
    fireEvent.keyDown(roomRow, { key: 'ArrowRight', bubbles: true });
    const bar = await screen.findByRole('button', { name: /Ada Lovelace/i });
    await waitFor(() => expect(document.activeElement).toBe(bar));
    expect(bar.tabIndex).toBe(0);
  });

  it('Home and End move to the row first and last day', async () => {
    getFrontOfficeTape.mockResolvedValue({
      ok: true,
      fromDate: '2026-08-13',
      toDate: '2026-08-15',
      asOf: 1,
      rooms: [{ roomId: 'rm_1', roomTypeId: 'rt_king', code: '101', status: 'clean', floor: '1' }],
      blocks: [],
      ooo: [],
    });
    renderTape();
    await screen.findByRole('grid', { name: 'Room plan' });
    const roomRow = screen.getByText('101').closest('.tape-row') as HTMLElement;
    const cells = roomRow.querySelectorAll('[role="gridcell"]');
    const mid = cells[1] as HTMLElement;
    mid.focus();
    fireEvent.keyDown(roomRow, { key: 'Home', bubbles: true });
    const firstDay = cells[0] as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(firstDay));

    fireEvent.keyDown(roomRow, { key: 'End', bubbles: true });
    const last = cells[cells.length - 1] as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(last));
  });

  it('Enter on the bar opens the popover and Escape returns focus to the bar', async () => {
    renderTape();
    await screen.findByRole('grid', { name: 'Room plan' });
    const bar = await screen.findByRole('button', { name: /Ada Lovelace/i });
    bar.focus();
    fireEvent.keyDown(bar, { key: 'Enter', bubbles: true });
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Open folio' })).toBeInTheDocument(),
    );
    expect(screen.getByTestId('stay-popover')).toHaveAttribute('aria-label', 'Stay details');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('stay-popover')).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(bar));
  });
});

describe('tape overstay bars and lanes', () => {
  const room = { roomId: 'rm_1', roomTypeId: 'rt_king', code: '101', status: 'dirty', floor: '1' };
  const overstay = {
    reservationId: 'res_over',
    guestRef: 'g_over',
    status: 'checked_in',
    arrivalDate: '2026-08-10',
    departureDate: '2026-08-12',
    roomId: 'rm_1',
  };
  const arrivalToday = {
    reservationId: 'res_arr',
    guestRef: 'g_arr',
    status: 'confirmed',
    arrivalDate: '2026-08-14',
    departureDate: '2026-08-16',
    roomId: 'rm_1',
  };

  function mockTape(
    blocks: unknown[],
    ooo: unknown[] = [],
    rooms: unknown[] = [room],
    window = { fromDate: '2026-08-13', toDate: '2026-08-15' },
  ) {
    getFrontOfficeTape.mockResolvedValue({
      ok: true,
      ...window,
      asOf: 1,
      rooms,
      blocks,
      ooo,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    listRoomTypes.mockResolvedValue({ ok: true, roomTypes: [{ roomTypeId: 'rt_king', name: 'King' }] });
    postGuestsBatch.mockResolvedValue({
      ok: true,
      guests: {},
      states: {
        g_over: { kind: 'resolved', displayName: 'Mira Late' },
        g_arr: { kind: 'resolved', displayName: 'Noor Early' },
      },
    });
    getFrontOfficeSummary.mockResolvedValue({
      ok: true,
      date: '2026-08-14',
      asOf: 1,
      arrivals: 0,
      departuresDue: 0,
      departed: 0,
      inHouse: 0,
      overstay: 0,
      occupancy: { occupiedRooms: 0, sellableRooms: 1 },
    });
    getMe.mockResolvedValue({ permissions: ['inventory:read', 'folio:read'] });
    getFolio.mockResolvedValue({ balanceMinor: 500 });
    getAvailability.mockResolvedValue({ ok: true, items: [] });
  });

  afterEach(() => cleanup());

  it('draws an overstay through today even though its booked stay ended before the window', async () => {
    mockTape([overstay]);
    renderTape();
    const bar = await screen.findByRole('button', { name: /Mira Late/ });
    // Name and popover stay on the booked dates.
    expect(bar).toHaveAccessibleName('Mira Late, Overstay, 10 Aug 2026 – 12 Aug 2026');
    // Cut at the window start, ending after today (2026-08-14).
    expect(bar.style.getPropertyValue('--tape-col-start')).toBe('2');
    expect(bar.style.getPropertyValue('--tape-col-end')).toBe('7');
    fireEvent.click(bar);
    expect(await screen.findByText('10 Aug 2026 – 12 Aug 2026')).toBeInTheDocument();
  });

  it('a room with no overlap is one row with one room header', async () => {
    mockTape([{ ...arrivalToday }]);
    renderTape();
    await screen.findByRole('button', { name: /Noor Early/ });
    expect(screen.getAllByText('101')).toHaveLength(1);
    const only = screen.getByText('101').closest('.tape-row') as HTMLElement;
    expect(only.querySelectorAll('.ui-stay')).toHaveLength(1);
    expect(only.querySelector('.tape-room')!.children.length).toBe(2);
  });

  it('an overstay and a pre-assigned arrival in one room are two lanes, both reachable by keyboard', async () => {
    mockTape([arrivalToday, overstay]);
    renderTape();
    const over = await screen.findByRole('button', { name: /Mira Late/ });
    const arr = await screen.findByRole('button', { name: /Noor Early/ });
    const overRow = over.closest('.tape-row') as HTMLElement;
    const arrRow = arr.closest('.tape-row') as HTMLElement;
    expect(overRow).not.toBe(arrRow);
    // The overstay (earlier arrival) is lane 1, with the housekeeping chip; the extra lane names
    // the room without repeating the chip.
    expect(overRow.nextElementSibling).toBe(arrRow);
    expect(overRow.querySelector('.tape-room')).toHaveTextContent('101');
    expect(arrRow.querySelector('.tape-room')).toHaveTextContent('101');
    expect(overRow.querySelector('.tape-room')!.children.length).toBe(2);
    expect(arrRow.querySelector('.tape-room')!.children.length).toBe(1);
    // One tab stop in the whole grid.
    const grid = screen.getByRole('grid', { name: 'Room plan' });
    expect(grid.querySelectorAll('[tabindex="0"]').length).toBe(1);
    // Arrow down from the first lane reaches the second lane's bar (column of today).
    const todayCell = Array.from(overRow.querySelectorAll('[role="gridcell"]'))[1] as HTMLElement;
    todayCell.focus();
    fireEvent.focus(todayCell);
    fireEvent.keyDown(overRow, { key: 'ArrowDown', bubbles: true });
    await waitFor(() => expect(document.activeElement).toBe(arr));
    expect(grid.querySelectorAll('[tabindex="0"]').length).toBe(1);
    fireEvent.keyDown(arrRow, { key: 'ArrowUp', bubbles: true });
    await waitFor(() => expect(document.activeElement).toBe(over));
  });

  it('the Dirty mark shows in the first lane only', async () => {
    mockTape([
      { ...arrivalToday, reservationId: 'res_a', arrivalDate: '2026-08-13' },
      { ...overstay, reservationId: 'res_b', status: 'confirmed', arrivalDate: '2026-08-13', departureDate: '2026-08-16' },
    ]);
    renderTape();
    await screen.findAllByRole('button', { name: /Noor Early|Mira Late/ });
    const rows = screen.getAllByText('101').map((el) => el.closest('.tape-row') as HTMLElement);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelectorAll('.room-cond--dirty').length).toBe(1);
    expect(rows[1]!.querySelectorAll('.room-cond--dirty').length).toBe(0);
  });

  it('an overstay and an out-of-order range in one room both stay visible', async () => {
    mockTape(
      [overstay],
      [{ oooId: 'ooo_1', roomId: 'rm_1', startDate: '2026-08-14', endDate: '2026-08-15', reason: 'Leak' }],
    );
    renderTape();
    const over = await screen.findByRole('button', { name: /Mira Late/ });
    const maintenance = await screen.findByLabelText('Maintenance · Leak');
    expect(over.closest('.tape-row')).not.toBe(maintenance.closest('.tape-row'));
    expect(screen.getAllByText('101')).toHaveLength(2);
  });

  it('a guest due out on the first day draws a half-day bar and shares a row with an arrival that day', async () => {
    // The window starts today (2026-08-14), the day this guest is due out: not an overstay.
    const dueOut = {
      reservationId: 'res_due',
      guestRef: 'g_over',
      status: 'checked_in',
      arrivalDate: '2026-08-12',
      departureDate: '2026-08-14',
      roomId: 'rm_1',
    };
    const arrivesFirstDay = { ...arrivalToday, arrivalDate: '2026-08-14', departureDate: '2026-08-16' };
    mockTape([dueOut, arrivesFirstDay], [], [room], { fromDate: '2026-08-14', toDate: '2026-08-16' });
    renderTape('?from=2026-08-14&to=2026-08-16');
    const due = await screen.findByRole('button', { name: /Mira Late/ });
    const arr = await screen.findByRole('button', { name: /Noor Early/ });
    expect(due).toHaveAttribute('data-cut-start');
    expect(due.style.getPropertyValue('--tape-col-start')).toBe('2');
    expect(due.style.getPropertyValue('--tape-col-end')).toBe('3');
    expect(arr.closest('.tape-row')).toBe(due.closest('.tape-row'));
    expect(screen.getAllByText('101')).toHaveLength(1);
  });
});
