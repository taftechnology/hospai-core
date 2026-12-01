import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ClassifiedError } from '@hospai/client-core';

const addFolioLine = vi.fn();
const getFolio = vi.fn();
const getReservation = vi.fn();
const getFolioPayments = vi.fn();
const listRoomTypes = vi.fn();
const listRatePlans = vi.fn();
const getOpenShift = vi.fn();
const getMe = vi.fn();
const authorizePayment = vi.fn();
const checkOut = vi.fn();
const earlyDepart = vi.fn();
const postGuestsBatch = vi.fn();
const recordCashPayment = vi.fn();
const recordUpiPayment = vi.fn();
const getReservationProforma = vi.fn();
const splitFolioLine = vi.fn();
const closeFolioWindow = vi.fn();
const transferFolioLine = vi.fn();
const transferFolioLines = vi.fn();
const voidPayment = vi.fn();
const reconcilePayment = vi.fn();
const refundPayment = vi.fn();
const postDiscount = vi.fn();
const postStayDiscount = vi.fn();
const captureDue = vi.fn();
const capturePayment = vi.fn();
const updateFrontOffice = vi.fn();
const getProperty = vi.fn();
const listFxRates = vi.fn();
const createFxRate = vi.fn();
const supersedeFxRate = vi.fn();
const recordChargeback = vi.fn();
const postFxAdjustment = vi.fn();
const listRooms = vi.fn();
const getHousekeepingRequests = vi.fn();
const createHousekeepingRequest = vi.fn();
const listChargeCodes = vi.fn();
const listProducts = vi.fn();
const listRecurringCharges = vi.fn();
const scheduleRecurringCharge = vi.fn();
const cancelRecurringCharge = vi.fn();
const openFolioWindowMock = vi.fn();
const generateInvoice = vi.fn();
const getReservationInvoices = vi.fn();
const getInvoice = vi.fn();
type ListedInvoice = {
  invoiceId: string;
  invoiceNumber: string;
  folioWindowId: string;
  generatedAt: number;
  voidedAt: number | null;
};
/** What the server would list for res_1: generate adds a row, void marks it voided. */
let listedInvoices: ListedInvoice[] = [];
const getInvoiceBuyer = vi.fn();
const voidInvoice = vi.fn();
const undoCheckOut = vi.fn();
const listDomainConfig = vi.fn();
const listOperationalConfig = vi.fn();
const fetchCityLedgerAccounts = vi.fn();
const validateCityLedgerBilledParty = vi.fn();
const getFolioHold = vi.fn();
const placeFolioHold = vi.fn();
const extendFolioHold = vi.fn();
const releaseFolioHold = vi.fn();

const { queuedStore, businessDateForTest } = vi.hoisted(() => ({
  queuedStore: {
    entries: [] as Array<{
      commandId: string;
      idempotencyKey: string;
      issuedAt: string;
      businessDate?: string;
      reservationId?: string;
    }>,
  },
  businessDateForTest: { current: '2026-08-12' as string },
}));

vi.mock('../status/property-local-today.js', () => ({
  propertyLocalToday: () => businessDateForTest.current,
}));

vi.mock('../client.js', () => ({
  tenant: { orgId: 'org_demo', propertyId: 'prop_demo' },
  queuedCommands: { entries: () => queuedStore.entries, subscribe: () => () => {} },
  asClassified: (err: unknown) => {
    if (err instanceof ClassifiedError) return err.classified;
    return {
      class: 'server_error' as const,
      status: 500,
      body: {},
      retryAfterMs: null,
    };
  },
  api: {
    listRoomTypes: (...args: unknown[]) => listRoomTypes(...args),
    listRatePlans: (...args: unknown[]) => listRatePlans(...args),
    getMe: (...args: unknown[]) => getMe(...args),
    getProperty: (...args: unknown[]) => getProperty(...args),
    getFolio: (...args: unknown[]) => getFolio(...args),
    getReservation: (...args: unknown[]) => getReservation(...args),
    getFolioPayments: (...args: unknown[]) => getFolioPayments(...args),
    getOpenShift: (...args: unknown[]) => getOpenShift(...args),
    addFolioLine: (...args: unknown[]) => addFolioLine(...args),
    authorizePayment: (...args: unknown[]) => authorizePayment(...args),
    checkOut: (...args: unknown[]) => checkOut(...args),
    earlyDepart: (...args: unknown[]) => earlyDepart(...args),
    postGuestsBatch: (...args: unknown[]) => postGuestsBatch(...args),
    recordCashPayment: (...args: unknown[]) => recordCashPayment(...args),
    recordUpiPayment: (...args: unknown[]) => recordUpiPayment(...args),
    getReservationProforma: (...args: unknown[]) => getReservationProforma(...args),
    capturePayment: (...args: unknown[]) => capturePayment(...args),
    splitFolioLine: (...args: unknown[]) => splitFolioLine(...args),
    closeFolioWindow: (...args: unknown[]) => closeFolioWindow(...args),
    reopenFolioWindow: vi.fn(),
    openFolioWindow: (...args: unknown[]) => openFolioWindowMock(...args),
    transferFolioLine: (...args: unknown[]) => transferFolioLine(...args),
    transferFolioLines: (...args: unknown[]) => transferFolioLines(...args),
    voidPayment: (...args: unknown[]) => voidPayment(...args),
    reconcilePayment: (...args: unknown[]) => reconcilePayment(...args),
    refundPayment: (...args: unknown[]) => refundPayment(...args),
    postDiscount: (...args: unknown[]) => postDiscount(...args),
    postStayDiscount: (...args: unknown[]) => postStayDiscount(...args),
    captureDue: (...args: unknown[]) => captureDue(...args),
    updateFrontOffice: (...args: unknown[]) => updateFrontOffice(...args),
    listFxRates: (...args: unknown[]) => listFxRates(...args),
    createFxRate: (...args: unknown[]) => createFxRate(...args),
    supersedeFxRate: (...args: unknown[]) => supersedeFxRate(...args),
    recordChargeback: (...args: unknown[]) => recordChargeback(...args),
    postFxAdjustment: (...args: unknown[]) => postFxAdjustment(...args),
    listRooms: (...args: unknown[]) => listRooms(...args),
    getHousekeepingRequests: (...args: unknown[]) => getHousekeepingRequests(...args),
    createHousekeepingRequest: (...args: unknown[]) => createHousekeepingRequest(...args),
    listChargeCodes: (...args: unknown[]) => listChargeCodes(...args),
    listProducts: (...args: unknown[]) => listProducts(...args),
    listRecurringCharges: (...args: unknown[]) => listRecurringCharges(...args),
    scheduleRecurringCharge: (...args: unknown[]) => scheduleRecurringCharge(...args),
    cancelRecurringCharge: (...args: unknown[]) => cancelRecurringCharge(...args),
    generateInvoice: async (...args: unknown[]) => {
      const result = await generateInvoice(...args);
      const id = (result as { body?: { invoiceId?: unknown } } | undefined)?.body?.invoiceId;
      if (typeof id === 'string' && !listedInvoices.some((i) => i.invoiceId === id)) {
        listedInvoices.push({
          invoiceId: id,
          invoiceNumber: `INV-${id}`,
          folioWindowId: 'res_1:GUEST',
          generatedAt: listedInvoices.length + 1,
          voidedAt: null,
        });
      }
      return result;
    },
    getReservationInvoices: (...args: unknown[]) => getReservationInvoices(...args),
    getInvoice: (...args: unknown[]) => getInvoice(...args),
    getInvoiceBuyer: (...args: unknown[]) => getInvoiceBuyer(...args),
    voidInvoice: async (...args: unknown[]) => {
      const result = await voidInvoice(...args);
      for (const row of listedInvoices) if (row.invoiceId === args[1]) row.voidedAt = 99;
      return result;
    },
    undoCheckOut: (...args: unknown[]) => undoCheckOut(...args),
    listDomainConfig: (...args: unknown[]) => listDomainConfig(...args),
    listOperationalConfig: (...args: unknown[]) => listOperationalConfig(...args),
    fetchCityLedgerAccounts: (...args: unknown[]) => fetchCityLedgerAccounts(...args),
    validateCityLedgerBilledParty: (...args: unknown[]) => validateCityLedgerBilledParty(...args),
    getFolioHold: (...args: unknown[]) => getFolioHold(...args),
    placeFolioHold: (...args: unknown[]) => placeFolioHold(...args),
    extendFolioHold: (...args: unknown[]) => extendFolioHold(...args),
    releaseFolioHold: (...args: unknown[]) => releaseFolioHold(...args),
  },
}));

import { formatDate, propertyFormat } from '@hospai/client-core';
import { allocate } from '@hospai/money';
import { classifiedUserMessage } from '../copy/classified-user-message.js';
import { PropertyFormatProvider } from '../shell/PropertyFormat.js';
import { FolioScreen } from './FolioScreen.js';

function renderFolio() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <PropertyFormatProvider>
        <MemoryRouter initialEntries={['/folio/res_1']}>
          <Routes>
            <Route path="/folio/:reservationId" element={<FolioScreen />} />
          </Routes>
        </MemoryRouter>
      </PropertyFormatProvider>
    </QueryClientProvider>,
  );
  return { client, invalidateSpy };
}

function reservationMock(overrides: Partial<typeof liveReservation> = {}) {
  getReservation.mockResolvedValue({ ...liveReservation, ...overrides });
}

function businessDateMock(date: string) {
  businessDateForTest.current = date;
}

/**
 * React swallows mouse events when props.disabled is true (DOM enable / fireEvent
 * still no-op). Reach mutationFn by calling the fiber onClick directly.
 */
function advanced() {
  return screen.getByTestId('folio-advanced') as HTMLDetailsElement;
}

function openAdvanced() {
  const el = advanced();
  if (!el.open) {
    fireEvent.click(el.querySelector('summary')!);
  }
  return el;
}

function openFxRatesEditor() {
  openAdvanced();
  const el = screen.getByTestId('fx-rates-editor') as HTMLDetailsElement;
  if (!el.open) {
    fireEvent.click(el.querySelector('summary')!);
  }
  return el;
}

function fillChargeAmount(value = '10.00') {
  fireEvent.change(screen.getByLabelText('charge-amount'), { target: { value } });
}

function fillCashAmount(value = '10.00') {
  const root = screen.getByTestId('advance-payments');
  fireEvent.change(within(root).getByLabelText('Amount'), { target: { value } });
}

function fillAuthAmount(value = '50.00') {
  fireEvent.change(screen.getByLabelText('auth-amount'), { target: { value } });
}

function fillDiscountValue(value = '10') {
  fireEvent.change(screen.getByLabelText('discount-value'), { target: { value } });
}

function invokeReactClick(el: HTMLElement) {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  if (!key) throw new Error('missing __reactProps$ on element');
  const props = (el as unknown as Record<string, { onClick?: (e: unknown) => void }>)[key];
  if (!props || typeof props.onClick !== 'function') throw new Error('missing onClick');
  props.onClick({ preventDefault() {}, stopPropagation() {} });
}

const liveReservation = {
  reservationId: 'res_1',
  roomTypeId: 'rt',
  guestRef: 'g1',
  piiKeyId: 'k',
  arrivalDate: '2026-08-08',
  departureDate: '2026-08-10',
  status: 'checked_in',
  roomId: null,
  createdAt: 1,
  updatedAt: 1,
};

const ownerMe = {
  ok: true as const,
  orgId: 'org_demo',
  propertyId: 'prop_demo',
  userId: 'user_owner',
  role: 'owner' as const,
  permissions: [
    'folio:read',
    'folio:post',
    'folio:adjust',
    'folio:hold',
    'folio:reverse',
    'reservations:read',
    'reservations:write',
    'settings:configure',
  ],
  orgPermissions: ['org:read'],
};

const openFolioConfigEnabled = {
  enabled: true,
  followUpDays: 3,
  closeByDays: 14,
  autoOpenOnDepartWithBalance: false,
  autoCloseAtZeroAfterDays: null,
};

const openFolioConfigDisabled = {
  ...openFolioConfigEnabled,
  enabled: false,
};

const activeHoldBody = {
  ok: true as const,
  hold: {
    holdId: 'hold_1',
    reservationId: 'res_1',
    folioWindowId: 'res_1:GUEST',
    status: 'ACTIVE',
    reason: 'Company invoice pending',
    notes: 'AP batch',
    followUpDate: '2026-08-15',
    closeByDate: '2026-08-26',
    expectedSettlement: 'Wire',
    approvedBy: 'user_owner',
    placedAt: Date.parse('2026-08-12T10:00:00Z'),
  },
  history: [
    {
      eventId: 'ev_1',
      holdId: 'hold_1',
      kind: 'placed',
      reason: 'Company invoice pending',
      beforeJson: null,
      afterJson: null,
      actor: 'user_owner',
      at: Date.parse('2026-08-12T10:00:00Z'),
    },
  ],
};

const staffMe = {
  ok: true as const,
  orgId: 'org_demo',
  propertyId: 'prop_demo',
  userId: 'user_staff',
  role: 'staff' as const,
  permissions: ['folio:read', 'folio:post', 'reservations:read', 'reservations:write'],
  orgPermissions: ['org:read'],
};

const miscLine = {
  folioLineId: 'line_room',
  folioWindowId: 'res_1:GUEST',
  chargeCode: 'MISC',
  amountMinor: 5000,
  ledgerAmountMinor: 5000,
  txnCurrency: 'USD',
  source: 'DESK',
  businessDate: '2026-08-08',
  splitOf: null,
  createdAt: 1,
  paymentId: null,
  taxOf: null,
  taxRuleId: null,
};

describe('FolioScreen wiring', () => {
  beforeEach(() => {
    listRoomTypes.mockResolvedValue({
      ok: true,
      roomTypes: [{ roomTypeId: 'rt', code: 'KNG', name: 'King Room' }],
    });
    listRatePlans.mockResolvedValue({
      ok: true,
      plans: [{ ratePlanId: 'rp_bar', code: 'BAR', name: 'Best Available Rate' }],
    });
    vi.clearAllMocks();
    listedInvoices = [];
    getReservationInvoices.mockImplementation(async () => ({
      body: { ok: true, invoices: [...listedInvoices].reverse() },
      classified: { class: 'live' },
    }));
    businessDateMock('2026-08-12');
    queuedStore.entries = [];
    listRooms.mockResolvedValue({ ok: true, rooms: [] });
    listChargeCodes.mockResolvedValue({
      ok: true,
      codes: [{ code: 'MISC', name: 'Misc', status: 'active', taxGroup: null }],
    });
    listProducts.mockResolvedValue({ ok: true, categories: [], items: [] });
    listRecurringCharges.mockResolvedValue({ ok: true, charges: [] });
    scheduleRecurringCharge.mockResolvedValue({
      classified: { class: 'live', status: 201, body: { ok: true }, retryAfterMs: null },
      body: { ok: true },
    });
    cancelRecurringCharge.mockResolvedValue({
      classified: { class: 'live', status: 200, body: { ok: true }, retryAfterMs: null },
      body: { ok: true },
    });
    getOpenShift.mockResolvedValue({ ok: true, shift: { shiftId: 's1' } });
    getReservationProforma.mockResolvedValue({
      ok: true,
      totals: {
        estimatedTotalMinor: 10_000,
        advancePaidMinor: 0,
        balanceMinor: 10_000,
      },
    });
    // Default: authority unknown → fail open (split not permission-gated)
    getMe.mockRejectedValue(
      new ClassifiedError({
        class: 'fail_closed',
        status: 503,
        body: { degraded: 'FAIL_CLOSED' },
        retryAfterMs: null,
      }),
    );
    postGuestsBatch.mockResolvedValue({
      ok: true,
      guests: {},
      states: { g1: { kind: 'name_pending' } },
    });
    getProperty.mockResolvedValue({
      property: { propertyId: 'prop_demo', timeZone: 'UTC', name: 'Demo Inn' },
      ledgerCurrency: 'INR',
    });
    listFxRates.mockResolvedValue({ ledgerCurrency: 'USD', rates: [] });
    updateFrontOffice.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    listOperationalConfig.mockResolvedValue({ ok: true, items: [] });
    reconcilePayment.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [
        { key: 'pms.invoice.gen_mode', value: 'Manually' },
        { key: 'pms.invoice.allow_pending', value: false },
        { key: 'pms.folio.open_folio', value: openFolioConfigEnabled },
      ],
    });
    getFolioHold.mockResolvedValue({ ok: true, hold: null, history: [] });
    placeFolioHold.mockResolvedValue({
      classified: { class: 'live', status: 200, body: { ok: true }, retryAfterMs: null },
      body: { ok: true },
    });
    extendFolioHold.mockResolvedValue({
      classified: { class: 'live', status: 200, body: { ok: true }, retryAfterMs: null },
      body: { ok: true },
    });
    releaseFolioHold.mockResolvedValue({
      classified: { class: 'live', status: 200, body: { ok: true }, retryAfterMs: null },
      body: { ok: true },
    });
    fetchCityLedgerAccounts.mockResolvedValue({
      body: { accounts: [{ accountId: 'a1', name: 'Acme Corp', status: 'active' }] },
      classified: { class: 'live' },
    });
    validateCityLedgerBilledParty.mockResolvedValue({
      body: { ok: true, billedParty: 'Acme Corp', accountId: 'a1' },
      classified: { class: 'live' },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('T-P7a: mount does not fetch rooms, charge codes, fx, domain config, or city ledger', async () => {
    listRooms.mockClear();
    listChargeCodes.mockClear();
    listFxRates.mockClear();
    listDomainConfig.mockClear();
    getFolioHold.mockClear();
    fetchCityLedgerAccounts.mockClear();
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    // confirmed / non-open-folio statuses keep domain config + folio-hold lazy
    getReservation.mockResolvedValue({ ...liveReservation, status: 'confirmed' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(getFolio).toHaveBeenCalled());
    expect(listRooms).not.toHaveBeenCalled();
    expect(listChargeCodes).not.toHaveBeenCalled();
    expect(listFxRates).not.toHaveBeenCalled();
    expect(listDomainConfig).not.toHaveBeenCalled();
    expect(getFolioHold).not.toHaveBeenCalled();
    expect(fetchCityLedgerAccounts).not.toHaveBeenCalled();
  });

  it('R4.11: the folio header has a Guest request button that opens the dialog for this room and stay', async () => {
    getMe.mockResolvedValue({
      ...ownerMe,
      permissions: [...ownerMe.permissions, 'housekeeping:read', 'housekeeping:write'],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, roomId: 'rm_1' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    listRooms.mockResolvedValue({
      ok: true,
      rooms: [{ roomId: 'rm_1', roomTypeId: 'rt', code: '101', status: 'clean', floor: null, createdAt: 1, updatedAt: 1, oooRanges: [] }],
    });
    getHousekeepingRequests.mockResolvedValue({
      ok: true,
      requests: [],
      truncated: false,
      counters: { open: 0, inProgress: 0, resolvedToday: 0 },
      openByRoom: {},
      requestTypes: [{ code: 'cot', label: 'Cot', department: 'housekeeping' }],
    });
    renderFolio();
    const button = (await screen.findByTestId('guest-request')) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect(await screen.findByText('Guest request · Room 101')).toBeTruthy();
    await waitFor(() => expect(getHousekeepingRequests).toHaveBeenCalledWith('prop_demo', { roomId: 'rm_1' }));
    expect(await screen.findByRole('button', { name: 'Log request' })).toBeTruthy();
  });

  it('R4.11: a folio with no room has no Guest request button', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    reservationMock({ roomId: null });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(getFolio).toHaveBeenCalled());
    expect(screen.queryByTestId('guest-request')).toBeNull();
  });

  it('T-P7b: opening Advanced triggers city ledger / fx subset', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(getFolio).toHaveBeenCalled());
    openAdvanced();
    await waitFor(() => expect(fetchCityLedgerAccounts).toHaveBeenCalled());
  });

  it('T-P7c: ledgerRows stable when payment array identity changes but contents same', async () => {
    const payment = {
      paymentId: 'pay_1',
      reservationId: 'res_1',
      amountMinor: 5000,
      currency: 'USD',
      status: 'authorized' as const,
      purpose: 'STAY',
      tenderType: 'CARD' as const,
      gatewayReference: 'gw',
      capturedAmountMinor: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [payment] });
    const { client } = renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-lines')).toBeTruthy());
    const rowsBefore = screen.getByTestId('folio-lines').querySelectorAll('tbody tr').length;
    getFolioPayments.mockResolvedValue({ ok: true, payments: [{ ...payment }] });
    await client.refetchQueries({ queryKey: ['folio-payments', 'prop_demo', 'res_1'] });
    await waitFor(() => {
      expect(screen.getByTestId('folio-lines').querySelectorAll('tbody tr').length).toBe(rowsBefore);
    });
  });

  it('T15: shows remaining-nights warning when departure after business date', async () => {
    businessDateMock('2026-08-12');
    reservationMock({
      status: 'checked_in',
      arrivalDate: '2026-08-10',
      departureDate: '2026-08-15',
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() =>
      expect(
        screen.getByText(/Checkout does not release remaining nights — shorten the stay first/i),
      ).toBeTruthy(),
    );
  });

  it('T16: void invoice uses FormDialog with reason, not window.confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_1' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_1',
        snapshot: {
          totals: { chargesMinor: 10000, balanceMinor: 0 },
          lines: [{ chargeName: 'Room', amountMinor: 10000 }],
        },
        presentation: { showTaxfee: true },
      },
      classified: { class: 'live' },
    });
    voidInvoice.mockResolvedValue({ ok: true });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.getByTestId('invoice-void')).toBeTruthy());
    fireEvent.click(screen.getByTestId('invoice-void'));
    expect(await screen.findByRole('dialog', { name: /Void this invoice/i })).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect((screen.getByTestId('invoice-void-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('invoice-void-reason'), {
      target: { value: 'Wrong buyer' },
    });
    fireEvent.click(screen.getByTestId('invoice-void-confirm'));
    await waitFor(() => expect(voidInvoice).toHaveBeenCalled());
    expect(voidInvoice.mock.calls[0]?.[2]).toMatchObject({ reason: 'Wrong buyer' });
    confirmSpy.mockRestore();
  });

  it('T17: folio mutation message renders as Alert not bare p', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    addFolioLine.mockRejectedValue(
      new ClassifiedError({
        class: 'server_error',
        status: 500,
        body: { error: 'internal' },
        retryAfterMs: null,
      }),
    );
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('add-charge')).toBeTruthy());
    fillChargeAmount();
    screen.getByTestId('add-charge').click();
    await waitFor(() => expect(screen.getByTestId('folio-message')).toBeTruthy());
    expect(screen.getByTestId('folio-message').tagName).toBe('DIV');
  });

  it('R1.5: choosing a product fills the charge code and amount, then posts through add_item', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    listChargeCodes.mockResolvedValue({
      ok: true,
      codes: [
        { code: 'MISC', name: 'Misc' },
        { code: 'MINIBAR', name: 'Minibar' },
      ],
    });
    listProducts.mockResolvedValue({
      ok: true,
      categories: [{ categoryId: 'cat_minibar', name: 'Minibar', sortOrder: 0, status: 'active' }],
      items: [
        {
          productId: 'prod_water',
          categoryId: 'cat_minibar',
          sku: null,
          name: 'Water',
          chargeCode: 'MINIBAR',
          defaultAmountMinor: 4000,
          status: 'active',
          taxGroup: 'GOODS',
          postable: true,
        },
      ],
    });
    addFolioLine.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('add-charge')).toBeTruthy());
    fireEvent.focus(screen.getByLabelText('charge-code'));
    const product = await screen.findByLabelText('charge-product');
    fireEvent.change(product, { target: { value: 'prod_water' } });
    expect((screen.getByLabelText('charge-code') as HTMLSelectElement).value).toBe('MINIBAR');
    expect((screen.getByLabelText('charge-amount') as HTMLInputElement).value).toBe('40.00');
    screen.getByTestId('add-charge').click();
    await waitFor(() => expect(addFolioLine).toHaveBeenCalledTimes(1));
    expect(addFolioLine.mock.calls[0]![2]).toEqual({ chargeCode: 'MINIBAR', amountMinor: 4000 });
  });

  it('prefills a charge amount as plain digits and displays the price with the ledger currency', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 450000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    listProducts.mockResolvedValue({
      ok: true,
      categories: [{ categoryId: 'cat_minibar', name: 'Minibar', sortOrder: 0, status: 'active' }],
      items: [
        {
          productId: 'prod_suite',
          categoryId: 'cat_minibar',
          sku: null,
          name: 'Suite',
          chargeCode: 'MINIBAR',
          defaultAmountMinor: 450000,
          status: 'active',
          taxGroup: null,
          postable: true,
        },
      ],
    });
    renderFolio();
    await waitFor(() =>
      expect(screen.getByTestId('folio-balance').textContent).toContain('₹4,500.00'),
    );
    fireEvent.focus(screen.getByLabelText('charge-code'));
    const product = await screen.findByLabelText('charge-product');
    expect(product.textContent).toContain('₹4,500.00');
    fireEvent.change(product, { target: { value: 'prod_suite' } });
    const amount = screen.getByLabelText('charge-amount') as HTMLInputElement;
    expect(amount.value).toBe('4500.00');
    expect(amount.value).not.toContain('₹');
  });

  it('T18: tenders render in DataTable not ul', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_1',
          amountMinor: 5000,
          status: 'authorized',
          tenderType: 'CARD',
          capturedAmountMinor: 0,
          createdAt: Date.now(),
        },
      ],
    });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-tenders')).toBeTruthy());
    expect(document.querySelector('[data-testid="folio-tenders"] ul')).toBeNull();
  });

  it('policy C: charge submit does not issue a request when folio fail_closed', async () => {
    getFolio.mockRejectedValue(
      new ClassifiedError({
        class: 'fail_closed',
        status: 503,
        body: { degraded: 'FAIL_CLOSED' },
        retryAfterMs: null,
      }),
    );
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockRejectedValue(
      new ClassifiedError({
        class: 'fail_closed',
        status: 503,
        body: { degraded: 'FAIL_CLOSED' },
        retryAfterMs: null,
      }),
    );

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-unread')).toBeTruthy());
    const btn = screen.getByTestId('add-charge') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    // Exercise mutationFn's canPostCharge guard — not only the disabled prop.
    // mutate() schedules mutationFn; flush so a missing guard would call the API.
    await act(async () => {
      invokeReactClick(btn);
      await Promise.resolve();
    });
    expect(addFolioLine).not.toHaveBeenCalled();
  });

  it('lines and payments failures render Alerts without a class token', async () => {
    getFolio.mockRejectedValue(
      new ClassifiedError({
        class: 'server_error',
        status: 500,
        body: {},
        retryAfterMs: null,
      }),
    );
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockRejectedValue(
      new ClassifiedError({
        class: 'server_error',
        status: 500,
        body: {},
        retryAfterMs: null,
      }),
    );
    renderFolio();
    const lines = await screen.findByText('Could not load folio lines.');
    const payments = await screen.findByText('Could not load payments.');
    const linesAlert = lines.closest('[role="alert"]');
    const paymentsAlert = payments.closest('[role="alert"]');
    expect(linesAlert).toBeTruthy();
    expect(paymentsAlert).toBeTruthy();
    expect(linesAlert!.className).not.toMatch(/\bmuted\b/);
    expect(paymentsAlert!.className).not.toMatch(/\bmuted\b/);
    expect(linesAlert!.textContent).not.toMatch(/server_error/);
    expect(paymentsAlert!.textContent).not.toMatch(/server_error/);
  });

  it('charge submit stays disabled while charge amount is empty', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('add-charge')).toBeTruthy());
    expect((screen.getByTestId('add-charge') as HTMLButtonElement).disabled).toBe(true);
  });

  it('cash with no open shift: warning visible; mutation still fires', async () => {
    getOpenShift.mockResolvedValue({ ok: true, shift: null });
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    recordCashPayment.mockResolvedValue({ ok: true });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('cash-no-shift-warn')).toBeTruthy());
    expect(screen.getByTestId('cash-no-shift-warn').textContent).toMatch(/^No open cashier shift\.?$/);
    expect(screen.queryByText(/unattributed until close discloses the count/i)).toBeNull();
    fillCashAmount();
    const btn = screen.getByTestId('record-cash') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => {
      invokeReactClick(btn);
      await Promise.resolve();
    });
    expect(recordCashPayment).toHaveBeenCalled();
  });

  it('records UPI with a reference and invalidates folio and payments', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_upi',
          reservationId: 'res_1',
          amountMinor: 1000,
          currency: 'INR',
          status: 'captured',
          tenderType: 'UPI',
          externalReference: 'UTR123456',
          gatewayReference: null,
          capturedAmountMinor: 1000,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    recordUpiPayment.mockResolvedValue({ ok: true });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <PropertyFormatProvider>
          <MemoryRouter initialEntries={['/folio/res_1']}>
            <Routes>
              <Route path="/folio/:reservationId" element={<FolioScreen />} />
            </Routes>
          </MemoryRouter>
        </PropertyFormatProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('advance-payments')).toBeTruthy());
    // Wait until folio policy allows pay (AdvancePayments canPay), then exercise UPI validation.
    await waitFor(() => {
      fillCashAmount('1.00');
      expect((screen.getByTestId('record-cash') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId('payment-tender'), { target: { value: 'UPI' } });
    fillCashAmount();
    expect((screen.getByTestId('record-upi') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('upi-reference'), { target: { value: 'no' } });
    expect(screen.getByTestId('upi-reference-invalid').textContent).toMatch(/6 to 35 letters or digits/);
    fireEvent.change(screen.getByTestId('upi-reference'), { target: { value: 'UTR123456' } });
    const btn = screen.getByTestId('record-upi') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => {
      invokeReactClick(btn);
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalled());
    expect(recordCashPayment).not.toHaveBeenCalled();
    const upiBody = recordUpiPayment.mock.calls[0]?.[2] as { paymentId: string; reference: string };
    const upiKey = recordUpiPayment.mock.calls[0]?.[3] as string;
    expect(upiKey).toMatch(/^advance:[^:]+:[^:]+:/);
    expect(upiBody.paymentId).toBe(`pay_adv:${upiKey}`);
    expect(upiBody.reference).toBe('UTR123456');
    expect(upiBody.paymentId).not.toContain('UTR123456');
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('"folio"') && k.includes('prop_demo') && k.includes('res_1'))).toBe(
        true,
      );
      expect(keys.some((k) => k.includes('folio-payments') && k.includes('prop_demo') && k.includes('res_1'))).toBe(
        true,
      );
      expect(keys.some((k) => k.includes('open-shift') && k.includes('prop_demo'))).toBe(true);
      expect(
        keys.some(
          (k) => k.includes('reservation-proforma') && k.includes('prop_demo') && k.includes('res_1'),
        ),
      ).toBe(true);
    });
    expect(screen.getByText('UPI UTR123456')).toBeTruthy();
  });

  it('shows the duplicate UPI reference message from the classified body', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    recordUpiPayment.mockRejectedValue(
      new ClassifiedError({
        class: 'client_error',
        status: 422,
        body: { error: 'duplicate_upi_reference' },
        retryAfterMs: null,
      }),
    );
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('advance-payments')).toBeTruthy());
    fireEvent.change(screen.getByTestId('payment-tender'), { target: { value: 'UPI' } });
    fillCashAmount();
    fireEvent.change(screen.getByTestId('upi-reference'), { target: { value: 'UTR123456' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-upi'));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId('advance-row-error-0').textContent).toBe(
        'This UPI reference is already recorded on another payment.',
      ),
    );
  });

  it('two UPI payments on one mount send different advance opIds and pay_adv paymentIds', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    recordUpiPayment.mockResolvedValue({ ok: true });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('advance-payments')).toBeTruthy());
    fireEvent.change(screen.getByTestId('payment-tender'), { target: { value: 'UPI' } });
    fillCashAmount('10.00');
    fireEvent.change(screen.getByTestId('upi-reference'), { target: { value: 'UTR111111' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-upi'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalledTimes(1));
    const firstBody = recordUpiPayment.mock.calls[0]?.[2] as { paymentId: string; reference: string };
    const firstKey = recordUpiPayment.mock.calls[0]?.[3] as string;
    expect(firstKey).toMatch(/^advance:[^:]+:[^:]+:/);
    expect(firstBody.paymentId).toBe(`pay_adv:${firstKey}`);
    expect(firstBody.reference).toBe('UTR111111');
    await waitFor(() => {
      const advance = screen.getByTestId('advance-payments');
      expect((within(advance).getByLabelText('Amount') as HTMLInputElement).value).toBe('');
    });
    // Succeeded row removed; fill a second draft for another UPI capture.
    fireEvent.click(screen.getByTestId('advance-add-row'));
    fireEvent.change(screen.getByTestId('payment-tender-1'), { target: { value: 'UPI' } });
    fireEvent.change(screen.getByLabelText('Amount, payment 2'), { target: { value: '15.00' } });
    fireEvent.change(screen.getByTestId('upi-reference-1'), { target: { value: 'UTR222222' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-upi'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalledTimes(2));
    const secondBody = recordUpiPayment.mock.calls[1]?.[2] as { paymentId: string; reference: string };
    const secondKey = recordUpiPayment.mock.calls[1]?.[3] as string;
    expect(secondKey).toMatch(/^advance:[^:]+:[^:]+:/);
    expect(secondBody.paymentId).toBe(`pay_adv:${secondKey}`);
    expect(secondBody.reference).toBe('UTR222222');
    expect(secondKey).not.toBe(firstKey);
    expect(secondBody.paymentId).not.toBe(firstBody.paymentId);
  });

  it('clears amount and UPI reference after a successful UPI payment', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    recordUpiPayment.mockResolvedValue({ ok: true });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('advance-payments')).toBeTruthy());
    fireEvent.change(screen.getByTestId('payment-tender'), { target: { value: 'UPI' } });
    fillCashAmount('12.00');
    fireEvent.change(screen.getByTestId('upi-reference'), { target: { value: 'UTR333333' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-upi'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalled());
    await waitFor(() => {
      const advance = screen.getByTestId('advance-payments');
      expect((within(advance).getByLabelText('Amount') as HTMLInputElement).value).toBe('');
      expect(within(advance).queryByTestId('upi-reference')).toBeNull();
    });
  });

  it('Retry failed UPI re-posts with the same advance opId', async () => {
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    recordUpiPayment
      .mockRejectedValueOnce(
        new ClassifiedError({
          class: 'client_error',
          status: 422,
          body: { error: 'duplicate_upi_reference' },
          retryAfterMs: null,
        }),
      )
      .mockResolvedValue({ ok: true });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('advance-payments')).toBeTruthy());
    fireEvent.change(screen.getByTestId('payment-tender'), { target: { value: 'UPI' } });
    fillCashAmount('10.00');
    fireEvent.change(screen.getByTestId('upi-reference'), { target: { value: 'UTR444444' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-upi'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalledTimes(1));
    const key1 = recordUpiPayment.mock.calls[0]?.[3] as string;
    const pay1 = (recordUpiPayment.mock.calls[0]?.[2] as { paymentId: string }).paymentId;
    expect(key1).toMatch(/^advance:[^:]+:[^:]+:/);
    expect(pay1).toBe(`pay_adv:${key1}`);
    await waitFor(() => expect(screen.getByTestId('advance-retry')).toBeTruthy());
    await act(async () => {
      invokeReactClick(screen.getByTestId('advance-retry'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalledTimes(2));
    const key2 = recordUpiPayment.mock.calls[1]?.[3] as string;
    const pay2 = (recordUpiPayment.mock.calls[1]?.[2] as { paymentId: string }).paymentId;
    expect(key2).toBe(key1);
    expect(pay2).toBe(pay1);
  });

  it('refund of UPI shows an optional reference and sends it when set', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_upi_ref',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'INR',
          status: 'captured',
          tenderType: 'UPI',
          externalReference: 'UTR111222',
          gatewayReference: null,
          capturedAmountMinor: 5000,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    refundPayment.mockResolvedValue({ ok: true });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <PropertyFormatProvider>
          <MemoryRouter initialEntries={['/folio/res_1']}>
            <Routes>
              <Route path="/folio/:reservationId" element={<FolioScreen />} />
            </Routes>
          </MemoryRouter>
        </PropertyFormatProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('refund-reference-pay_upi_ref')).toBeTruthy());
    const refundRef = screen.getByTestId('refund-reference-pay_upi_ref') as HTMLInputElement;
    expect(refundRef.placeholder).toBe('Return UPI reference (optional)');
    expect(screen.getByLabelText(/Return UPI reference/)).toBeTruthy();
    expect(screen.getByTestId('refund-payment-pay_upi_ref')).toBeTruthy();
    fireEvent.change(refundRef, {
      target: { value: 'bad' },
    });
    expect((screen.getByTestId('refund-payment-pay_upi_ref') as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(screen.getByTestId('refund-reference-pay_upi_ref'), {
      target: { value: 'REFUND99' },
    });
    fireEvent.change(screen.getByLabelText('refund-amount-pay_upi_ref'), {
      target: { value: '20.00' },
    });
    await act(async () => {
      invokeReactClick(screen.getByTestId('refund-payment-pay_upi_ref'));
      await Promise.resolve();
    });
    await waitFor(() => expect(refundPayment).toHaveBeenCalled());
    expect(refundPayment.mock.calls[0]?.[2]).toBe(2000);
    expect(refundPayment.mock.calls[0]?.[4]).toBe('REFUND99');
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('open-shift') && k.includes('prop_demo'))).toBe(true);
    });
  });

  it('balance chrome uses server balanceMinor not liveTotalMinor', async () => {
    // Deliberately diverge from line sum (110 → 1.10) so rendering fold.liveTotalMinor fails.
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 999,
      lines: [
        {
          folioLineId: 'c',
          chargeCode: 'MISC',
          amountMinor: 100,
          ledgerAmountMinor: 100,
          txnCurrency: 'USD',
          source: null,
          businessDate: null,
          splitOf: null,
          createdAt: 1,
          paymentId: null,
          taxOf: null,
          taxRuleId: null,
        },
        {
          folioLineId: 't',
          chargeCode: 'TAX',
          amountMinor: 10,
          ledgerAmountMinor: 10,
          txnCurrency: 'USD',
          source: 'TAX',
          businessDate: null,
          splitOf: null,
          createdAt: 2,
          paymentId: null,
          taxOf: 'c',
          taxRuleId: 'tr',
        },
      ],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => {
      const text = screen.getByTestId('folio-balance').textContent ?? '';
      expect(text).toMatch(/9\.99/);
      expect(text).not.toMatch(/1\.10/);
    });
  });

  it('a split levy shows each part with its own tax code', async () => {
    const line = (folioLineId: string, chargeCode: string, amount: number, extra: Record<string, unknown> = {}) => ({
      folioLineId,
      chargeCode,
      amountMinor: amount,
      ledgerAmountMinor: amount,
      txnCurrency: 'USD',
      source: null,
      businessDate: null,
      splitOf: null,
      createdAt: 1,
      paymentId: null,
      taxOf: null,
      taxRuleId: null,
      ...extra,
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 1050,
      lines: [
        line('c', 'MISC', 1000),
        line('c:tax:gst:1', 'CGST', 25, { source: 'TAX', taxOf: 'c', taxRuleId: 'gst', taxComponent: '1', createdAt: 2 }),
        line('c:tax:gst:2', 'SGST', 25, { source: 'TAX', taxOf: 'c', taxRuleId: 'gst', taxComponent: '2', createdAt: 2 }),
      ],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => {
      expect(screen.getByText('CGST')).toBeTruthy();
      expect(screen.getByText('SGST')).toBeTruthy();
    });
  });

  it('403 on add-charge renders server-supplied permission and invalidates me', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    addFolioLine.mockRejectedValue(
      new ClassifiedError({
        class: 'forbidden',
        status: 403,
        body: { error: 'forbidden', permission: 'folio:post' },
        retryAfterMs: null,
      }),
    );

    const { invalidateSpy } = renderFolio();
    await waitFor(() => expect(screen.getByTestId('add-charge')).toBeTruthy());
    fillChargeAmount();
    screen.getByTestId('add-charge').click();
    await waitFor(() => {
      const msg = screen.getByTestId('folio-message').textContent ?? '';
      expect(msg).toMatch(/folio:post/);
    });
    expect(
      invalidateSpy.mock.calls.some(
        (c) => JSON.stringify(c[0]) === JSON.stringify({ queryKey: ['me', 'prop_demo'] }),
      ),
    ).toBe(true);
  });

  it('staff-shaped me without folio:adjust disables split with permission copy', async () => {
    getMe.mockResolvedValue({
      ok: true,
      orgId: 'org_demo',
      propertyId: 'prop_demo',
      userId: 'user_staff',
      role: 'staff',
      permissions: ['folio:read', 'folio:post', 'reservations:read'],
      orgPermissions: ['org:read'],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => {
      expect(screen.getByText(/Requires permission folio:adjust/i)).toBeTruthy();
    });
    expect((screen.getByTestId('split-charge') as HTMLButtonElement).disabled).toBe(true);
  });

  it('authorize invalidates payments query and not folio', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    authorizePayment.mockResolvedValue({
      classified: { class: 'live', status: 200, body: {}, retryAfterMs: null },
      body: { ok: true },
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    render(
      <QueryClientProvider client={client}>
        <PropertyFormatProvider>
          <MemoryRouter initialEntries={['/folio/res_1']}>
            <Routes>
              <Route path="/folio/:reservationId" element={<FolioScreen />} />
            </Routes>
          </MemoryRouter>
        </PropertyFormatProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('authorize-card')).toBeTruthy());
    fillAuthAmount();
    const folioCallsAfterMount = getFolio.mock.calls.length;

    screen.getByTestId('authorize-card').click();
    await waitFor(() => expect(authorizePayment).toHaveBeenCalled());
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('folio-payments'))).toBe(true);
      expect(keys.some((k) => k.includes('"folio"') && !k.includes('folio-payments'))).toBe(
        false,
      );
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(getFolio.mock.calls.length).toBe(folioCallsAfterMount);
  });

  it('provisional charge uses operator queued copy', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    addFolioLine.mockResolvedValue({
      classified: {
        class: 'provisional',
        status: 202,
        body: {
          provisional: true,
          commandId: 'post_folio_charge',
          idempotencyKey: 'k',
          issuedAt: '2026-08-14T12:00:00.000Z',
        },
        retryAfterMs: null,
      },
      body: {},
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('add-charge')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('charge-amount'), { target: { value: '10' } });
    screen.getByTestId('add-charge').click();
    await waitFor(() =>
      expect(screen.getByTestId('folio-message').textContent).toMatch(
        /Request queued — will apply when the property is reachable\./,
      ),
    );
    expect(screen.getByTestId('folio-message').className).toContain('ui-alert--attention');
    expect(screen.getByTestId('folio-message').textContent).not.toMatch(/posted/i);
    expect(screen.getByTestId('folio-message').textContent).not.toMatch(/provisional/i);
  });

  it('provisional checkout does not claim checked out', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    checkOut.mockResolvedValue({
      classified: {
        class: 'provisional',
        status: 202,
        body: {
          provisional: true,
          commandId: 'reservations.check_out',
          idempotencyKey: 'k',
          issuedAt: 't',
        },
        retryAfterMs: null,
      },
      body: {},
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('check-out')).toBeTruthy());
    screen.getByTestId('check-out').click();
    await waitFor(() =>
      expect(screen.getByTestId('folio-message').textContent).toMatch(/queued/i),
    );
    expect(screen.getByTestId('folio-message').className).toContain('ui-alert--attention');
    expect(screen.getByTestId('folio-message').textContent).not.toMatch(/Checked out/);
    expect(screen.getByText('In house', { selector: '.ui-badge' })).toBeTruthy();
    expect(screen.queryByText(/checked_in/)).toBeNull();
  });

  it('54: confirm dialog yes sends overrideBalance; dismiss does not check out', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('check-out')).toBeTruthy());
    expect(screen.queryByText(/does not require settlement/i)).toBeNull();

    const confirmSpy = vi.spyOn(window, 'confirm');
    screen.getByTestId('check-out').click();
    expect(await screen.findByRole('dialog', { name: /Depart with open balance/i })).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(checkOut).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /Depart with open balance/i })).toBeNull(),
    );

    screen.getByTestId('check-out').click();
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(checkOut).toHaveBeenCalled());
    expect(checkOut.mock.calls[0]![3]).toMatchObject({ overrideBalance: true });
    confirmSpy.mockRestore();
  });

  it('62: checkout success invalidates board and reservation', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });

    const { invalidateSpy } = renderFolio();
    await waitFor(() => expect(screen.getByTestId('check-out')).toBeTruthy());
    screen.getByTestId('check-out').click();
    await waitFor(() => expect(checkOut).toHaveBeenCalled());
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('"board"'))).toBe(true);
      expect(keys.some((k) => k.includes('"reservation"'))).toBe(true);
      expect(keys).toContainEqual(JSON.stringify({ queryKey: ['front-desk-available', 'prop_demo'] }));
    });
  });

  it('early depart: button visible when remaining nights; confirm calls API not checkout', async () => {
    businessDateMock('2026-08-08');
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    earlyDepart.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true, reservationId: 'res_1' } });

    const { invalidateSpy } = renderFolio();
    await waitFor(() => expect(screen.getByTestId('early-depart')).toBeTruthy());
    expect(screen.getByTestId('checkout-remaining-nights-warn')).toBeTruthy();

    screen.getByTestId('early-depart').click();
    expect(await screen.findByRole('dialog', { name: /Early depart today/i })).toBeTruthy();
    expect(checkOut).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(earlyDepart).toHaveBeenCalled());
    expect(checkOut).not.toHaveBeenCalled();
    expect(earlyDepart.mock.calls[0]).toEqual(['prop_demo', 'res_1', 'early-depart:res_1']);

    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('"folio"'))).toBe(true);
      expect(keys.some((k) => k.includes('"board"'))).toBe(true);
    });
  });

  it('negative balance skips confirm and checks out without overrideBalance', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: -5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });

    const confirm = vi.spyOn(window, 'confirm');
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('check-out')).toBeTruthy());
    screen.getByTestId('check-out').click();
    await waitFor(() => expect(checkOut).toHaveBeenCalled());
    expect(confirm).not.toHaveBeenCalled();
    expect(checkOut.mock.calls[0]![3]).toBeUndefined();
    confirm.mockRestore();
  });

  it('shows credit notice without override wording when balance is negative', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: -5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-credit-notice')).toBeTruthy());
    const notice = screen.getByTestId('folio-credit-notice').textContent ?? '';
    expect(notice).toMatch(/Guest credit ₹50\.00/);
    expect(notice).not.toMatch(/override/i);
    expect(notice).not.toMatch(/open balance/i);
  });

  it('52: closed chip; close disabled on non-zero window balance', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'CLOSED',
          billedParty: 'Acme',
          closedAt: 9,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('window-chip-res_1:COMPANY')).toBeTruthy());
    const closedChip = screen.getByTestId('window-chip-res_1:COMPANY');
    expect(closedChip.textContent).toMatch(/CLOSED/);
    expect(closedChip.className).toMatch(/status-informational/);
    expect(screen.getByTestId('window-chip-res_1:GUEST').className).toMatch(/status-neutral/);
    expect((screen.getByTestId('close-window-res_1:GUEST') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('53: transfer picker lists other OPEN windows only', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'OPEN',
          billedParty: 'Acme',
          closedAt: null,
          balanceMinor: 0,
        },
        {
          folioWindowId: 'res_1:MASTER',
          kind: 'MASTER',
          status: 'CLOSED',
          billedParty: null,
          closedAt: 9,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('transfer-dest-line_room')).toBeTruthy());
    const select = screen.getByTestId('transfer-dest-line_room') as HTMLSelectElement;
    const values = [...select.options].map((o) => o.value).filter(Boolean);
    expect(values).toEqual(['res_1:COMPANY']);
    expect(values).not.toContain('res_1:GUEST');
    expect(values).not.toContain('res_1:MASTER');
  });

  it('55: transfer to COMPANY with cityLedgerSynced shows Charge transferred.', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'OPEN',
          billedParty: 'Acme',
          closedAt: null,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    transferFolioLine.mockResolvedValue({
      ok: true,
      reverseFolioLineId: 'rev',
      destFolioLineId: 'dest',
      cityLedgerSynced: true,
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('transfer-dest-line_room')).toBeTruthy());
    openAdvanced();
    fireEvent.change(screen.getByTestId('transfer-dest-line_room'), {
      target: { value: 'res_1:COMPANY' },
    });
    fireEvent.click(screen.getByTestId('transfer-line-line_room'));

    await waitFor(() => expect(screen.getByText('Charge transferred.')).toBeTruthy());
  });

  it('56: transfer to COMPANY without cityLedgerSynced shows Moved to company folio.', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'OPEN',
          billedParty: 'Acme',
          closedAt: null,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    transferFolioLine.mockResolvedValue({
      ok: true,
      reverseFolioLineId: 'rev',
      destFolioLineId: 'dest',
      cityLedgerSynced: false,
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('transfer-dest-line_room')).toBeTruthy());
    openAdvanced();
    fireEvent.change(screen.getByTestId('transfer-dest-line_room'), {
      target: { value: 'res_1:COMPANY' },
    });
    fireEvent.click(screen.getByTestId('transfer-line-line_room'));

    await waitFor(() => expect(screen.getByText('Moved to company folio.')).toBeTruthy());
  });

  it('54: void visible on authorized; refund hidden for staff', async () => {
    getMe.mockResolvedValue(staffMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_auth',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'authorized',
          purpose: 'STAY',
          gatewayReference: 'gw',
          capturedAmountMinor: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          paymentId: 'pay_cap',
          reservationId: 'res_1',
          amountMinor: 2000,
          currency: 'USD',
          status: 'captured',
          purpose: 'STAY',
          gatewayReference: 'gw2',
          capturedAmountMinor: 2000,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('void-payment-pay_auth')).toBeTruthy());
    expect(screen.queryByTestId('refund-payment-pay_cap')).toBeNull();
  });

  it('refund amount input defaults to remaining on captured payment', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_cap',
          reservationId: 'res_1',
          amountMinor: 10_000,
          currency: 'USD',
          status: 'captured',
          capturedAmountMinor: 10_000,
          refundedAmountMinor: 4000,
          gatewayReference: 'gw',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    renderFolio();
    await waitFor(() => expect(screen.getByLabelText('refund-amount-pay_cap')).toBeTruthy());
    expect((screen.getByLabelText('refund-amount-pay_cap') as HTMLInputElement).value).toBe('60.00');
    expect(screen.getByTestId('refund-payment-pay_cap')).toBeTruthy();
  });

  it('55: discount requires reason before submit', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('post-discount')).toBeTruthy());
    const btn = screen.getByTestId('post-discount') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await act(async () => {
      invokeReactClick(btn);
      await Promise.resolve();
    });
    expect(postDiscount).not.toHaveBeenCalled();
  });

  it('56: empty discount line id + reason → postStayDiscount; not postDiscount', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    postStayDiscount.mockResolvedValue({ ok: true, folioLineId: 'stay_disc_1' });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('post-discount')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('discount-reason'), { target: { value: 'manager comp' } });
    fillDiscountValue();
    const btn = screen.getByTestId('post-discount') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => {
      invokeReactClick(btn);
      await Promise.resolve();
    });

    expect(postStayDiscount).toHaveBeenCalledTimes(1);
    expect(postStayDiscount.mock.calls[0]?.[0]).toBe('prop_demo');
    expect(postStayDiscount.mock.calls[0]?.[1]).toBe('res_1');
    expect(postDiscount).not.toHaveBeenCalled();
  });

  it('57: filled discount line id → postDiscount; not postStayDiscount', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    postDiscount.mockResolvedValue({ ok: true, folioLineId: 'line_disc_1' });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('post-discount')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('discount-line-id'), { target: { value: 'line_room' } });
    fireEvent.change(screen.getByLabelText('discount-reason'), { target: { value: 'line comp' } });
    fillDiscountValue();
    const btn = screen.getByTestId('post-discount') as HTMLButtonElement;
    await act(async () => {
      invokeReactClick(btn);
      await Promise.resolve();
    });

    expect(postDiscount).toHaveBeenCalledTimes(1);
    expect(postStayDiscount).not.toHaveBeenCalled();
  });

  it('split dest picker lists OPEN windows and submits split', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'OPEN',
          billedParty: 'Acme',
          closedAt: null,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    splitFolioLine.mockResolvedValue({
      classified: { class: 'live', status: 200, body: {}, retryAfterMs: null },
      body: { ok: true },
    });

    renderFolio();
    await waitFor(() => {
      const destA = screen.getByLabelText('split-dest-0') as HTMLSelectElement;
      expect([...destA.options].map((o) => o.value)).toEqual([
        'res_1:GUEST',
        'res_1:COMPANY',
      ]);
    });

    await waitFor(() =>
      expect(
        (screen.getByLabelText('split-line-id') as HTMLSelectElement).querySelector(
          'option[value="line_room"]',
        ),
      ).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText('split-line-id'), { target: { value: 'line_room' } });
    fireEvent.change(screen.getByLabelText('split-amount-0'), { target: { value: '30.00' } });
    fireEvent.change(screen.getByLabelText('split-amount-1'), { target: { value: '20.00' } });
    screen.getByTestId('split-charge').click();
    await waitFor(() => expect(splitFolioLine).toHaveBeenCalled());
    expect(splitFolioLine.mock.calls[0]![2].splits[0]).toMatchObject({
      folioWindowId: 'res_1:GUEST',
    });
    expect(String(splitFolioLine.mock.calls[0]![3])).toMatch(/^split:res_1:line_room:/);
  });

  it('split payment button calls splitFolioLine with splitpay opId', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    splitFolioLine.mockResolvedValue({
      classified: { class: 'live', status: 200, body: {}, retryAfterMs: null },
      body: { ok: true },
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('split-payment')).toBeTruthy());

    await waitFor(() =>
      expect(
        (screen.getByLabelText('split-line-id') as HTMLSelectElement).querySelector(
          'option[value="line_room"]',
        ),
      ).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText('split-line-id'), { target: { value: 'line_room' } });
    fireEvent.change(screen.getByLabelText('split-amount-0'), { target: { value: '30.00' } });
    fireEvent.change(screen.getByLabelText('split-amount-1'), { target: { value: '20.00' } });
    screen.getByTestId('split-payment').click();
    await waitFor(() => expect(splitFolioLine).toHaveBeenCalled());
    expect(String(splitFolioLine.mock.calls[0]![3])).toMatch(/^splitpay:res_1:line_room:/);
  });

  it('equal split posts allocate parts that foot the source amount', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 1000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'OPEN',
          billedParty: 'Acme',
          closedAt: null,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 1000,
      lines: [{ ...miscLine, amountMinor: 1000, ledgerAmountMinor: 1000 }],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    splitFolioLine.mockResolvedValue({
      classified: { class: 'live', status: 200, body: {}, retryAfterMs: null },
      body: { ok: true },
    });

    const { invalidateSpy } = renderFolio();
    await waitFor(() => expect(screen.getByTestId('split-charge')).toBeTruthy());

    await waitFor(() =>
      expect(
        (screen.getByLabelText('split-line-id') as HTMLSelectElement).querySelector(
          'option[value="line_room"]',
        ),
      ).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText('split-line-id'), { target: { value: 'line_room' } });
    fireEvent.click(screen.getByLabelText('split-mode-equal'));
    fireEvent.change(screen.getByLabelText('split-part-count'), { target: { value: '3' } });
    screen.getByTestId('split-charge').click();

    const expected = allocate(1000, [1, 1, 1], { policy: 'LAST' });
    expect(expected.reduce((a, b) => a + b, 0)).toBe(1000);

    await waitFor(() => expect(splitFolioLine).toHaveBeenCalled());
    const splits = splitFolioLine.mock.calls[0]![2].splits as Array<{ amountMinor: number }>;
    expect(splits.map((s) => s.amountMinor)).toEqual(expected);

    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('"folio"') && k.includes('prop_demo') && k.includes('res_1'))).toBe(
        true,
      );
      expect(
        keys.some((k) => k.includes('folio-payments') && k.includes('prop_demo') && k.includes('res_1')),
      ).toBe(true);
      expect(
        keys.some(
          (k) => k.includes('reservation-proforma') && k.includes('prop_demo') && k.includes('res_1'),
        ),
      ).toBe(true);
      expect(keys.some((k) => k.includes('draft-bill') && k.includes('prop_demo') && k.includes('res_1'))).toBe(
        true,
      );
      expect(keys.some((k) => k.includes('folio-hold') && k.includes('prop_demo') && k.includes('res_1'))).toBe(
        true,
      );
      expect(keys.some((k) => k.includes('open-folios') && k.includes('prop_demo'))).toBe(true);
    });
  });

  it('bulk move posts sorted folioLineIds to transferFolioLines', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 15000,
        },
        {
          folioWindowId: 'res_1:COMPANY',
          kind: 'COMPANY',
          status: 'OPEN',
          billedParty: 'Acme',
          closedAt: null,
          balanceMinor: 0,
        },
      ],
      balanceMinor: 15000,
      lines: [
        { ...miscLine, folioLineId: 'line_c', chargeCode: 'MISC', amountMinor: 5000, ledgerAmountMinor: 5000 },
        { ...miscLine, folioLineId: 'line_a', chargeCode: 'MISC', amountMinor: 4000, ledgerAmountMinor: 4000 },
        {
          ...miscLine,
          folioLineId: 'line_b',
          chargeCode: 'ROOM',
          source: 'NIGHT_AUDIT',
          amountMinor: 6000,
          ledgerAmountMinor: 6000,
        },
      ],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    transferFolioLines.mockResolvedValue({
      ok: true,
      results: [
        { reverseFolioLineId: 'r1', destFolioLineId: 'd1' },
        { reverseFolioLineId: 'r2', destFolioLineId: 'd2' },
      ],
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('move-charges')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('move-select-charge-code'));
    await waitFor(() => {
      const sel = screen.getByLabelText('move-charge-code') as HTMLSelectElement;
      expect([...sel.options].map((o) => o.value)).toContain('MISC');
    });
    fireEvent.change(screen.getByLabelText('move-charge-code'), { target: { value: 'MISC' } });
    await waitFor(() => {
      expect(screen.getByLabelText('move-line-line_a')).toBeTruthy();
      expect(screen.getByLabelText('move-line-line_c')).toBeTruthy();
      expect((screen.getByTestId('move-charges') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByLabelText('move-dest'), { target: { value: 'res_1:COMPANY' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('move-charges'));
      await Promise.resolve();
    });

    await waitFor(() => expect(transferFolioLines).toHaveBeenCalled());
    expect(transferFolioLines.mock.calls[0]![1]).toMatchObject({
      folioLineIds: ['line_a', 'line_c'],
      destinationFolioWindowId: 'res_1:COMPANY',
    });
    expect(String(transferFolioLines.mock.calls[0]![2])).toMatch(/^xfer-bulk:res_1:/);
  });

  it('move and split use words: charge names, window labels, tax-inclusive total, no source window', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN', billedParty: null, closedAt: null, balanceMinor: 0 },
        { folioWindowId: 'res_1:COMPANY', kind: 'COMPANY', status: 'OPEN', billedParty: 'Acme Ltd', closedAt: null, balanceMinor: 0 },
      ],
      balanceMinor: 0,
      lines: [
        { ...miscLine, folioLineId: 'line_f', chargeCode: 'FNB', amountMinor: 35000, ledgerAmountMinor: 35000 },
        { ...miscLine, folioLineId: 'line_f:tax', chargeCode: 'GST', source: 'TAX', taxOf: 'line_f', amountMinor: 1750, ledgerAmountMinor: 1750 },
        { ...miscLine, folioLineId: 'line_rev', chargeCode: 'ROOM', source: 'TRANSFER_REVERSAL', splitOf: 'line_old', amountMinor: -9000, ledgerAmountMinor: -9000 },
      ],
    });
    listChargeCodes.mockResolvedValue({ ok: true, codes: [{ code: 'FNB', name: 'Restaurant' }, { code: 'ROOM', name: 'Room' }, { code: 'GST', name: 'GST' }] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('move-charges')).toBeTruthy());
    const adv = screen.getByTestId('folio-advanced') as HTMLDetailsElement;
    adv.open = true;
    fireEvent(adv, new Event('toggle'));
    fireEvent.click(screen.getByLabelText('move-select-charge-code'));
    await waitFor(() => {
      const sel = screen.getByLabelText('move-charge-code') as HTMLSelectElement;
      expect([...sel.options].map((o) => o.textContent)).toContain('Restaurant');
    });
    fireEvent.change(screen.getByLabelText('move-charge-code'), { target: { value: 'FNB' } });
    await waitFor(() => expect(screen.getByTestId('move-charges-total').textContent).toMatch(/incl\. tax/));
    expect(screen.getByTestId('move-charges-total').textContent).toContain('367.50');
    const dest = screen.getByLabelText('move-dest') as HTMLSelectElement;
    expect([...dest.options].map((o) => o.textContent)).toEqual(['Company · Acme Ltd']);
    const split = screen.getByLabelText('split-line-id') as HTMLSelectElement;
    const values = [...split.options].map((o) => o.value);
    expect(values).toContain('line_f');
    expect(values).not.toContain('line_rev');
    expect(values).not.toContain('line_f:tax');
    expect(split.textContent).toContain('Restaurant');
    expect(split.textContent).toContain('Guest');
    const winOpts = [...(screen.getByLabelText('split-dest-0') as HTMLSelectElement).options].map((o) => o.textContent);
    expect(winOpts).toEqual(['Guest', 'Company · Acme Ltd']);
  });

  it('cancel settlement is not offered on an in-house stay that only has an advance', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_adv',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'captured',
          capturedAmountMinor: 5000,
          refundedAmountMinor: 0,
          tenderType: 'CASH',
          gatewayReference: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-advanced')).toBeTruthy());
    expect(screen.queryByTestId('cancel-settlement')).toBeNull();
  });

  it('split N>20 disabled / refused client-side', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByLabelText('split-part-count')).toBeTruthy());

    const countSelect = screen.getByLabelText('split-part-count') as HTMLSelectElement;
    expect([...countSelect.options].map((o) => o.value)).not.toContain('21');
    expect([...countSelect.options].map((o) => Number(o.value)).every((n) => n >= 2 && n <= 20)).toBe(
      true,
    );

    fireEvent.click(screen.getByLabelText('split-mode-custom'));
    for (let i = 2; i < 20; i++) {
      fireEvent.click(screen.getByTestId('split-add-part'));
    }
    expect((screen.getByTestId('split-add-part') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByLabelText(/^split-amount-/)).toHaveLength(20);
  });

  it('check-out autoCapture failed shows capture-due retry and does not infer from payments', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    checkOut.mockResolvedValue({
      classified: { class: 'live', status: 200, body: {}, retryAfterMs: null },
      body: { ok: true, autoCapture: 'failed' },
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('check-out')).toBeTruthy());
    expect(screen.queryByTestId('capture-due')).toBeNull();
    screen.getByTestId('check-out').click();
    await waitFor(() =>
      expect(screen.getByTestId('folio-message').textContent).toMatch(/auto-capture failed/i),
    );
    expect(screen.getByTestId('capture-due')).toBeTruthy();
    expect(getFolioPayments.mock.calls.length).toBeGreaterThan(0);
    const paymentsCallsAfterCheckout = getFolioPayments.mock.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(getFolioPayments.mock.calls.length).toBe(paymentsCallsAfterCheckout);
  });

  it('12–14: print-reg-card enabled with resolved guest; card omits balance', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 424242,
      lines: [],
    });
    getReservation.mockResolvedValue({
      ...liveReservation,
      adults: 2,
      children: 1,
      ratePlanId: 'rp_bar',
    });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    postGuestsBatch.mockResolvedValue({
      ok: true,
      guests: {},
      states: { g1: { kind: 'resolved', displayName: 'Ada Lovelace' } },
    });

    renderFolio();
    await waitFor(() =>
      expect((screen.getByTestId('print-reg-card') as HTMLButtonElement).disabled).toBe(false),
    );
    const card = screen.getByTestId('reg-card');
    expect(card.textContent).toMatch(/res_1/);
    expect(card.textContent).toMatch(/Ada Lovelace/);
    expect(screen.getByTestId('guest-profile-link').getAttribute('href')).toBe('/guests/g1');
    expect(card.textContent).toMatch(/8 Aug 2026/);
    expect(card.textContent).toMatch(/10 Aug 2026/);
    expect(card.textContent).toMatch(/2 adults · 1 child/);
    // R2.4: the folio card names the room type and rate plan (it used to print "unavailable").
    await waitFor(() => expect(card.textContent).toMatch(/King Room/));
    await waitFor(() => expect(card.textContent).toMatch(/Best Available Rate/));
    expect(card.textContent).not.toMatch(/unavailable/i);
    expect(card.textContent).toMatch(/Not assigned/);
    expect(screen.getByTestId('reg-card-signature').textContent).toMatch(/Guest signature/);
    expect(card.textContent).not.toMatch(/424242/);
    expect(card.textContent).not.toMatch(/balanceMinor/);
    fireEvent.click(screen.getByTestId('print-reg-card'));
    expect(print).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('13: print disabled on fail_closed reservation; window.print not called', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockRejectedValue(
      new ClassifiedError({
        class: 'fail_closed',
        status: 503,
        body: { degraded: 'FAIL_CLOSED' },
        retryAfterMs: null,
      }),
    );
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('print-reg-card')).toBeTruthy());
    expect((screen.getByTestId('print-reg-card') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('print-reg-card'));
    expect(print).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Registration card is unavailable while the property is unreachable/i),
    ).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it('15: editor payload omits noPost; toggle-no-post stays { noPost } only', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
      noPost: false,
    });
    getReservation.mockResolvedValue({
      ...liveReservation,
      frontOfficeComment: '',
      vipFlag: false,
      dndFlag: false,
    });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('front-office-save')).toBeTruthy());
    fireEvent.change(screen.getByTestId('front-office-comment'), {
      target: { value: 'Late arrival' },
    });
    fireEvent.click(screen.getByTestId('vip-flag'));
    fireEvent.click(screen.getByTestId('dnd-flag'));
    fireEvent.click(screen.getByTestId('front-office-save'));
    await waitFor(() => expect(updateFrontOffice).toHaveBeenCalled());
    const editorExtra = updateFrontOffice.mock.calls[0]![3] as Record<string, unknown>;
    expect(editorExtra).toEqual({
      frontOfficeComment: 'Late arrival',
      vipFlag: true,
      dndFlag: true,
      sourceCode: null,
      marketSegmentCode: null,
    });
    expect('noPost' in editorExtra).toBe(false);

    updateFrontOffice.mockClear();
    fireEvent.click(screen.getByTestId('toggle-no-post'));
    await waitFor(() => expect(updateFrontOffice).toHaveBeenCalled());
    const noPostExtra = updateFrontOffice.mock.calls[0]![3] as Record<string, unknown>;
    expect(noPostExtra).toEqual({ noPost: true });
  });

  it('a queued no-post toggle is attention copy, not set or cleared', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
      noPost: false,
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    updateFrontOffice.mockResolvedValue({
      classified: { class: 'provisional', status: 202, body: {}, retryAfterMs: null },
      body: {},
    });
    renderFolio();
    fireEvent.click(await screen.findByTestId('toggle-no-post'));
    const alert = await screen.findByTestId('folio-message');
    expect(alert.className).toContain('ui-alert--attention');
    expect(alert.textContent).toMatch(/queued/i);
    expect(alert.textContent).not.toMatch(/No-post set/);
    expect(alert.textContent).not.toMatch(/cleared/);
  });

  it('15b: comment over 2000 disables save', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('front-office-save')).toBeTruthy());
    fireEvent.change(screen.getByTestId('front-office-comment'), {
      target: { value: 'x'.repeat(2001) },
    });
    expect((screen.getByTestId('front-office-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('40: foreign line shows line-fx; identity line does not', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 11000,
      ledgerCurrency: 'USD',
      lines: [
        {
          ...miscLine,
          folioLineId: 'eur_room',
          amountMinor: 10000,
          ledgerAmountMinor: 11000,
          txnCurrency: 'EUR',
          fxRate: '1.10',
        },
        miscLine,
      ],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('line-fx')).toBeTruthy());
    expect(screen.getByTestId('line-fx').textContent).toMatch(/EUR/);
    expect(screen.getAllByTestId('line-fx')).toHaveLength(1);
  });

  it('41: authorize select lists USD + EUR and submit sends currency', async () => {
    listFxRates.mockResolvedValue({
      ledgerCurrency: 'USD',
      rates: [
        {
          quoteId: 'q1',
          fromCurrency: 'EUR',
          toCurrency: 'USD',
          rate: '1.10',
          effectiveFrom: 1,
          effectiveTo: null,
          createdAt: 1,
          createdBy: null,
        },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      ledgerCurrency: 'USD',
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    authorizePayment.mockResolvedValue({ ok: true });
    renderFolio();
    openFxRatesEditor();
    await waitFor(() => expect(listFxRates).toHaveBeenCalled());
    await waitFor(() => {
      const select = screen.getByTestId('authorize-currency') as HTMLSelectElement;
      expect([...select.options].map((o) => o.value)).toEqual(expect.arrayContaining(['USD', 'EUR']));
    });
    const select = screen.getByTestId('authorize-currency') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'EUR' } });
    fillAuthAmount();
    await act(async () => {
      invokeReactClick(screen.getByTestId('authorize-card'));
      await Promise.resolve();
    });
    expect(authorizePayment).toHaveBeenCalledWith(
      'prop_demo',
      'res_1',
      expect.objectContaining({ currency: 'EUR' }),
      expect.any(String),
    );
  });

  it('41b: Advanced cash-currency is forwarded on AdvancePayments cash/UPI', async () => {
    listFxRates.mockResolvedValue({
      ledgerCurrency: 'USD',
      rates: [
        {
          quoteId: 'q1',
          fromCurrency: 'EUR',
          toCurrency: 'USD',
          rate: '1.10',
          effectiveFrom: 1,
          effectiveTo: null,
          createdAt: 1,
          createdBy: null,
        },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      ledgerCurrency: 'USD',
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    recordCashPayment.mockResolvedValue({ ok: true });
    recordUpiPayment.mockResolvedValue({ ok: true });
    renderFolio();
    openFxRatesEditor();
    await waitFor(() => expect(listFxRates).toHaveBeenCalled());
    await waitFor(() => {
      const select = screen.getByTestId('cash-currency') as HTMLSelectElement;
      expect([...select.options].map((o) => o.value)).toEqual(expect.arrayContaining(['USD', 'EUR']));
    });
    fireEvent.change(screen.getByTestId('cash-currency'), { target: { value: 'EUR' } });
    await waitFor(() => {
      fillCashAmount('1.00');
      expect((screen.getByTestId('record-cash') as HTMLButtonElement).disabled).toBe(false);
    });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-cash'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordCashPayment).toHaveBeenCalled());
    expect(recordCashPayment).toHaveBeenCalledWith(
      'prop_demo',
      'res_1',
      expect.objectContaining({ currency: 'EUR', amountMinor: 100 }),
      expect.any(String),
    );

    fireEvent.click(screen.getByTestId('advance-add-row'));
    fireEvent.change(screen.getByTestId('payment-tender-1'), { target: { value: 'UPI' } });
    fireEvent.change(screen.getByLabelText('Amount, payment 2'), { target: { value: '2.00' } });
    fireEvent.change(screen.getByTestId('upi-reference-1'), { target: { value: 'UTR999999' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('record-upi'));
      await Promise.resolve();
    });
    await waitFor(() => expect(recordUpiPayment).toHaveBeenCalled());
    expect(recordUpiPayment).toHaveBeenCalledWith(
      'prop_demo',
      'res_1',
      expect.objectContaining({ currency: 'EUR', amountMinor: 200, reference: 'UTR999999' }),
      expect.any(String),
    );
  });

  it('42: chargeback and FX controls hide without folio:adjust / settings:configure', async () => {
    getMe.mockResolvedValue(staffMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      ledgerCurrency: 'USD',
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => {
      expect(screen.queryByTestId('chargeback-form')).toBeNull();
      expect(screen.queryByTestId('fx-adjustment-form')).toBeNull();
      expect(screen.queryByTestId('fx-rates-editor')).toBeNull();
    });
  });

  it('43: balanceAtRisk chip when the folio read says true', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 100,
      ledgerCurrency: 'USD',
      balanceAtRisk: true,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('balance-at-risk')).toBeTruthy());
  });

  it('first paint is a bill: guest, dates, room code, balance, lines, post, card, cash', async () => {
    listRooms.mockResolvedValue({
      ok: true,
      rooms: [
        {
          roomId: 'rm_101',
          code: '101',
          roomTypeId: 'rt',
          status: 'clean',
          floor: '1',
          createdAt: 1,
          updatedAt: 1,
          oooRanges: [],
        },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue({ ...liveReservation, roomId: 'rm_101' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    postGuestsBatch.mockResolvedValue({
      ok: true,
      guests: {},
      states: { g1: { kind: 'resolved', displayName: 'Ada Lovelace' } },
    });

    renderFolio();
    await waitFor(() => {
      expect(screen.getByTestId('guest-profile-link').textContent).toMatch(/Ada Lovelace/);
      expect(document.body.textContent).toMatch(/Room 101/);
    });
    expect(document.body.textContent).toMatch(/8 Aug 2026/);
    expect(document.body.textContent).toMatch(/10 Aug 2026/);
    expect(document.body.textContent).toMatch(/Room 101/);
    expect(document.body.textContent).not.toMatch(/rm_101/);
    expect(screen.getByTestId('folio-balance')).toBeTruthy();
    expect(screen.getByTestId('folio-lines').textContent).toMatch(/MISC/);
    expect(screen.getByTestId('folio-lines').textContent).toMatch(/50\.00/);
    expect(screen.queryByText(/paymentId/i)).toBeNull();
    expect(screen.getByTestId('add-charge')).toBeTruthy();
    expect(screen.getByTestId('authorize-card')).toBeTruthy();
    expect(screen.getByTestId('record-cash')).toBeTruthy();
    expect(advanced().open).toBe(false);
  });

  it('Advanced descendants stay collapsed: COMPANY, split, chargeback, FX, queued', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-advanced')).toBeTruthy());
    expect(advanced().open).toBe(false);
    expect(advanced().querySelector('[data-testid="open-company-window"]')).toBeTruthy();
    expect(advanced().querySelector('[data-testid="split-charge"]')).toBeTruthy();
    expect(advanced().querySelector('[data-testid="chargeback-form"]')).toBeTruthy();
    expect(advanced().querySelector('[data-testid="fx-rates-editor"]')).toBeTruthy();
    expect(advanced().textContent).toMatch(/Queued this reservation/);
  });

  it('Advanced expanded: company folio copy and queued lines without wire ids', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [
        {
          folioWindowId: 'res_1:GUEST',
          kind: 'GUEST',
          status: 'OPEN',
          billedParty: null,
          closedAt: null,
          balanceMinor: 5000,
        },
      ],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    queuedStore.entries = [
      {
        commandId: 'folio.add_line',
        idempotencyKey: 'idem-res-1',
        issuedAt: '2026-08-14T12:00:00Z',
        businessDate: '2026-08-14',
        reservationId: 'res_1',
      },
      {
        commandId: 'folio.add_line',
        idempotencyKey: 'idem-other',
        issuedAt: '2026-08-13T12:00:00Z',
        businessDate: '2026-08-13',
        reservationId: 'res_other',
      },
    ];
    openFolioWindowMock.mockRejectedValue(
      new ClassifiedError({
        class: 'client_error',
        status: 400,
        body: { error: 'bad' },
        retryAfterMs: null,
      }),
    );

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-advanced')).toBeTruthy());
    openAdvanced();
    await waitFor(() =>
      expect(screen.getByTestId('company-account-picker')).toBeTruthy(),
    );
    expect(screen.queryByPlaceholderText(/billed party/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Open company folio' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open COMPANY' })).toBeNull();

    await act(async () => {
      invokeReactClick(screen.getByTestId('open-company-window'));
    });
    await waitFor(() => expect(screen.getByTestId('folio-message')).toBeTruthy());
    expect(screen.getByTestId('folio-message').textContent).not.toMatch(/COMPANY/);
    expect(screen.getByTestId('folio-message').textContent).toMatch(/Open company folio failed/i);

    expect(advanced().textContent).toMatch(/Folio charge · 14 Aug 2026/);
    expect(advanced().textContent).toMatch(/Folio charge · 13 Aug 2026/);
    expect(advanced().textContent).not.toMatch(/res_other/);
    expect(advanced().textContent).not.toMatch(/untagged/);
  });

  it('tenders show Card/Cash amounts and hide payment ids', async () => {
    getMe.mockResolvedValue(staffMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_auth',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'authorized',
          purpose: 'STAY',
          tenderType: 'CARD',
          gatewayReference: 'sim_pay_auth',
          capturedAmountMinor: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          paymentId: 'pay_auth_token',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'authorized',
          purpose: 'STAY',
          tenderType: 'CARD',
          cardBrand: 'visa',
          cardLast4: '4242',
          gatewayReference: 'sim_pay_auth_token',
          capturedAmountMinor: 0,
          createdAt: 1.5,
          updatedAt: 1.5,
        },
        {
          paymentId: 'pay_token',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'captured',
          purpose: 'STAY',
          tenderType: 'CARD',
          cardBrand: 'visa',
          cardLast4: '4242',
          gatewayReference: 'sim_pay_token',
          capturedAmountMinor: 5000,
          createdAt: 2,
          updatedAt: 2,
        },
        {
          paymentId: 'pay_cap',
          reservationId: 'res_1',
          amountMinor: 2000,
          currency: 'USD',
          status: 'captured',
          purpose: 'STAY',
          gatewayReference: 'gw2',
          capturedAmountMinor: 2000,
          createdAt: 3,
          updatedAt: 3,
        },
        {
          paymentId: 'pay_cash',
          reservationId: 'res_1',
          amountMinor: 1500,
          currency: 'USD',
          status: 'captured',
          purpose: 'STAY',
          tenderType: 'CASH',
          gatewayReference: null,
          capturedAmountMinor: 1500,
          createdAt: 4,
          updatedAt: 4,
        },
        {
          paymentId: 'pay_no_brand',
          reservationId: 'res_1',
          amountMinor: 3000,
          currency: 'USD',
          status: 'captured',
          purpose: 'STAY',
          tenderType: 'CARD',
          cardLast4: '9999',
          cardBrand: null,
          gatewayReference: 'sim_pay_no_brand',
          capturedAmountMinor: 3000,
          createdAt: 5,
          updatedAt: 5,
        },
      ],
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('void-payment-pay_auth')).toBeTruthy());
    const authRow = screen.getByTestId('void-payment-pay_auth').closest('tr')!;
    expect(authRow.textContent).toMatch(/Card/);
    expect(authRow.textContent).toMatch(/50\.00/);
    expect(authRow.textContent).not.toMatch(/4242/);
    expect(authRow.textContent).not.toMatch(/••••/);
    expect(authRow.textContent).not.toMatch(/pay_auth/);
    expect(authRow.textContent).not.toMatch(/sim_/);
    const authTokenRow = screen.getByTestId('void-payment-pay_auth_token').closest('tr')!;
    expect(authTokenRow.textContent).toMatch(/Visa/);
    expect(authTokenRow.textContent).toMatch(/••••/);
    expect(authTokenRow.textContent).toMatch(/4242/);
    expect(authTokenRow.textContent).toMatch(/50\.00/);
    expect(authTokenRow.textContent).not.toMatch(/pay_auth_token/);
    expect(authTokenRow.textContent).not.toMatch(/sim_/);
    const tokenRow = [...document.querySelectorAll('tr')].find(
      (row) =>
        /Visa/.test(row.textContent ?? '') &&
        /4242/.test(row.textContent ?? '') &&
        /••••/.test(row.textContent ?? '') &&
        /50\.00/.test(row.textContent ?? ''),
    );
    expect(tokenRow).toBeTruthy();
    expect(tokenRow!.textContent).not.toMatch(/simulate/i);
    expect(tokenRow!.textContent).not.toMatch(/sim_/);
    expect(tokenRow!.textContent).not.toMatch(/pay_token/);
    const noBrandRow = [...document.querySelectorAll('tr')].find(
      (row) => /Card •••• 9999/.test(row.textContent ?? ''),
    );
    expect(noBrandRow).toBeTruthy();
    const cashRow = [...document.querySelectorAll('tr')].find(
      (row) => /Cash/.test(row.textContent ?? '') && /15\.00/.test(row.textContent ?? ''),
    );
    expect(cashRow).toBeTruthy();
    expect(cashRow!.textContent).not.toMatch(/4242/);
    expect(cashRow!.textContent).not.toMatch(/••••/);
    expect(cashRow!.textContent).not.toMatch(/pay_cash/);
    const firstPaintHeadings = [...document.querySelectorAll('h2')]
      .filter((h) => !h.closest('[data-testid="folio-advanced"]'))
      .map((h) => h.textContent ?? '');
    expect(firstPaintHeadings).not.toContain('Holds');
    expect(firstPaintHeadings).not.toContain('Captured');
    expect(firstPaintHeadings.some((t) => /Tenders|Payments/.test(t))).toBe(true);
  });

  it('case 7: unknown payment row visible with Mark authorized and Mark declined buttons', async () => {
    getMe.mockResolvedValue(staffMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 5000,
      balanceAtRisk: true,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_unknown',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'unknown',
          purpose: 'STAY',
          tenderType: 'CARD',
          gatewayReference: null,
          capturedAmountMinor: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    renderFolio();
    const markAuthorized = await screen.findByRole('button', { name: 'Mark authorized' });
    const unknownRow = markAuthorized.closest('tr')!;
    expect(unknownRow.textContent).toMatch(/Card/);
    expect(unknownRow.textContent).toMatch(/50\.00/);
    expect(screen.getByRole('button', { name: 'Mark declined' })).toBeTruthy();
    fireEvent.click(markAuthorized);
    await waitFor(() =>
      expect(reconcilePayment).toHaveBeenCalledWith(
        'prop_demo',
        'pay_unknown',
        { outcome: 'authorized' },
        expect.stringMatching(/^reconcile:pay_unknown:/),
      ),
    );
  });

  it('Lock 12 SPA 1: generate button visible on checked-out folio', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });

    renderFolio();
    expect(await screen.findByTestId('invoice-generate')).toBeTruthy();
  });

  it('invoice view shows title, number, date, and footer from snapshot', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_1' },
      classified: { class: 'live' },
    });
    const fmt = propertyFormat({ timeZone: 'UTC', currency: 'INR' });
    const formattedDate = formatDate('2026-04-01', fmt);
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_1',
        snapshot: {
          invoiceNumber: 'INV-26-27/00001',
          invoiceDate: '2026-04-01',
          presentation: { title: 'Tax invoice', footer: 'GSTIN on file', showTaxfee: true },
          totals: { chargesMinor: 10000, balanceMinor: 0 },
          lines: [{ chargeName: 'Room', amountMinor: 10000 }],
        },
      },
      classified: { class: 'live' },
    });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    const card = await screen.findByTestId('invoice-view');
    const text = card.textContent ?? '';
    expect(text).toContain('Tax invoice');
    expect(text).toContain('INV-26-27/00001');
    expect(text).toContain(formattedDate);
    expect(text).toContain('GSTIN on file');
  });

  it('Lock 12 SPA 2: click generate opens invoice view with snapshot totals', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_1' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_1',
        snapshot: {
          totals: { chargesMinor: 10000, balanceMinor: 0 },
          lines: [{ chargeName: 'Room', amountMinor: 10000 }],
        },
        presentation: { showTaxfee: true },
      },
      classified: { class: 'live' },
    });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() =>
      expect(screen.getByTestId('invoice-view').textContent).toContain('₹100.00'),
    );
  });

  it('reload: an invoice that already exists shows and Generate is disabled', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    listedInvoices = [
      {
        invoiceId: 'inv_old',
        invoiceNumber: 'INV-OLD',
        folioWindowId: 'res_1:GUEST',
        generatedAt: 1,
        voidedAt: 5,
      },
      {
        invoiceId: 'inv_new',
        invoiceNumber: 'INV-NEW',
        folioWindowId: 'res_1:GUEST',
        generatedAt: 2,
        voidedAt: null,
      },
      {
        invoiceId: 'inv_company',
        invoiceNumber: 'INV-CO',
        folioWindowId: 'res_1:COMPANY:1',
        generatedAt: 3,
        voidedAt: null,
      },
    ];
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_new',
        snapshot: { totals: { chargesMinor: 10000, balanceMinor: 0 }, lines: [] },
      },
      classified: { class: 'live' },
    });

    renderFolio();
    await waitFor(() => expect(screen.getByTestId('invoice-view')).toBeTruthy());
    expect(getReservationInvoices).toHaveBeenCalledWith('prop_demo', 'res_1');
    expect(getInvoice).toHaveBeenCalledWith('prop_demo', 'inv_new');
    expect(getInvoice).not.toHaveBeenCalledWith('prop_demo', 'inv_old');
    expect(getInvoice).not.toHaveBeenCalledWith('prop_demo', 'inv_company');
    expect(screen.queryByTestId('invoice-generate')).toBeNull();
    expect(generateInvoice).not.toHaveBeenCalled();
  });

  it('only voided invoices on the list: Generate is offered again', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    listedInvoices = [
      {
        invoiceId: 'inv_old',
        invoiceNumber: 'INV-OLD',
        folioWindowId: 'res_1:GUEST',
        generatedAt: 1,
        voidedAt: 5,
      },
    ];
    renderFolio();
    expect(await screen.findByTestId('invoice-generate')).toBeTruthy();
    expect(screen.queryByTestId('invoice-view')).toBeNull();
    expect(getInvoice).not.toHaveBeenCalled();
  });

  it('Generate is not offered until the invoice list has loaded', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    getReservationInvoices.mockImplementation(() => new Promise(() => {}));
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-balance')).toBeTruthy());
    expect(screen.queryByTestId('invoice-generate')).toBeNull();
  });

  it('generate and void invalidate the reservation-invoices key', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_k' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: { invoiceId: 'inv_k', snapshot: { totals: { balanceMinor: 0 }, lines: [] } },
      classified: { class: 'live' },
    });
    voidInvoice.mockResolvedValue({ ok: true });
    const key = JSON.stringify({ queryKey: ['reservation-invoices', 'prop_demo', 'res_1'] });

    const { invalidateSpy } = renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.getByTestId('invoice-void')).toBeTruthy());
    expect(invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]))).toContain(key);

    invalidateSpy.mockClear();
    fireEvent.click(screen.getByTestId('invoice-void'));
    fireEvent.change(screen.getByTestId('invoice-void-reason'), { target: { value: 'Oops' } });
    fireEvent.click(screen.getByTestId('invoice-void-confirm'));
    await waitFor(() => expect(voidInvoice).toHaveBeenCalled());
    await waitFor(() =>
      expect(invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]))).toContain(key),
    );
    await waitFor(() => expect(screen.queryByTestId('invoice-view')).toBeNull());
    expect(await screen.findByTestId('invoice-generate')).toBeTruthy();
  });

  it('checkout auto-generate invalidates the reservation-invoices key', async () => {
    getMe.mockResolvedValue(ownerMe);
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [{ key: 'pms.invoice.gen_mode', value: 'Automatically' }],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_co' },
      classified: { class: 'live' },
    });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    const key = JSON.stringify({ queryKey: ['reservation-invoices', 'prop_demo', 'res_1'] });

    const { invalidateSpy } = renderFolio();
    await waitFor(() => expect(screen.getByTestId('check-out')).toBeTruthy());
    screen.getByTestId('check-out').click();
    await waitFor(() => expect(generateInvoice).toHaveBeenCalled());
    expect(generateInvoice.mock.calls[0]?.[1]).toMatchObject({ generatedBy: 'checkout' });
    await waitFor(() =>
      expect(invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]))).toContain(key),
    );
  });

  it('a 409 invoice_already_exists race opens the existing invoice with a clear message', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: false, error: 'invoice_already_exists', invoiceId: 'inv_race' },
      classified: { class: 'live', status: 409 },
    });
    getInvoice.mockResolvedValue({
      body: { invoiceId: 'inv_race', snapshot: { totals: { balanceMinor: 0 }, lines: [] } },
      classified: { class: 'live' },
    });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.getByTestId('invoice-view')).toBeTruthy());
    expect(getInvoice).toHaveBeenCalledWith('prop_demo', 'inv_race');
    expect(screen.getByTestId('folio-message').textContent).toBe(
      classifiedUserMessage(
        {
          class: 'live',
          status: 409,
          body: { ok: false, error: 'invoice_already_exists', invoiceId: 'inv_race' },
        } as never,
        { fallback: 'x' },
      ),
    );
    expect(screen.getByTestId('folio-message').textContent).toMatch(/already has an invoice/i);
  });

  it('Lock 12 SPA 3: active invoice hides generate button', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: false, error: 'invoice_already_exists', invoiceId: 'inv_1' },
      classified: { class: 'live', status: 409 },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_1',
        snapshot: { totals: { balanceMinor: 0 }, lines: [] },
      },
      classified: { class: 'live' },
    });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.queryByTestId('invoice-generate')).toBeNull());
  });

  it('happy path copy has no unattributed sentence or simulate', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: null,
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('folio-balance')).toBeTruthy());
    expect(screen.queryByText(/unattributed until close discloses the count/i)).toBeNull();
    expect(screen.queryByText(/simulate/i)).toBeNull();
  });

  it('city ledger picker: company window uses account autocomplete', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 5000,
      lines: [miscLine],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    fetchCityLedgerAccounts.mockResolvedValue({
      body: { accounts: [{ accountId: 'a1', name: 'Acme Corp', status: 'active' }] },
      classified: { class: 'live' },
    });
    openFolioWindowMock.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });

    renderFolio();
    openAdvanced();
    await waitFor(() =>
      expect(screen.getByTestId('company-account-picker').tagName).toBe('SELECT'),
    );
    const picker = screen.getByTestId('company-account-picker');
    expect(screen.getByRole('option', { name: 'Acme Corp (active)' })).toBeTruthy();
    expect(screen.queryByPlaceholderText('Company or agency name')).toBeNull();

    fireEvent.change(picker, { target: { value: 'Acme Corp' } });
    await act(async () => {
      invokeReactClick(screen.getByTestId('open-company-window'));
    });
    await waitFor(() =>
      expect(openFolioWindowMock).toHaveBeenCalledWith(
        'prop_demo',
        'res_1',
        { kind: 'COMPANY', billedParty: 'Acme Corp' },
        expect.any(String),
      ),
    );
  });

  it('labels a DAMAGE hold and releases it through void', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_dmg',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'INR',
          status: 'authorized',
          purpose: 'DAMAGE',
          gatewayReference: 'gw',
          capturedAmountMinor: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    voidPayment.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('release-payment-pay_dmg')).toBeTruthy());
    expect(screen.getAllByText('Damage deposit').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('release-payment-pay_dmg'));
    expect(screen.getByText('Release the damage deposit hold?')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() =>
      expect(voidPayment).toHaveBeenCalledWith('prop_demo', 'pay_dmg', expect.any(String)),
    );
  });

  it('forfeit posts DAMAGE then captures, and a failed capture retries capture only', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_dmg',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'INR',
          status: 'authorized',
          purpose: 'DAMAGE',
          gatewayReference: 'gw',
          capturedAmountMinor: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    addFolioLine.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    capturePayment.mockRejectedValue(
      new ClassifiedError({
        class: 'server_error',
        status: 500,
        body: { error: 'psp_unavailable' },
        retryAfterMs: null,
      }),
    );
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('forfeit-payment-pay_dmg')).toBeTruthy());
    fireEvent.click(screen.getByTestId('forfeit-payment-pay_dmg'));
    fireEvent.click(screen.getByTestId('forfeit-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('forfeit-note').textContent).toMatch(
        /damage charge was posted, but capturing the hold failed/i,
      ),
    );
    expect(addFolioLine).toHaveBeenCalledTimes(1);
    expect(addFolioLine).toHaveBeenCalledWith(
      'prop_demo',
      'res_1',
      { chargeCode: 'DAMAGE', amountMinor: 5000 },
      'damage-forfeit:pay_dmg:5000:line',
    );
    expect(capturePayment).toHaveBeenCalledTimes(1);
    expect(capturePayment).toHaveBeenCalledWith(
      'prop_demo',
      'pay_dmg',
      { amountMinor: 5000 },
      'damage-forfeit:pay_dmg:5000:capture',
    );
    fireEvent.click(screen.getByTestId('forfeit-submit'));
    await waitFor(() => expect(capturePayment).toHaveBeenCalledTimes(2));
    expect(addFolioLine).toHaveBeenCalledTimes(1);
    expect(capturePayment).toHaveBeenLastCalledWith(
      'prop_demo',
      'pay_dmg',
      { amountMinor: 5000 },
      'damage-forfeit:pay_dmg:5000:capture',
    );
  });

  it('a queued damage post stops before capture and is not called posted', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_dmg',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'INR',
          status: 'authorized',
          purpose: 'DAMAGE',
          gatewayReference: 'gw',
          capturedAmountMinor: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    addFolioLine.mockResolvedValue({
      classified: { class: 'provisional', status: 202, body: {}, retryAfterMs: null },
      body: {},
    });
    renderFolio();
    fireEvent.click(await screen.findByTestId('forfeit-payment-pay_dmg'));
    fireEvent.click(screen.getByTestId('forfeit-submit'));
    const alert = await screen.findByTestId('folio-message');
    expect(alert.className).toContain('ui-alert--attention');
    expect(alert.textContent).toMatch(/queued/i);
    expect(alert.textContent).not.toMatch(/posted/i);
    expect(capturePayment).not.toHaveBeenCalled();
  });

  it('R3.2: recurring card adds the exact body and cancel confirms first', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    businessDateMock('2026-08-08');
    listProducts.mockResolvedValue({
      ok: true,
      categories: [{ categoryId: 'cat_fb', name: 'Food', sortOrder: 0, status: 'active' }],
      items: [
        {
          productId: 'prod_breakfast',
          categoryId: 'cat_fb',
          sku: null,
          name: 'Breakfast',
          chargeCode: 'FB',
          defaultAmountMinor: 1500,
          status: 'active',
          taxGroup: null,
          postable: true,
        },
      ],
    });
    listRecurringCharges.mockResolvedValue({
      ok: true,
      charges: [
        {
          recurringChargeId: 'rc_breakfast',
          reservationId: 'res_1',
          pattern: 'NIGHTLY',
          productId: 'prod_breakfast',
          chargeCode: 'FB',
          description: 'Breakfast',
          unitAmountMinor: 1500,
          quantity: 2,
          startDate: '2026-08-08',
          endDate: null,
          status: 'active',
          createdAt: 1,
          createdBy: 'user_owner',
          cancelledAt: null,
          cancelledBy: null,
        },
      ],
    });

    const { invalidateSpy } = renderFolio();
    expect(await screen.findByTestId('recurring-charges-card')).toBeTruthy();
    expect(await screen.findByText('Breakfast')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(await screen.findByRole('option', { name: 'Breakfast' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('recurring-product'), { target: { value: 'prod_breakfast' } });
    fireEvent.change(screen.getByLabelText('recurring-quantity'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('recurring-add'));

    await waitFor(() => expect(scheduleRecurringCharge).toHaveBeenCalled());
    expect(scheduleRecurringCharge).toHaveBeenCalledWith(
      'prop_demo',
      'res_1',
      {
        recurringChargeId: expect.stringMatching(/^rc_[0-9a-f-]+$/),
        productId: 'prod_breakfast',
        quantity: 2,
        startDate: '2026-08-08',
        endDate: null,
        pattern: 'NIGHTLY',
        daysMask: null,
        dates: null,
      },
      expect.stringMatching(/^recurring-add:/),
    );
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((call) => JSON.stringify(call[0]));
      expect(keys).toContain(
        JSON.stringify({ queryKey: ['recurring-charges', 'prop_demo', 'res_1'] }),
      );
      expect(keys).toContain(JSON.stringify({ queryKey: ['folio', 'prop_demo', 'res_1'] }));
    });

    expect(cancelRecurringCharge).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('recurring-cancel-rc_breakfast'));
    expect(cancelRecurringCharge).not.toHaveBeenCalled();
    expect(screen.getByText('Cancel recurring charge?')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() =>
      expect(cancelRecurringCharge).toHaveBeenCalledWith(
        'prop_demo',
        'res_1',
        'rc_breakfast',
        'recurring-cancel:rc_breakfast',
      ),
    );
  });

  it('R4.13: recurring card submits Weekends pattern and invalidates recurring-charges key', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    businessDateMock('2026-08-08');
    listProducts.mockResolvedValue({
      ok: true,
      categories: [{ categoryId: 'cat_fb', name: 'Food', sortOrder: 0, status: 'active' }],
      items: [
        {
          productId: 'prod_breakfast',
          categoryId: 'cat_fb',
          sku: null,
          name: 'Breakfast',
          chargeCode: 'FB',
          defaultAmountMinor: 1500,
          status: 'active',
          taxGroup: null,
          postable: true,
        },
      ],
    });
    listRecurringCharges.mockResolvedValue({ ok: true, charges: [] });

    const { invalidateSpy } = renderFolio();
    expect(await screen.findByTestId('recurring-charges-card')).toBeTruthy();
    expect(await screen.findByRole('option', { name: 'Breakfast' })).toBeTruthy();
    fireEvent.change(screen.getByTestId('recurring-product'), {
      target: { value: 'prod_breakfast' },
    });
    fireEvent.change(screen.getByTestId('recurring-when'), { target: { value: 'weekends' } });
    fireEvent.click(screen.getByTestId('recurring-add'));

    await waitFor(() => expect(scheduleRecurringCharge).toHaveBeenCalled());
    expect(scheduleRecurringCharge).toHaveBeenCalledWith(
      'prop_demo',
      'res_1',
      expect.objectContaining({
        productId: 'prod_breakfast',
        pattern: 'DAYS_OF_WEEK',
        daysMask: 0b0110000,
        dates: null,
      }),
      expect.stringMatching(/^recurring-add:/),
    );
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((call) => JSON.stringify(call[0]));
      expect(keys).toContain(
        JSON.stringify({ queryKey: ['recurring-charges', 'prop_demo', 'res_1'] }),
      );
    });
  });

  it('R3.2: recurring card is hidden without folio:read and read-only after checkout', async () => {
    getMe.mockResolvedValue({
      ...ownerMe,
      permissions: ['reservations:read'],
    });
    getFolio.mockResolvedValue({ ok: true, window: null, balanceMinor: 0, lines: [] });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    const view = renderFolio();
    await waitFor(() => expect(screen.queryByTestId('recurring-charges-card')).toBeNull());
    view.client.clear();
    cleanup();

    getMe.mockResolvedValue(ownerMe);
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    listRecurringCharges.mockResolvedValue({
      ok: true,
      charges: [
        {
          recurringChargeId: 'rc_breakfast',
          reservationId: 'res_1',
          pattern: 'NIGHTLY',
          productId: 'prod_breakfast',
          chargeCode: 'FB',
          description: 'Breakfast',
          unitAmountMinor: 1500,
          quantity: 1,
          startDate: '2026-08-08',
          endDate: null,
          status: 'active',
          createdAt: 1,
          createdBy: 'user_owner',
          cancelledAt: null,
          cancelledBy: null,
        },
      ],
    });
    renderFolio();
    expect(await screen.findByText('Breakfast')).toBeTruthy();
    expect(screen.queryByTestId('recurring-add')).toBeNull();
    expect(screen.queryByTestId('recurring-cancel-rc_breakfast')).toBeNull();
    businessDateMock('2026-08-12');
  });

  it('checked out success uses the settled alert', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true },
      classified: { class: 'live' },
    });
    checkOut.mockResolvedValue({
      classified: { class: 'live', status: 200, body: {}, retryAfterMs: null },
      body: { ok: true, autoCapture: 'disabled' },
    });
    renderFolio();
    fireEvent.click(await screen.findByTestId('check-out'));
    const alert = await screen.findByTestId('folio-message');
    expect(alert.textContent).toContain('Checked out.');
    expect(alert.className).toContain('ui-alert--settled');
  });

  it('invoice view lists every buyer field, place of supply, and the seller GSTIN once', async () => {
    const sellerGstin = '29AAAAA0000A1Z5';
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_buyer' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_buyer',
        snapshot: {
          schemaVersion: 2,
          seller: { gstin: sellerGstin, stateCode: '29' },
          placeOfSupplyStateCode: '29',
          buyer: {
            party: 'BUSINESS',
            legalName: 'Harbour Hotels',
            tradeName: 'Harbour',
            gstin: '27AAPFU0939F1ZV',
            address: '1 Wharf',
            city: 'Mumbai',
            state: 'Maharashtra',
            pin: '400001',
            stateCode: '27',
          },
          taxRegistrations: [
            { label: 'GSTIN', number: sellerGstin },
            { label: 'PAN', number: 'AAPFU0939F' },
          ],
          totals: { chargesMinor: 0, balanceMinor: 0 },
          lines: [],
        },
      },
      classified: { class: 'live' },
    });
    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    const card = await screen.findByTestId('invoice-view');
    const text = card.textContent ?? '';
    expect(text).toContain('Legal name Harbour Hotels');
    expect(text).toContain('Trade name Harbour');
    expect(text).toContain('GSTIN 27AAPFU0939F1ZV');
    expect(text).toContain('1 Wharf');
    expect(text).toContain('Mumbai');
    expect(text).toContain('Maharashtra');
    expect(text).toContain('PIN 400001');
    expect(text).toContain('State code 27');
    expect(text).toContain('Place of supply 29 — Karnataka');
    expect(text).toContain('PAN AAPFU0939F');
    expect(text.split(sellerGstin).length - 1).toBe(1);
    const alert = screen.getByTestId('folio-message');
    expect(alert.textContent).toContain('Invoice opened.');
    expect(alert.className).toContain('ui-alert--settled');
  });

  it('invoice view shows every individual buyer field from get_invoice_buyer', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_ind' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_ind',
        snapshot: {
          schemaVersion: 2,
          seller: { gstin: '29AAAAA0000A1Z5', stateCode: '29' },
          placeOfSupplyStateCode: '29',
          buyer: { party: 'INDIVIDUAL', buyerSnapshotId: 'snap_1' },
          taxRegistrations: [{ label: 'GSTIN', number: '29AAAAA0000A1Z5' }],
          totals: { balanceMinor: 0 },
          lines: [],
        },
      },
      classified: { class: 'live' },
    });
    getInvoiceBuyer.mockResolvedValue({
      body: {
        buyer: {
          type: 'UNREGISTERED',
          party: 'INDIVIDUAL',
          fields: {
            legalName: 'Private Person',
            tradeName: 'PP',
            address: '2 Lane',
            city: 'Pune',
            state: 'Maharashtra',
            pin: '411001',
            stateCode: '27',
          },
        },
      },
      classified: { class: 'live' },
    });
    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() =>
      expect(screen.getByTestId('invoice-buyer-individual').textContent).toContain('Legal name Private Person'),
    );
    const text = screen.getByTestId('invoice-buyer-individual').textContent ?? '';
    expect(text).toContain('Trade name PP');
    expect(text).toContain('2 Lane');
    expect(text).toContain('Pune');
    expect(text).toContain('Maharashtra');
    expect(text).toContain('PIN 411001');
    expect(text).toContain('State code 27');
    expect(getInvoiceBuyer).toHaveBeenCalledWith('prop_demo', 'inv_ind');
  });

  it('R4.23: open folio card is absent when status is not checked_in/checked_out', async () => {
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'confirmed' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(getFolio).toHaveBeenCalled());
    expect(screen.queryByTestId('open-folio-card')).toBeNull();
    expect(getFolioHold).not.toHaveBeenCalled();
  });

  it('R4.23: Place hold dialog requires reason; success settles and invalidates keys', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    const { invalidateSpy } = renderFolio();
    expect(await screen.findByTestId('open-folio-place')).toBeTruthy();
    screen.getByTestId('open-folio-place').click();
    expect(await screen.findByRole('dialog', { name: /Place open-folio hold/i })).toBeTruthy();
    expect((screen.getByTestId('open-folio-place-submit') as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(screen.getByLabelText('open-folio-place-reason'), {
      target: { value: 'Bill pending' },
    });
    expect((screen.getByTestId('open-folio-place-submit') as HTMLButtonElement).disabled).toBe(
      false,
    );
    screen.getByTestId('open-folio-place-submit').click();
    await waitFor(() => expect(placeFolioHold).toHaveBeenCalled());
    expect(placeFolioHold.mock.calls[0]![2]).toMatchObject({ reason: 'Bill pending' });
    const firstOp = placeFolioHold.mock.calls[0]![3] as string;
    await waitFor(() => {
      const alert = screen.getByTestId('folio-message');
      expect(alert.textContent).toMatch(/Open-folio hold placed/);
      expect(alert.className).toContain('ui-alert--settled');
    });
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('"folio-hold"') && k.includes('"res_1"'))).toBe(true);
      expect(
        keys.some((k) => k.includes('"open-folios"') && k.includes('"prop_demo"')),
      ).toBe(true);
      expect(keys.some((k) => k.includes('"folio"') && k.includes('"res_1"'))).toBe(true);
      expect(keys.some((k) => k.includes('"board"'))).toBe(true);
    });
    getFolioHold.mockResolvedValue({ ok: true, hold: null, history: [] });
    // reopen place after release-shaped empty: second place rotates op id
    await waitFor(() => expect(screen.getByTestId('open-folio-place')).toBeTruthy());
    screen.getByTestId('open-folio-place').click();
    fireEvent.change(await screen.findByLabelText('open-folio-place-reason'), {
      target: { value: 'Again' },
    });
    screen.getByTestId('open-folio-place-submit').click();
    await waitFor(() => expect(placeFolioHold.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(placeFolioHold.mock.calls[1]![3]).not.toBe(firstOp);
  });

  it('R4.23: active hold shows details, Extend dialog, Release destructive with reason', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolioHold.mockResolvedValue(activeHoldBody);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    const { invalidateSpy } = renderFolio();
    const card = await screen.findByTestId('open-folio-active');
    expect(card.textContent).toMatch(/Company invoice pending/);
    expect(card.textContent).not.toMatch(/hold_1/);
    expect(screen.getByTestId('open-folio-history').textContent).toMatch(/Placed/);

    screen.getByTestId('open-folio-extend').click();
    expect(await screen.findByRole('dialog', { name: /Extend open-folio hold/i })).toBeTruthy();
    expect((screen.getByTestId('open-folio-extend-submit') as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(screen.getByLabelText('open-folio-extend-reason'), {
      target: { value: 'Need more time' },
    });
    screen.getByTestId('open-folio-extend-submit').click();
    await waitFor(() => expect(extendFolioHold).toHaveBeenCalled());
    expect(extendFolioHold.mock.calls[0]![2]).toMatchObject({ reason: 'Need more time' });

    screen.getByTestId('open-folio-release').click();
    expect(await screen.findByRole('dialog', { name: /Release open-folio hold/i })).toBeTruthy();
    const releaseSubmit = screen.getByTestId('open-folio-release-submit');
    expect(releaseSubmit.className).toMatch(/destructive|ui-btn/);
    expect((releaseSubmit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('open-folio-release-reason'), {
      target: { value: 'Settled' },
    });
    releaseSubmit.click();
    await waitFor(() => expect(releaseFolioHold).toHaveBeenCalled());
    expect(releaseFolioHold.mock.calls[0]![2]).toEqual({ reason: 'Settled' });
    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(keys.some((k) => k.includes('"folio-hold"'))).toBe(true);
      expect(
        keys.some((k) => k.includes('"open-folios"') && k.includes('"prop_demo"')),
      ).toBe(true);
    });
  });

  it('R4.23: disabled config copy and Settings link when settings:configure', async () => {
    getMe.mockResolvedValue(ownerMe);
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [
        { key: 'pms.invoice.gen_mode', value: 'Manually' },
        { key: 'pms.folio.open_folio', value: openFolioConfigDisabled },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    expect(await screen.findByTestId('open-folio-disabled')).toBeTruthy();
    expect(screen.getByTestId('open-folio-disabled').textContent).toMatch(
      /Open folio is off for this property/,
    );
    expect(screen.getByRole('link', { name: /Settings → Folio/i }).getAttribute('href')).toBe(
      '/settings/property',
    );
    expect(screen.queryByTestId('open-folio-place')).toBeNull();
  });

  it('R4.23: checkout with hold labels Check out on open folio and skips override', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolioHold.mockResolvedValue(activeHoldBody);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    renderFolio();
    const btn = await screen.findByTestId('check-out');
    expect(btn.textContent).toBe('Check out on open folio');
    btn.click();
    await waitFor(() => expect(checkOut).toHaveBeenCalled());
    expect(screen.queryByRole('dialog', { name: /Depart with open balance/i })).toBeNull();
    expect(checkOut.mock.calls[0]![3]).toBeUndefined();
  });

  it('R4.23: auto invoice without pending disables checkout on open folio with balance', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolioHold.mockResolvedValue(activeHoldBody);
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [
        { key: 'pms.invoice.gen_mode', value: 'Automatically' },
        { key: 'pms.invoice.allow_pending', value: false },
        { key: 'pms.folio.open_folio', value: openFolioConfigEnabled },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    const btn = await screen.findByTestId('check-out');
    expect(btn.textContent).toBe('Check out on open folio');
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    const alert = await screen.findByTestId('checkout-invoice-config-blocked');
    expect(alert.textContent).toMatch(
      /Invoices are issued at checkout and cannot carry a balance here/,
    );
    expect(within(alert).getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe(
      '/settings/finance',
    );
    btn.click();
    expect(checkOut).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /Depart with open balance/i })).toBeNull();
  });

  it('R4.23: auto invoice with allow_pending keeps open-folio checkout enabled', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolioHold.mockResolvedValue(activeHoldBody);
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [
        { key: 'pms.invoice.gen_mode', value: 'Automatically' },
        { key: 'pms.invoice.allow_pending', value: true },
        { key: 'pms.folio.open_folio', value: openFolioConfigEnabled },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_checkout' },
      classified: { class: 'live' },
    });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    renderFolio();
    const btn = await screen.findByTestId('check-out');
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('checkout-invoice-config-blocked')).toBeNull();
    btn.click();
    await waitFor(() => expect(checkOut).toHaveBeenCalled());
  });

  it('R4.23: auto invoice without pending disables depart-with-balance override path', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolioHold.mockResolvedValue({ ok: true, hold: null, history: [] });
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [
        { key: 'pms.invoice.gen_mode', value: 'Automatically' },
        { key: 'pms.invoice.allow_pending', value: false },
        { key: 'pms.folio.open_folio', value: openFolioConfigEnabled },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 5000,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    const btn = await screen.findByTestId('check-out');
    expect(btn.textContent).toBe('Check out');
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByTestId('checkout-invoice-config-blocked')).toBeTruthy();
    btn.click();
    expect(checkOut).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /Depart with open balance/i })).toBeNull();
  });

  it('R4.23: auto invoice without pending still allows zero-balance checkout', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolioHold.mockResolvedValue(activeHoldBody);
    listDomainConfig.mockResolvedValue({
      ok: true,
      keys: [
        { key: 'pms.invoice.gen_mode', value: 'Automatically' },
        { key: 'pms.invoice.allow_pending', value: false },
        { key: 'pms.folio.open_folio', value: openFolioConfigEnabled },
      ],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue(liveReservation);
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_zero' },
      classified: { class: 'live' },
    });
    checkOut.mockResolvedValue({ classified: { class: 'live' }, body: { ok: true } });
    renderFolio();
    const btn = await screen.findByTestId('check-out');
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('checkout-invoice-config-blocked')).toBeNull();
    btn.click();
    await waitFor(() => expect(checkOut).toHaveBeenCalled());
  });

  it('R4.23: checked-out without hold disables post charge with hold copy', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => {
      expect(screen.getByTestId('post-charge-hold-copy').textContent).toBe(
        classifiedUserMessage(
          {
            class: 'client_error',
            status: 422,
            body: { error: 'checked_out_requires_hold' },
            retryAfterMs: null,
          },
          {},
        ),
      );
    });
    expect((screen.getByTestId('add-charge') as HTMLButtonElement).disabled).toBe(true);
  });

  it('R4.29: Draft bill link for checked_in with folio:read', async () => {
    getMe.mockResolvedValue(staffMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_in' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    const link = await screen.findByTestId('draft-bill');
    expect(link.getAttribute('href')).toBe('/reservations/res_1/draft-bill');
    expect(link.textContent).toMatch(/Draft bill/);
  });

  it('R4.29: Draft bill link for checked_out with folio:read', async () => {
    getMe.mockResolvedValue(staffMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'CLOSED' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    getFolioHold.mockResolvedValue(activeHoldBody);
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('draft-bill')).toBeTruthy());
  });

  it('R4.29: Draft bill hidden without folio:read or when not in-house/departed', async () => {
    getMe.mockResolvedValue({
      ...staffMe,
      permissions: ['reservations:read', 'reservations:write'],
    });
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_in' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    renderFolio();
    await waitFor(() => expect(getReservation).toHaveBeenCalled());
    expect(screen.queryByTestId('draft-bill')).toBeNull();

    cleanup();
    getMe.mockResolvedValue(staffMe);
    getReservation.mockResolvedValue({ ...liveReservation, status: 'confirmed' });
    renderFolio();
    await waitFor(() => expect(getReservation).toHaveBeenCalled());
    expect(screen.queryByTestId('draft-bill')).toBeNull();
  });

  it('void invoice hidden without folio:reverse; requires reason before send', async () => {
    const adjustOnlyMe = {
      ...ownerMe,
      permissions: ownerMe.permissions.filter((p) => p !== 'folio:reverse'),
    };
    getMe.mockResolvedValue(adjustOnlyMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({ ...liveReservation, status: 'checked_out' });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_no_reverse' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_no_reverse',
        snapshot: {
          totals: { chargesMinor: 10000, balanceMinor: 0 },
          lines: [{ chargeName: 'Room', amountMinor: 10000 }],
        },
        presentation: { showTaxfee: true },
      },
      classified: { class: 'live' },
    });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.getByTestId('invoice-view')).toBeTruthy());
    expect(screen.queryByTestId('invoice-void')).toBeNull();
    expect(screen.queryByTestId('cancel-settlement')).toBeNull();

    cleanup();
    getMe.mockResolvedValue(ownerMe);
    voidInvoice.mockResolvedValue({ ok: true });
    // A fresh render is a reload: the invoice issued above comes back from the list route.
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('invoice-void')).toBeTruthy());
    fireEvent.click(screen.getByTestId('invoice-void'));
    expect((screen.getByTestId('invoice-void-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('invoice-void-reason'), { target: { value: '   ' } });
    expect((screen.getByTestId('invoice-void-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('invoice-void-reason'), {
      target: { value: 'Duplicate bill' },
    });
    fireEvent.click(screen.getByTestId('invoice-void-confirm'));
    await waitFor(() => expect(voidInvoice).toHaveBeenCalled());
    expect(voidInvoice.mock.calls[0]?.[2]).toMatchObject({ reason: 'Duplicate bill' });
  });

  it('cancel settlement retries only failed steps with same op ids', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'OPEN' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({
      ...liveReservation,
      status: 'checked_out',
      checkedOutBusinessDate: '2026-08-12',
    });
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_cash',
          reservationId: 'res_1',
          amountMinor: 5000,
          currency: 'USD',
          status: 'captured',
          capturedAmountMinor: 5000,
          refundedAmountMinor: 0,
          tenderType: 'CASH',
          gatewayReference: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          paymentId: 'pay_card',
          reservationId: 'res_1',
          amountMinor: 3000,
          currency: 'USD',
          status: 'captured',
          capturedAmountMinor: 3000,
          refundedAmountMinor: 0,
          tenderType: 'CARD',
          gatewayReference: 'gw',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_settle' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_settle',
        snapshot: {
          totals: { chargesMinor: 8000, balanceMinor: 0 },
          lines: [{ chargeName: 'Room', amountMinor: 8000 }],
        },
        presentation: { showTaxfee: true },
      },
      classified: { class: 'live' },
    });
    voidInvoice.mockResolvedValue({ ok: true });
    refundPayment
      .mockRejectedValueOnce(
        new ClassifiedError({
          class: 'server_error',
          status: 500,
          body: { error: 'gateway_timeout' },
          retryAfterMs: null,
        }),
      )
      .mockResolvedValue({ ok: true });

    renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.getByTestId('cancel-settlement')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cancel-settlement'));
    expect(await screen.findByTestId('cancel-settlement-reason')).toBeTruthy();
    expect(
      (screen.getByTestId('cancel-settlement-pay-pay_cash') as HTMLInputElement).closest('label')
        ?.textContent,
    ).toMatch(/^Refund .+ · /);
    expect(
      (screen.getByTestId('cancel-settlement-pay-pay_cash') as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (screen.getByTestId('cancel-settlement-pay-pay_card') as HTMLInputElement).checked,
    ).toBe(false);
    fireEvent.change(screen.getByTestId('cancel-settlement-reason'), {
      target: { value: 'Guest disputed' },
    });
    fireEvent.click(screen.getByTestId('cancel-settlement-continue'));
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm'));

    await waitFor(() => expect(voidInvoice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refundPayment).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('cancel-settlement-retry')).toBeTruthy();

    const voidKey = (voidInvoice.mock.calls[0]?.[2] as { idempotencyKey?: string })?.idempotencyKey;
    const refundOpId = refundPayment.mock.calls[0]?.[3] as string;
    expect(voidKey).toMatch(/^settlement-cancel:res_1:void:/);
    expect(refundOpId).toMatch(/^settlement-cancel:res_1:refund:pay_cash:/);

    fireEvent.click(screen.getByTestId('cancel-settlement-retry'));
    await waitFor(() => expect(refundPayment).toHaveBeenCalledTimes(2));
    expect(voidInvoice).toHaveBeenCalledTimes(1);
    expect(refundPayment.mock.calls[1]?.[3]).toBe(refundOpId);
    await waitFor(() =>
      expect(screen.getByTestId('folio-message').textContent).toMatch(/Settlement cancelled/),
    );
  });

  it('undo checkout offered only when checked_out_business_date is today', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'CLOSED' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getFolioPayments.mockResolvedValue({ ok: true, payments: [] });
    getReservation.mockResolvedValue({
      ...liveReservation,
      status: 'checked_out',
      checkedOutBusinessDate: '2026-08-10',
    });
    renderFolio();
    await waitFor(() => expect(screen.getByTestId('cancel-settlement')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cancel-settlement'));
    await waitFor(() => expect(screen.getByTestId('cancel-settlement-reason')).toBeTruthy());
    expect(screen.queryByTestId('cancel-settlement-reopen')).toBeNull();

    cleanup();
    getReservation.mockResolvedValue({
      ...liveReservation,
      status: 'checked_out',
      checkedOutBusinessDate: '2026-08-12',
    });
    renderFolio();
    fireEvent.click(await screen.findByTestId('cancel-settlement'));
    expect(await screen.findByTestId('cancel-settlement-reopen')).toBeTruthy();
  });

  it('after mutations invalidates draft-bill, folio, payments, proforma, folio-hold, open-folios', async () => {
    getMe.mockResolvedValue(ownerMe);
    getFolio.mockResolvedValue({
      ok: true,
      window: { folioWindowId: 'res_1:GUEST', kind: 'GUEST', status: 'CLOSED' },
      windows: [],
      balanceMinor: 0,
      lines: [],
    });
    getReservation.mockResolvedValue({
      ...liveReservation,
      status: 'checked_out',
      checkedOutBusinessDate: '2026-08-12',
    });
    getFolioPayments.mockResolvedValue({
      ok: true,
      payments: [
        {
          paymentId: 'pay_cash2',
          reservationId: 'res_1',
          amountMinor: 2000,
          currency: 'USD',
          status: 'captured',
          capturedAmountMinor: 2000,
          refundedAmountMinor: 0,
          tenderType: 'CASH',
          gatewayReference: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    generateInvoice.mockResolvedValue({
      body: { ok: true, invoiceId: 'inv_cache' },
      classified: { class: 'live' },
    });
    getInvoice.mockResolvedValue({
      body: {
        invoiceId: 'inv_cache',
        snapshot: {
          totals: { chargesMinor: 2000, balanceMinor: 0 },
          lines: [{ chargeName: 'Room', amountMinor: 2000 }],
        },
        presentation: { showTaxfee: true },
      },
      classified: { class: 'live' },
    });
    voidInvoice.mockResolvedValue({ ok: true });
    refundPayment.mockResolvedValue({ ok: true });
    undoCheckOut.mockResolvedValue({ ok: true });

    const { invalidateSpy } = renderFolio();
    fireEvent.click(await screen.findByTestId('invoice-generate'));
    fireEvent.click(await screen.findByTestId('invoice-buyer-confirm'));
    await waitFor(() => expect(screen.getByTestId('cancel-settlement')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cancel-settlement'));
    fireEvent.change(await screen.findByTestId('cancel-settlement-reason'), {
      target: { value: 'Redo settlement' },
    });
    fireEvent.click(screen.getByTestId('cancel-settlement-reopen'));
    fireEvent.click(screen.getByTestId('cancel-settlement-continue'));
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm'));

    await waitFor(() => expect(undoCheckOut).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByTestId('folio-message').textContent).toMatch(
        /Settlement cancelled\. Stay reopened\./,
      ),
    );

    const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(keys).toContainEqual(JSON.stringify({ queryKey: ['front-desk-available', 'prop_demo'] }));
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['folio', 'prop_demo', 'res_1'] }),
    );
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['folio-payments', 'prop_demo', 'res_1'] }),
    );
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['reservation-proforma', 'prop_demo', 'res_1'] }),
    );
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['draft-bill', 'prop_demo', 'res_1'] }),
    );
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['folio-hold', 'prop_demo', 'res_1'] }),
    );
    expect(keys).toContainEqual(JSON.stringify({ queryKey: ['open-folios', 'prop_demo'] }));
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['reservation', 'prop_demo', 'res_1'] }),
    );
    expect(keys).toContainEqual(JSON.stringify({ queryKey: ['board'] }));
    expect(keys).toContainEqual(
      JSON.stringify({ queryKey: ['front-desk-tape', 'prop_demo'] }),
    );
  });
});
