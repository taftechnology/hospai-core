import {
  UPI_REFERENCE_RE,
  GST_STATE_CODES,
  UNREGISTERED_BUYER_NAME_ADDRESS_THRESHOLD_MINOR,
  FOLIO_SPLIT_MAX,
  FOLIO_TRANSFER_BULK_MAX,
  gstinProblem,
  gstinStateCode,
  sellerGstinFromRegistrations,
  type GstBuyerFields,
} from '@hospai/contracts';
import {
  addCalendarDays,
  foldFolioLines,
  folioActionPolicy,
  partitionQueuedByReservation,
  ClassifiedError,
  type FolioLine,
  type FolioPaymentRow,
  type FolioReadState,
  type FolioTransferResult,
  type RecurringCharge,
  type RecurringChargePattern,
} from '@hospai/client-core';
import { allocate } from '@hospai/money';
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  Dialog,
  EmptyState,
  Field,
  FieldGroup,
  Input,
  NativeSelect,
  PageHeader,
  VisuallyHidden,
  Skeleton,
  StatField,
  Total,
  isReservationStatus,
  StatusBadge,
} from '@hospai/ui-kit';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { folioWindowLabel } from './folio-window-label.js';
import { useMemo, useState, useEffect, useRef, type ReactNode } from 'react';
import {
  hasPropertyPermission,
  meShellStateFromQuery,
  type PropertyMe,
} from '../auth/me.js';
import { api, asClassified, queuedCommands, tenant } from '../client.js';
import { classifiedUserMessage } from '../copy/classified-user-message.js';
import { TaxInclusionNote } from './tax-inclusion-note.js';
import { isQueuedResult, queuedWriteCopy } from '../copy/is-queued-result.js';
import { ConfirmDialog } from '../shell/ConfirmDialog.js';
import { FormDialog } from '../shell/FormDialog.js';
import { queuedCommandLine } from '../copy/queued-command-line.js';
import { minorToMajorInput, parseAmountToMinor } from '../money.js';
import { useFormat } from '../shell/PropertyFormat.js';
import { GuestRequestButton } from './GuestRequestButton.js';
import { tenderLabel, tenderMethod, tenderStatusLabel } from './tender-label.js';
import { propertyLocalToday } from '../status/property-local-today.js';
import { reservationStatusLabel } from '../status/reservation-status-label.js';
import { GuestNameLink } from './guest-row.js';
import { usePostableProducts } from './product-picker.js';
import { useFolioActionMutation } from './use-folio-action-mutation.js';
import { AdvancePayments } from './AdvancePayments.js';
import { FrontOfficeEditor } from './front-office-editor.js';
import { PrintRegCardControl, RegistrationCard, useRegCardLabels } from './registration-card.js';
import {
  FOLIO_RECURRING_WHEN_OPTIONS,
  WEEKDAY_BITS,
  choiceFromWhen,
  dayMaskHas,
  MAX_RECURRING_DATES,
  patternWord,
  schedulePayload,
  toggleDayMask,
  type RecurringWhenValue,
} from './recurring-when.js';

function folioBackTarget(status: string | undefined): { to: string; label: string } {
  if (status === 'checked_in') return { to: '/in-house', label: 'In house' };
  if (status === 'checked_out') return { to: '/departures', label: 'Departures' };
  return { to: '/arrivals', label: 'Arrivals' };
}

const TERMINAL_STATUSES = new Set(['cancelled', 'checked_out', 'no_show']);

type SplitMode = 'custom' | 'equal';
type SplitPartRow = { amountMajor: string; folioWindowId: string };
type MoveSelectBy = 'charge_code' | 'source_group';
type MoveSourceGroup = 'room_nights' | 'inclusions' | 'scheduled_add_ons' | 'manual';

const MOVE_SOURCE_GROUP_OPTIONS: Array<{ value: MoveSourceGroup; label: string }> = [
  { value: 'room_nights', label: 'Room nights' },
  { value: 'inclusions', label: 'Inclusions' },
  { value: 'scheduled_add_ons', label: 'Scheduled add-ons' },
  { value: 'manual', label: 'Manual charges' },
];

function emptySplitParts(n: number, defaultWindowId: string): SplitPartRow[] {
  const count = Math.min(FOLIO_SPLIT_MAX, Math.max(2, n));
  return Array.from({ length: count }, () => ({
    amountMajor: '',
    folioWindowId: defaultWindowId,
  }));
}

function resizeSplitParts(
  prev: SplitPartRow[],
  n: number,
  defaultWindowId: string,
): SplitPartRow[] {
  const count = Math.min(FOLIO_SPLIT_MAX, Math.max(2, n));
  if (prev.length === count) return prev;
  if (prev.length > count) return prev.slice(0, count);
  return [
    ...prev,
    ...Array.from({ length: count - prev.length }, () => ({
      amountMajor: '',
      folioWindowId: defaultWindowId,
    })),
  ];
}

/** Classifies a live charge root for Move charges source groups. */
function folioLineSourceGroup(line: FolioLine): MoveSourceGroup | null {
  if (line.taxOf != null || line.source === 'TAX') return null;
  if (
    line.source === 'SPLIT_REVERSAL' ||
    line.source === 'TRANSFER_REVERSAL' ||
    line.source === 'PAYMENT' ||
    line.source === 'PAYMENT_REFUND' ||
    line.source === 'CHARGEBACK'
  ) {
    return null;
  }
  if (line.paymentId != null) return null;
  if (line.source === 'NIGHT_AUDIT' && line.chargeCode === 'ROOM') return 'room_nights';
  if (line.folioLineId.includes(':inclusion:')) return 'inclusions';
  if (line.folioLineId.includes(':recurring:')) return 'scheduled_add_ons';
  return 'manual';
}

function readState(q: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isSuccess: boolean;
}): FolioReadState {
  if (q.isPending) return 'pending';
  if (q.isSuccess) return 'live';
  if (q.isError) return asClassified(q.error).class;
  return 'pending';
}

/** Open hold for one purpose. A damage deposit never pays the stay, so it is counted apart. */
function heldAmount(payments: FolioPaymentRow[], purpose: 'STAY' | 'DAMAGE'): number {
  let sum = 0;
  for (const p of payments) {
    if (p.status === 'authorized' && (p.purpose === 'DAMAGE' ? 'DAMAGE' : 'STAY') === purpose) {
      const captured = p.capturedAmountMinor ?? 0;
      sum += Math.max(0, p.amountMinor - captured);
    }
  }
  return sum;
}

function chargeDescription(
  chargeCode: string,
  codes: Array<{ code: string; name: string }> | undefined,
): string {
  const hit = codes?.find((c) => c.code === chargeCode);
  return hit?.name ?? chargeCode;
}

function nightsBetween(arrival: string, departure: string): number {
  const ms = Date.parse(`${departure}T00:00:00Z`) - Date.parse(`${arrival}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}

function configBool(
  keys: Array<{ key: string; value: unknown }> | undefined,
  key: string,
  fallback = false,
): boolean {
  const row = keys?.find((k) => k.key === key);
  if (row?.value === true) return true;
  if (row?.value === false) return false;
  return fallback;
}

function configStr(
  keys: Array<{ key: string; value: unknown }> | undefined,
  key: string,
  fallback: string,
): string {
  const row = keys?.find((k) => k.key === key);
  return typeof row?.value === 'string' ? row.value : fallback;
}

const OPEN_FOLIO_DEFAULTS = {
  enabled: false,
  followUpDays: 3,
  closeByDays: 14,
  autoOpenOnDepartWithBalance: false,
  autoCloseAtZeroAfterDays: null as number | null,
};

type OpenFolioConfig = {
  enabled: boolean;
  followUpDays: number;
  closeByDays: number;
};

function readOpenFolioConfig(
  keys: Array<{ key: string; value: unknown }> | undefined,
): OpenFolioConfig {
  const row = keys?.find((k) => k.key === 'pms.folio.open_folio');
  const v = row?.value;
  if (!v || typeof v !== 'object') {
    return {
      enabled: OPEN_FOLIO_DEFAULTS.enabled,
      followUpDays: OPEN_FOLIO_DEFAULTS.followUpDays,
      closeByDays: OPEN_FOLIO_DEFAULTS.closeByDays,
    };
  }
  const o = v as Record<string, unknown>;
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : OPEN_FOLIO_DEFAULTS.enabled,
    followUpDays:
      typeof o.followUpDays === 'number' && Number.isInteger(o.followUpDays)
        ? o.followUpDays
        : OPEN_FOLIO_DEFAULTS.followUpDays,
    closeByDays:
      typeof o.closeByDays === 'number' && Number.isInteger(o.closeByDays)
        ? o.closeByDays
        : OPEN_FOLIO_DEFAULTS.closeByDays,
  };
}

function holdEventKindLabel(kind: string): string {
  switch (kind) {
    case 'placed':
      return 'Placed';
    case 'extended':
      return 'Extended';
    case 'released':
      return 'Released';
    case 'closed':
      return 'Closed';
    default:
      return 'Updated';
  }
}

type FolioHoldRow = {
  reason: string;
  notes: string | null;
  followUpDate: string;
  closeByDate: string;
  expectedSettlement: string | null;
  placedAt: number;
};

type FolioHoldHistoryRow = {
  kind: string;
  reason: string | null;
  at: number;
};

function OpenFolioCard(props: {
  propertyId: string;
  reservationId: string;
  businessDate: string | null;
  config: OpenFolioConfig;
  configLoaded: boolean;
  hold: FolioHoldRow | null;
  history: FolioHoldHistoryRow[];
  canHold: boolean;
  canConfigure: boolean;
  setSettledNotice: (text: string) => void;
  setMessage: (text: string | null) => void;
}) {
  const {
    propertyId,
    reservationId,
    businessDate,
    config,
    configLoaded,
    hold,
    history,
    canHold,
    canConfigure,
    setSettledNotice,
    setMessage,
  } = props;
  const { date, instantDate } = useFormat();
  const queryClient = useQueryClient();
  const [placeOpen, setPlaceOpen] = useState(false);
  const [extendOpen, setExtendOpen] = useState(false);
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [placeReason, setPlaceReason] = useState('');
  const [placeNotes, setPlaceNotes] = useState('');
  const [placeFollowUp, setPlaceFollowUp] = useState('');
  const [placeCloseBy, setPlaceCloseBy] = useState('');
  const [placeSettlement, setPlaceSettlement] = useState('');
  const [extendReason, setExtendReason] = useState('');
  const [extendFollowUp, setExtendFollowUp] = useState('');
  const [extendCloseBy, setExtendCloseBy] = useState('');
  const [releaseReason, setReleaseReason] = useState('');
  const [placeOpId, setPlaceOpId] = useState(
    () => `folio-hold-place:${reservationId}:${crypto.randomUUID()}`,
  );
  const [extendOpId, setExtendOpId] = useState(
    () => `folio-hold-extend:${reservationId}:${crypto.randomUUID()}`,
  );
  const [releaseOpId, setReleaseOpId] = useState(
    () => `folio-hold-release:${reservationId}:${crypto.randomUUID()}`,
  );

  function invalidateHoldCaches() {
    void queryClient.invalidateQueries({
      queryKey: ['folio-hold', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({ queryKey: ['open-folios', propertyId] });
    void queryClient.invalidateQueries({
      queryKey: ['folio', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({ queryKey: ['board'] });
  }

  function prefillPlaceDates() {
    if (!businessDate) {
      setPlaceFollowUp('');
      setPlaceCloseBy('');
      return;
    }
    setPlaceFollowUp(addCalendarDays(businessDate, config.followUpDays));
    setPlaceCloseBy(addCalendarDays(businessDate, config.closeByDays));
  }

  const placeHold = useFolioActionMutation({
    fallback: 'Could not place open-folio hold',
    setMessage,
    mutationFn: () =>
      api.placeFolioHold(
        propertyId,
        reservationId,
        {
          reason: placeReason.trim(),
          notes: placeNotes.trim() || undefined,
          followUpDate: placeFollowUp.trim() || undefined,
          closeByDate: placeCloseBy.trim() || undefined,
          expectedSettlement: placeSettlement.trim() || undefined,
        },
        placeOpId,
      ),
    onSuccess: () => {
      setPlaceOpen(false);
      setPlaceReason('');
      setPlaceNotes('');
      setPlaceSettlement('');
      setPlaceOpId(`folio-hold-place:${reservationId}:${crypto.randomUUID()}`);
      setSettledNotice('Open-folio hold placed.');
      invalidateHoldCaches();
    },
  });

  const extendHold = useFolioActionMutation({
    fallback: 'Could not extend open-folio hold',
    setMessage,
    mutationFn: () =>
      api.extendFolioHold(
        propertyId,
        reservationId,
        {
          reason: extendReason.trim(),
          followUpDate: extendFollowUp.trim() || undefined,
          closeByDate: extendCloseBy.trim() || undefined,
        },
        extendOpId,
      ),
    onSuccess: () => {
      setExtendOpen(false);
      setExtendReason('');
      setExtendOpId(`folio-hold-extend:${reservationId}:${crypto.randomUUID()}`);
      setSettledNotice('Open-folio hold extended.');
      invalidateHoldCaches();
    },
  });

  const releaseHold = useFolioActionMutation({
    fallback: 'Could not release open-folio hold',
    setMessage,
    mutationFn: () =>
      api.releaseFolioHold(
        propertyId,
        reservationId,
        { reason: releaseReason.trim() },
        releaseOpId,
      ),
    onSuccess: () => {
      setReleaseOpen(false);
      setReleaseReason('');
      setReleaseOpId(`folio-hold-release:${reservationId}:${crypto.randomUUID()}`);
      setSettledNotice('Open-folio hold released.');
      invalidateHoldCaches();
    },
  });

  return (
    <>
      <Card data-testid="open-folio-card">
        <CardHeader>
          <CardTitle>Open folio</CardTitle>
        </CardHeader>
        <CardContent>
          {configLoaded && !config.enabled ? (
            <div className="ui-stack" data-testid="open-folio-disabled">
              <p>Open folio is off for this property.</p>
              {canConfigure ? (
                <Link className="ui-link-btn" to="/settings/property">
                  Settings → Folio
                </Link>
              ) : null}
            </div>
          ) : hold ? (
            <div className="ui-stack" data-testid="open-folio-active">
              <p>
                Hold reason: {hold.reason}
                {hold.notes ? ` · ${hold.notes}` : ''}
              </p>
              <p>
                Follow-up {date(hold.followUpDate)} · Close by {date(hold.closeByDate)}
              </p>
              {hold.expectedSettlement ? <p>Expected settlement: {hold.expectedSettlement}</p> : null}
              <p className="muted">Placed {instantDate(hold.placedAt)}</p>
              {history.length > 0 ? (
                <ul data-testid="open-folio-history">
                  {history.map((ev, i) => (
                    <li key={`${ev.kind}-${ev.at}-${i}`}>
                      {holdEventKindLabel(ev.kind)}
                      {ev.reason ? ` — ${ev.reason}` : ''} · {instantDate(ev.at)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {canHold ? (
                <div className="ui-row">
                  <Button
                    type="button"
                    data-testid="open-folio-extend"
                    onClick={() => {
                      setExtendFollowUp(hold.followUpDate);
                      setExtendCloseBy(hold.closeByDate);
                      setExtendReason('');
                      setExtendOpen(true);
                    }}
                  >
                    Extend
                  </Button>
                  <Button
                    type="button"
                    intent="destructive"
                    data-testid="open-folio-release"
                    onClick={() => {
                      setReleaseReason('');
                      setReleaseOpen(true);
                    }}
                  >
                    Release
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="ui-stack" data-testid="open-folio-empty">
              {!configLoaded ? (
                <p className="muted">Loading open-folio settings…</p>
              ) : canHold && config.enabled ? (
                <Button
                  type="button"
                  data-testid="open-folio-place"
                  onClick={() => {
                    setPlaceReason('');
                    setPlaceNotes('');
                    setPlaceSettlement('');
                    prefillPlaceDates();
                    setPlaceOpen(true);
                  }}
                >
                  Place hold
                </Button>
              ) : (
                <p className="muted">No open-folio hold on this stay.</p>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {placeOpen ? (
        <FormDialog
          title="Place open-folio hold"
          onClose={() => {
            if (placeHold.isPending) return;
            setPlaceOpen(false);
          }}
          actions={
            <>
              <Button
                type="button"
                disabled={placeHold.isPending}
                onClick={() => setPlaceOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                intent="primary"
                data-testid="open-folio-place-submit"
                disabled={placeHold.isPending || !placeReason.trim()}
                onClick={() => placeHold.mutate()}
              >
                Place hold
              </Button>
            </>
          }
        >
          <div className="ui-stack">
            <Field
              label="Reason"
              control={
                <Input
                  aria-label="open-folio-place-reason"
                  value={placeReason}
                  onChange={(e) => setPlaceReason(e.target.value)}
                />
              }
            />
            <Field
              label="Notes"
              control={
                <Input
                  aria-label="open-folio-place-notes"
                  value={placeNotes}
                  onChange={(e) => setPlaceNotes(e.target.value)}
                />
              }
            />
            <Field
              label="Follow-up date"
              control={
                <Input
                  aria-label="open-folio-place-follow-up"
                  type="date"
                  value={placeFollowUp}
                  onChange={(e) => setPlaceFollowUp(e.target.value)}
                />
              }
            />
            <Field
              label="Close-by date"
              control={
                <Input
                  aria-label="open-folio-place-close-by"
                  type="date"
                  value={placeCloseBy}
                  onChange={(e) => setPlaceCloseBy(e.target.value)}
                />
              }
            />
            <Field
              label="Expected settlement"
              control={
                <Input
                  aria-label="open-folio-place-settlement"
                  value={placeSettlement}
                  onChange={(e) => setPlaceSettlement(e.target.value)}
                />
              }
            />
          </div>
        </FormDialog>
      ) : null}

      {extendOpen ? (
        <FormDialog
          title="Extend open-folio hold"
          onClose={() => {
            if (extendHold.isPending) return;
            setExtendOpen(false);
          }}
          actions={
            <>
              <Button
                type="button"
                disabled={extendHold.isPending}
                onClick={() => setExtendOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                intent="primary"
                data-testid="open-folio-extend-submit"
                disabled={extendHold.isPending || !extendReason.trim()}
                onClick={() => extendHold.mutate()}
              >
                Extend
              </Button>
            </>
          }
        >
          <div className="ui-stack">
            <Field
              label="Reason"
              control={
                <Input
                  aria-label="open-folio-extend-reason"
                  value={extendReason}
                  onChange={(e) => setExtendReason(e.target.value)}
                />
              }
            />
            <Field
              label="Follow-up date"
              control={
                <Input
                  aria-label="open-folio-extend-follow-up"
                  type="date"
                  value={extendFollowUp}
                  onChange={(e) => setExtendFollowUp(e.target.value)}
                />
              }
            />
            <Field
              label="Close-by date"
              control={
                <Input
                  aria-label="open-folio-extend-close-by"
                  type="date"
                  value={extendCloseBy}
                  onChange={(e) => setExtendCloseBy(e.target.value)}
                />
              }
            />
          </div>
        </FormDialog>
      ) : null}

      {releaseOpen ? (
        <FormDialog
          title="Release open-folio hold?"
          onClose={() => {
            if (releaseHold.isPending) return;
            setReleaseOpen(false);
          }}
          actions={
            <>
              <Button
                type="button"
                disabled={releaseHold.isPending}
                onClick={() => setReleaseOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                intent="destructive"
                data-testid="open-folio-release-submit"
                disabled={releaseHold.isPending || !releaseReason.trim()}
                onClick={() => releaseHold.mutate()}
              >
                Release
              </Button>
            </>
          }
        >
          <div className="ui-stack">
            <p className="muted">This ends the open-folio hold. Give a reason to continue.</p>
            <Field
              label="Reason"
              control={
                <Input
                  aria-label="open-folio-release-reason"
                  value={releaseReason}
                  onChange={(e) => setReleaseReason(e.target.value)}
                />
              }
            />
          </div>
        </FormDialog>
      ) : null}
    </>
  );
}

function activeInvoiceIdFromList(body: unknown, guestWindowId: string): string | null {
  const invoices = (body as { invoices?: unknown } | undefined)?.invoices;
  if (!Array.isArray(invoices)) return null;
  let best: { invoiceId: string; generatedAt: number } | null = null;
  for (const row of invoices) {
    const r = row as {
      invoiceId?: unknown;
      folioWindowId?: unknown;
      generatedAt?: unknown;
      voidedAt?: unknown;
    };
    if (typeof r.invoiceId !== 'string' || r.folioWindowId !== guestWindowId) continue;
    if (r.voidedAt !== null && r.voidedAt !== undefined) continue;
    const at = typeof r.generatedAt === 'number' ? r.generatedAt : 0;
    if (!best || at > best.generatedAt) best = { invoiceId: r.invoiceId, generatedAt: at };
  }
  return best?.invoiceId ?? null;
}

type InvoiceSnapshotLine = {
  chargeName?: string;
  chargeCode?: string;
  amountMinor?: number;
  ledgerAmountMinor?: number;
  hsnSac?: string | null;
};

type InvoiceSnapshot = {
  schemaVersion?: number;
  invoiceNumber?: string;
  invoiceDate?: string;
  seller?: { gstin?: string | null; stateCode?: string | null };
  placeOfSupplyStateCode?: string | null;
  buyer?: ({
    type?: string;
    party?: string;
    buyerSnapshotId?: string;
    fields?: GstBuyerFields;
  } & GstBuyerFields) | null;
  lines?: InvoiceSnapshotLine[];
  taxSummary?: Array<{ label?: string; amountMinor?: number; taxRuleId?: string; taxComponent?: string }>;
  taxLocation?: { country?: string; region?: string | null; locality?: string | null };
  taxRegistrations?: Array<{ label?: string; number?: string }>;
  totals?: {
    chargesMinor?: number;
    taxMinor?: number;
    paymentsMinor?: number;
    balanceMinor?: number;
  };
  presentation?: Record<string, unknown>;
};

function placeOfSupplyLabel(code: string): string {
  const name = GST_STATE_CODES[code];
  return name ? `${code} — ${name}` : code;
}

function recordedBuyerFields(
  buyer: InvoiceSnapshot['buyer'],
  individual: GstBuyerFields | undefined,
): GstBuyerFields {
  if (!buyer) return {};
  if (buyer.party === 'INDIVIDUAL') return individual ?? buyer.fields ?? {};
  return {
    ...(buyer.fields ?? {}),
    ...(buyer.gstin ? { gstin: buyer.gstin } : {}),
    ...(buyer.legalName ? { legalName: buyer.legalName } : {}),
    ...(buyer.tradeName ? { tradeName: buyer.tradeName } : {}),
    ...(buyer.address ? { address: buyer.address } : {}),
    ...(buyer.city ? { city: buyer.city } : {}),
    ...(buyer.state ? { state: buyer.state } : {}),
    ...(buyer.pin ? { pin: buyer.pin } : {}),
    ...(buyer.stateCode ? { stateCode: buyer.stateCode } : {}),
  };
}

function BuyerDetails({ fields, testId }: { fields: GstBuyerFields; testId: string }) {
  const lines = [
    fields.legalName ? `Legal name ${fields.legalName}` : null,
    fields.tradeName ? `Trade name ${fields.tradeName}` : null,
    fields.gstin ? `GSTIN ${fields.gstin}` : null,
    fields.address ?? null,
    fields.city ?? null,
    fields.state ?? null,
    fields.pin ? `PIN ${fields.pin}` : null,
    fields.stateCode ? `State code ${fields.stateCode}` : null,
  ].filter((line): line is string => Boolean(line));
  return (
    <div data-testid={testId}>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

function presentationFlag(presentation: Record<string, unknown> | undefined, key: string): boolean {
  if (!presentation) return true;
  const camel = presentation[key];
  if (typeof camel === 'boolean') return camel;
  const snake = presentation[key.replace(/([A-Z])/g, '_$1').toLowerCase()];
  if (typeof snake === 'boolean') return snake;
  return true;
}

type LedgerRow = {
  key: string;
  sortKey: number;
  date: string;
  code: string;
  description: ReactNode;
  chargeMinor: number;
  paymentMinor: number;
};

function defaultRecurringFrom(arrival: string | undefined, businessDate: string | null): string {
  if (arrival && businessDate) return arrival > businessDate ? arrival : businessDate;
  return arrival ?? businessDate ?? '';
}

function RecurringChargesCard(props: {
  propertyId: string;
  reservationId: string;
  arrivalDate: string | undefined;
  businessDate: string | null;
  status: string | null;
  canRead: boolean;
  canPost: boolean;
}) {
  const { propertyId, reservationId, arrivalDate, businessDate, status, canRead, canPost } = props;
  const { money, date } = useFormat();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const setMessage = (text: string | null) => setNotice(text === null ? null : { text, ok: false });
  const setSuccess = (text: string) => setNotice({ text, ok: true });
  const [productId, setProductId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [fromDate, setFromDate] = useState('');
  const [untilMode, setUntilMode] = useState<'departure' | 'date'>('departure');
  const [untilDate, setUntilDate] = useState('');
  const [whenValue, setWhenValue] = useState<Exclude<RecurringWhenValue, 'now'>>('every_night');
  const [daysMask, setDaysMask] = useState(0);
  const [dates, setDates] = useState<string[]>([]);
  const [dateInput, setDateInput] = useState('');
  const [pendingCancelId, setPendingCancelId] = useState<string | null>(null);
  const [scheduleOpId, setScheduleOpId] = useState(() => `recurring-add:${crypto.randomUUID()}`);
  const canAdd = canPost && (status === 'confirmed' || status === 'checked_in');
  const products = usePostableProducts(canRead && canAdd);
  const recurringQ = useQuery({
    queryKey: ['recurring-charges', propertyId, reservationId],
    queryFn: () => api.listRecurringCharges(propertyId, reservationId),
    enabled: canRead && Boolean(reservationId),
  });

  const fromValue = fromDate || defaultRecurringFrom(arrivalDate, businessDate);
  const charges = recurringQ.data?.charges ?? [];

  function invalidateRecurring() {
    void queryClient.invalidateQueries({
      queryKey: ['recurring-charges', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
  }

  const schedule = useFolioActionMutation({
    fallback: 'Could not add the recurring charge.',
    setMessage,
    mutationFn: (input: {
      recurringChargeId: string;
      productId: string;
      quantity: number;
      startDate: string;
      endDate: string | null;
      pattern: RecurringChargePattern;
      daysMask: number | null;
      dates: string[] | null;
      opId: string;
    }) =>
      api.scheduleRecurringCharge(
        propertyId,
        reservationId,
        {
          recurringChargeId: input.recurringChargeId,
          productId: input.productId,
          quantity: input.quantity,
          startDate: input.startDate,
          endDate: input.endDate,
          pattern: input.pattern,
          daysMask: input.daysMask,
          dates: input.dates,
        },
        input.opId,
      ),
    onSuccess: () => {
      setSuccess('Recurring charge added.');
      setQuantity('1');
      setUntilMode('departure');
      setUntilDate('');
      setWhenValue('every_night');
      setDaysMask(0);
      setDates([]);
      setDateInput('');
      setScheduleOpId(`recurring-add:${crypto.randomUUID()}`);
      invalidateRecurring();
    },
  });

  const cancel = useFolioActionMutation({
    fallback: 'Could not cancel the recurring charge.',
    setMessage,
    mutationFn: (recurringChargeId: string) =>
      api.cancelRecurringCharge(
        propertyId,
        reservationId,
        recurringChargeId,
        `recurring-cancel:${recurringChargeId}`,
      ),
    onSuccess: () => {
      setSuccess('Recurring charge cancelled. Nights already posted stay on the folio.');
      invalidateRecurring();
    },
  });

  if (!canRead) return null;

  function nightsLabel(charge: RecurringCharge): string {
    if (charge.endDate) return `${date(charge.startDate)} – ${date(charge.endDate)}`;
    return `${date(charge.startDate)} – departure`;
  }

  return (
    <Card data-testid="recurring-charges-card">
      <CardHeader>
        <CardTitle>Recurring charges</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="ui-stack">
          {notice ? (
            <Alert intent={notice.ok ? 'settled' : 'exception'} data-testid="recurring-message">
              {notice.text}
            </Alert>
          ) : null}
          {recurringQ.isError ? (
            <Alert>
              {classifiedUserMessage(asClassified(recurringQ.error), {
                fallback: 'Could not load recurring charges.',
              })}
            </Alert>
          ) : null}
          {recurringQ.isSuccess && charges.length === 0 ? (
            <EmptyState
              title="No recurring charges"
              description="Nothing is scheduled to post each night of this stay."
            />
          ) : null}
          {charges.length > 0 ? (
            <DataTable data-testid="recurring-charges-table">
              <DataTableHead>
                <DataTableRow>
                  <DataTableHeaderCell>Product</DataTableHeaderCell>
                  <DataTableHeaderCell>Per night</DataTableHeaderCell>
                  <DataTableHeaderCell>When</DataTableHeaderCell>
                  <DataTableHeaderCell>Nights</DataTableHeaderCell>
                  <DataTableHeaderCell>Status</DataTableHeaderCell>
                  <DataTableHeaderCell>
                    <VisuallyHidden>Actions</VisuallyHidden>
                  </DataTableHeaderCell>
                </DataTableRow>
              </DataTableHead>
              <DataTableBody>
                {charges.map((charge) => (
                  <DataTableRow key={charge.recurringChargeId}>
                    <DataTableCell>{charge.description}</DataTableCell>
                    <DataTableCell>
                      {money(charge.unitAmountMinor)} × {charge.quantity}
                    </DataTableCell>
                    <DataTableCell>
                      {patternWord({
                        pattern: charge.pattern,
                        daysMask: charge.daysMask,
                        dates: charge.dates,
                      })}
                    </DataTableCell>
                    <DataTableCell>{nightsLabel(charge)}</DataTableCell>
                    <DataTableCell>{charge.status === 'active' ? 'Active' : 'Cancelled'}</DataTableCell>
                    <DataTableCell>
                      {canAdd && charge.status === 'active' ? (
                        <Button
                          type="button"
                          intent="destructive"
                          data-testid={`recurring-cancel-${charge.recurringChargeId}`}
                          onClick={() => setPendingCancelId(charge.recurringChargeId)}
                        >
                          Cancel
                        </Button>
                      ) : null}
                    </DataTableCell>
                  </DataTableRow>
                ))}
              </DataTableBody>
            </DataTable>
          ) : null}
          {canAdd ? (
            <div className="ui-stack">
              <div className="ui-row">
                <Field
                  size="xs"
                  label="Product"
                  control={
                    <NativeSelect
                      aria-label="recurring-product"
                      data-testid="recurring-product"
                      value={productId}
                      onChange={(e) => setProductId(e.target.value)}
                    >
                      <option value="">Choose a product</option>
                      {products.groups.flatMap((group) =>
                        group.items.map((item) => (
                          <option key={item.productId} value={item.productId}>
                            {item.name}
                          </option>
                        )),
                      )}
                    </NativeSelect>
                  }
                />
                <Field
                  size="xs"
                  label="Quantity"
                  control={
                    <Input
                      aria-label="recurring-quantity"
                      value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                    />
                  }
                />
                <Field
                  size="xs"
                  label="When"
                  control={
                    <NativeSelect
                      aria-label="recurring-when"
                      data-testid="recurring-when"
                      value={whenValue}
                      onChange={(e) =>
                        setWhenValue(e.target.value as Exclude<RecurringWhenValue, 'now'>)
                      }
                    >
                      {FOLIO_RECURRING_WHEN_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </NativeSelect>
                  }
                />
                {whenValue === 'every_night' ? (
                  <>
                    <Field
                      size="xs"
                      label="From"
                      control={
                        <Input
                          type="date"
                          aria-label="recurring-from"
                          value={fromValue}
                          onChange={(e) => setFromDate(e.target.value)}
                        />
                      }
                    />
                    <Field
                      size="xs"
                      label="Until"
                      control={
                        <NativeSelect
                          aria-label="recurring-until"
                          data-testid="recurring-until"
                          value={untilMode}
                          onChange={(e) =>
                            setUntilMode(e.target.value === 'date' ? 'date' : 'departure')
                          }
                        >
                          <option value="departure">Until departure</option>
                          <option value="date">Until a date</option>
                        </NativeSelect>
                      }
                    />
                    {untilMode === 'date' ? (
                      <Field
                        size="xs"
                        label="Until date"
                        control={
                          <Input
                            type="date"
                            aria-label="recurring-until-date"
                            value={untilDate}
                            onChange={(e) => setUntilDate(e.target.value)}
                          />
                        }
                      />
                    ) : null}
                  </>
                ) : null}
                <Button
                  type="button"
                  data-testid="recurring-add"
                  disabled={
                    schedule.isPending ||
                    productId === '' ||
                    (whenValue === 'days_of_week' && daysMask < 1) ||
                    (whenValue === 'dates' && dates.length < 1)
                  }
                  onClick={() => {
                    const qty = Number(quantity);
                    if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
                      setMessage('Quantity must be a whole number from 1 to 99.');
                      return;
                    }
                    if (whenValue === 'every_night' && untilMode === 'date' && untilDate === '') {
                      setMessage('Choose the last night, or leave it until departure.');
                      return;
                    }
                    if (whenValue === 'days_of_week' && daysMask < 1) {
                      setMessage('Choose at least one day of the week.');
                      return;
                    }
                    if (whenValue === 'dates' && dates.length < 1) {
                      setMessage('Add at least one date.');
                      return;
                    }
                    const choice = choiceFromWhen(whenValue, daysMask, dates);
                    if (choice.when === 'now') return;
                    const payload = schedulePayload(choice);
                    const recurringChargeId = `rc_${crypto.randomUUID()}`;
                    schedule.mutate({
                      recurringChargeId,
                      productId,
                      quantity: qty,
                      startDate: fromValue,
                      endDate:
                        whenValue === 'every_night' && untilMode === 'date' ? untilDate : null,
                      pattern: payload.pattern,
                      daysMask: payload.daysMask,
                      dates: payload.dates,
                      opId: scheduleOpId,
                    });
                  }}
                >
                  Add
                </Button>
              </div>
              {whenValue === 'days_of_week' ? (
                <div className="ui-row" data-testid="recurring-days">
                  {WEEKDAY_BITS.map((d) => (
                    <Field
                      key={d.bit}
                      size="xs"
                      label={d.label}
                      control={
                        <Checkbox
                          checked={dayMaskHas(daysMask, d.bit)}
                          onChange={() => setDaysMask((m) => toggleDayMask(m, d.bit))}
                          aria-label={`recurring-day-${d.label}`}
                        />
                      }
                    />
                  ))}
                </div>
              ) : null}
              {whenValue === 'dates' ? (
                <div className="ui-stack" data-testid="recurring-dates">
                  <div className="ui-row">
                    <Field
                      size="sm"
                      label="Add date"
                      control={
                        <Input
                          type="date"
                          data-testid="recurring-date-input"
                          value={dateInput}
                          onChange={(e) => setDateInput(e.target.value)}
                        />
                      }
                    />
                    <Button
                      type="button"
                      data-testid="recurring-date-add"
                      disabled={
                        !dateInput ||
                        dates.includes(dateInput) ||
                        dates.length >= MAX_RECURRING_DATES
                      }
                      onClick={() => {
                        if (
                          !dateInput ||
                          dates.includes(dateInput) ||
                          dates.length >= MAX_RECURRING_DATES
                        ) {
                          return;
                        }
                        setDates((rows) => [...rows, dateInput].sort());
                        setDateInput('');
                      }}
                    >
                      Add date
                    </Button>
                  </div>
                  {dates.length > 0 ? (
                    <ul>
                      {dates.map((d) => (
                        <li key={d} className="ui-row">
                          <span>{d}</span>
                          <Button
                            type="button"
                            onClick={() => setDates((rows) => rows.filter((x) => x !== d))}
                          >
                            Remove
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </CardContent>
      {pendingCancelId ? (
        <ConfirmDialog
          title="Cancel recurring charge?"
          description="Nights already posted stay on the folio. Later nights will not post."
          confirmLabel="Cancel charge"
          intent="destructive"
          onCancel={() => setPendingCancelId(null)}
          onConfirm={() => {
            const id = pendingCancelId;
            setPendingCancelId(null);
            cancel.mutate(id);
          }}
        />
      ) : null}
    </Card>
  );
}

export function FolioScreen() {
  const { reservationId = '' } = useParams();
  const propertyId = tenant.propertyId;
  const { money, date, dateRange, instantDate, fmt } = useFormat();
  const queryClient = useQueryClient();
  const [message, setMessageText] = useState<string | null>(null);
  const [messageIntent, setMessageIntent] = useState<'exception' | 'attention' | 'settled'>('exception');
  const setMessage = (text: string | null) => {
    setMessageIntent('exception');
    setMessageText(text);
  };
  const setQueuedNotice = (text: string) => {
    setMessageIntent('attention');
    setMessageText(text);
  };
  const setSettledNotice = (text: string) => {
    setMessageIntent('settled');
    setMessageText(text);
  };
  const [chargeCode, setChargeCode] = useState('MISC');
  const [chargeAmount, setChargeAmount] = useState('');
  const [refundReferences, setRefundReferences] = useState<Record<string, string>>({});
  const [authAmount, setAuthAmount] = useState('');
  const [authPurpose, setAuthPurpose] = useState<'STAY' | 'DAMAGE'>('STAY');
  const [splitLineId, setSplitLineId] = useState('');
  const [splitMode, setSplitMode] = useState<SplitMode>('custom');
  const [splitParts, setSplitParts] = useState<SplitPartRow[]>(() => emptySplitParts(2, ''));
  const [companyBilledParty, setCompanyBilledParty] = useState('');
  const [billedPartyHint, setBilledPartyHint] = useState<string | null>(null);
  const [discountLineId, setDiscountLineId] = useState('');
  const [discountReason, setDiscountReason] = useState('');
  const [discountKind, setDiscountKind] = useState<'percent' | 'fixed'>('percent');
  const [discountValue, setDiscountValue] = useState('');
  const [transferDest, setTransferDest] = useState<Record<string, string>>({});
  const [moveSelectBy, setMoveSelectBy] = useState<MoveSelectBy>('charge_code');
  const [moveChargeCode, setMoveChargeCode] = useState('');
  const [moveSourceGroup, setMoveSourceGroup] = useState<MoveSourceGroup>('manual');
  const [moveSelectedIds, setMoveSelectedIds] = useState<string[]>([]);
  const [moveDestWindowId, setMoveDestWindowId] = useState('');
  const [captureDueRetry, setCaptureDueRetry] = useState(false);
  const [captureAmounts, setCaptureAmounts] = useState<Record<string, string>>({});
  const [refundAmounts, setRefundAmounts] = useState<Record<string, string>>({});
  const [chargeOpId] = useState(() => `charge:${reservationId}:${crypto.randomUUID()}`);
  const [authOpId] = useState(() => `auth:${reservationId}:${crypto.randomUUID()}`);
  const [payCurrency, setPayCurrency] = useState('');
  const [chargebackPaymentId, setChargebackPaymentId] = useState('');
  const [chargebackFee, setChargebackFee] = useState('0.00');
  const [chargebackReason, setChargebackReason] = useState('');
  const [fxKind, setFxKind] = useState<'gain' | 'loss'>('loss');
  const [fxAmount, setFxAmount] = useState('');
  const [fxReason, setFxReason] = useState('');
  const [fxFrom, setFxFrom] = useState('EUR');
  const [fxRate, setFxRate] = useState('');
  const [voidInvoiceOpen, setVoidInvoiceOpen] = useState(false);
  const [voidInvoiceReason, setVoidInvoiceReason] = useState('');
  const [settlementCancelOpen, setSettlementCancelOpen] = useState(false);
  const [settlementCancelConfirmOpen, setSettlementCancelConfirmOpen] = useState(false);
  const [settlementCancelReason, setSettlementCancelReason] = useState('');
  const [settlementCancelSelectedIds, setSettlementCancelSelectedIds] = useState<string[]>([]);
  const [settlementCancelReopen, setSettlementCancelReopen] = useState(false);
  const [settlementCancelPending, setSettlementCancelPending] = useState(false);
  const [settlementCancelCanRetry, setSettlementCancelCanRetry] = useState(false);
  const settlementCancelSessionRef = useRef<{
    reason: string;
    reopenStay: boolean;
    steps: Array<
      | { kind: 'void'; opId: string; invoiceId: string }
      | { kind: 'refund'; opId: string; paymentId: string; amountMinor: number }
      | { kind: 'undo'; opId: string }
    >;
    nextIndex: number;
  } | null>(null);
  const [voidPaymentId, setVoidPaymentId] = useState<string | null>(null);
  const [releasePaymentId, setReleasePaymentId] = useState<string | null>(null);
  const [forfeitPaymentId, setForfeitPaymentId] = useState<string | null>(null);
  const [forfeitAmount, setForfeitAmount] = useState('');
  const [forfeitPostedMinor, setForfeitPostedMinor] = useState<number | null>(null);
  const [forfeitNote, setForfeitNote] = useState<string | null>(null);
  const [forfeitPending, setForfeitPending] = useState(false);
  const [checkoutOverrideOpen, setCheckoutOverrideOpen] = useState(false);
  const [earlyDepartOpen, setEarlyDepartOpen] = useState(false);
  const [closeWindowId, setCloseWindowId] = useState<string | null>(null);
  const [chargeCodesRequested, setChargeCodesRequested] = useState(false);
  const [fxRatesEditorOpen, setFxRatesEditorOpen] = useState(false);
  const [domainConfigRequested, setDomainConfigRequested] = useState(false);
  const [buyerOpen, setBuyerOpen] = useState(false);
  const [buyerType, setBuyerType] = useState<'UNREGISTERED' | 'REGISTERED'>('UNREGISTERED');
  const [buyerFields, setBuyerFields] = useState<GstBuyerFields>({});
  const [folioAdvancedOpen, setFolioAdvancedOpen] = useState(false);

  const folioQ = useQuery({
    queryKey: ['folio', propertyId, reservationId],
    queryFn: () => api.getFolio(propertyId, reservationId),
    enabled: Boolean(reservationId),
  });
  const reservationQ = useQuery({
    queryKey: ['reservation', propertyId, reservationId],
    queryFn: () => api.getReservation(propertyId, reservationId),
    enabled: Boolean(reservationId),
  });
  const paymentsQ = useQuery({
    queryKey: ['folio-payments', propertyId, reservationId],
    queryFn: () => api.getFolioPayments(propertyId, reservationId),
    enabled: Boolean(reservationId),
  });
  const fxRatesQ = useQuery({
    queryKey: ['fx-rates', propertyId],
    queryFn: () => api.listFxRates(propertyId),
    enabled: Boolean(propertyId) && fxRatesEditorOpen,
  });
  const openShiftQ = useQuery({
    queryKey: ['open-shift', propertyId],
    queryFn: () => api.getOpenShift(propertyId),
  });
  const meQ = useQuery({
    queryKey: ['me', propertyId],
    queryFn: () => api.getMe(propertyId),
    staleTime: 60_000,
  });

  const guestRef = reservationQ.data?.guestRef;
  const guestsQ = useQuery({
    queryKey: ['folio-guest', propertyId, guestRef],
    queryFn: () => api.postGuestsBatch(propertyId, guestRef ? [guestRef] : []),
    enabled: Boolean(guestRef),
  });
  const propertyQ = useQuery({
    queryKey: ['property', propertyId],
    queryFn: () => api.getProperty(propertyId),
    retry: false,
  });
  const roomsQ = useQuery({
    queryKey: ['rooms', propertyId],
    queryFn: () => api.listRooms(propertyId),
    enabled: Boolean(propertyId) && reservationQ.isSuccess && Boolean(reservationQ.data?.roomId),
  });
  const products = usePostableProducts(chargeCodesRequested);
  const [chargeProductId, setChargeProductId] = useState('');
  const chargeCodesQ = useQuery({
    queryKey: ['charge-codes', propertyId],
    queryFn: () => api.listChargeCodes(propertyId, { status: 'all' }),
    enabled: Boolean(propertyId) && chargeCodesRequested,
  });
  const reservationStatusForOpenFolio = reservationQ.data?.status ?? null;
  const openFolioEligible =
    reservationStatusForOpenFolio === 'checked_in' ||
    reservationStatusForOpenFolio === 'checked_out';

  const domainConfigQ = useQuery({
    queryKey: ['domain-config', propertyId],
    queryFn: () => api.listDomainConfig(propertyId),
    enabled: Boolean(propertyId) && (domainConfigRequested || openFolioEligible),
    retry: false,
  });

  const configKeys = domainConfigQ.data?.keys as Array<{ key: string; value: unknown }> | undefined;
  const invoiceGenMode = configStr(configKeys, 'pms.invoice.gen_mode', 'Automatically');
  const invoiceAllowPending = configBool(configKeys, 'pms.invoice.allow_pending', false);
  const openFolioConfig = readOpenFolioConfig(configKeys);

  const folioHoldQ = useQuery({
    queryKey: ['folio-hold', propertyId, reservationId],
    queryFn: () => api.getFolioHold(propertyId, reservationId),
    enabled: Boolean(propertyId && reservationId) && openFolioEligible,
  });
  const activeFolioHold = folioHoldQ.data?.hold ?? null;
  const folioHoldHistory = folioHoldQ.data?.history ?? [];

  const cityLedgerForBuyerQ = useQuery({
    queryKey: ['city-ledger-accounts', propertyId],
    queryFn: () => api.fetchCityLedgerAccounts(propertyId),
    enabled: buyerOpen,
  });

  const policy = folioActionPolicy({
    folioReadClass: readState(folioQ),
    reservationReadClass: readState(reservationQ),
    reservationStatus: reservationQ.data?.status ?? null,
  });

  const meShell = meShellStateFromQuery({
    status: meQ.status,
    data: meQ.data as PropertyMe | undefined,
    classified: meQ.isError ? asClassified(meQ.error) : undefined,
  });
  const adjustDenied =
    meShell.kind === 'authority' &&
    meShell.authority.kind === 'live' &&
    !hasPropertyPermission(meShell.authority.me, 'folio:adjust');
  const canSplit = policy.canSplit && !adjustDenied;
  const canAdjust = !adjustDenied;
  useEffect(() => {
    if (canAdjust && folioAdvancedOpen) setChargeCodesRequested(true);
  }, [canAdjust, folioAdvancedOpen]);
  const postDenied =
    meShell.kind === 'authority' &&
    meShell.authority.kind === 'live' &&
    !hasPropertyPermission(meShell.authority.me, 'folio:post');
  const writeDenied =
    meShell.kind === 'authority' &&
    meShell.authority.kind === 'live' &&
    !hasPropertyPermission(meShell.authority.me, 'reservations:write');
  const canPost = !postDenied;
  const canWrite = !writeDenied;
  const configureDenied =
    meShell.kind === 'authority' &&
    meShell.authority.kind === 'live' &&
    !hasPropertyPermission(meShell.authority.me, 'settings:configure');
  const canConfigureFx = !configureDenied;
  const holdDenied =
    meShell.kind === 'authority' &&
    meShell.authority.kind === 'live' &&
    !hasPropertyPermission(meShell.authority.me, 'folio:hold');
  const canHold = !holdDenied;
  const reverseDenied =
    meShell.kind === 'authority' &&
    meShell.authority.kind === 'live' &&
    !hasPropertyPermission(meShell.authority.me, 'folio:reverse');
  const canReverse = !reverseDenied;
  const canReadFolio =
    meShell.kind !== 'authority' ||
    meShell.authority.kind !== 'live' ||
    hasPropertyPermission(meShell.authority.me, 'folio:read');

  // The stay's invoices come from the server, so an invoice issued earlier still shows after a
  // reload. The screen works on the guest window only (generate sends no folioWindowId, so the
  // server uses `${reservationId}:GUEST`); the active invoice is its newest non-voided one.
  const reservationInvoicesKey = ['reservation-invoices', propertyId, reservationId] as const;
  const reservationInvoicesQ = useQuery({
    queryKey: reservationInvoicesKey,
    queryFn: () => api.getReservationInvoices(propertyId, reservationId),
    enabled: Boolean(propertyId && reservationId) && canReadFolio,
  });
  const activeInvoiceId = activeInvoiceIdFromList(
    reservationInvoicesQ.data?.body,
    `${reservationId}:GUEST`,
  );

  const invoiceQ = useQuery({
    queryKey: ['invoice', propertyId, activeInvoiceId],
    queryFn: () => api.getInvoice(propertyId, activeInvoiceId!),
    enabled: Boolean(activeInvoiceId),
  });
  const invoiceBuyerQ = useQuery({
    queryKey: ['invoice-buyer', propertyId, activeInvoiceId],
    queryFn: () => api.getInvoiceBuyer(propertyId, activeInvoiceId!),
    enabled:
      Boolean(activeInvoiceId) &&
      (invoiceQ.data?.body as { snapshot?: InvoiceSnapshot } | undefined)?.snapshot?.buyer?.party ===
        'INDIVIDUAL',
  });

  const cityLedgerAccountsQ = useQuery({
    queryKey: ['city-ledger-accounts-active', propertyId],
    queryFn: () => api.fetchCityLedgerAccounts(propertyId, { status: 'active' }),
    enabled: Boolean(propertyId) && canAdjust && folioAdvancedOpen,
    retry: false,
  });

  const cityLedgerAccounts = useMemo(() => {
    if (!cityLedgerAccountsQ.isSuccess) return [];
    const body = cityLedgerAccountsQ.data?.body as {
      accounts?: Array<{ accountId: string; name: string; status: string }>;
    };
    return body?.accounts ?? [];
  }, [cityLedgerAccountsQ.data, cityLedgerAccountsQ.isSuccess]);

  const cityLedgerPickerAvailable = cityLedgerAccountsQ.isSuccess;

  useEffect(() => {
    const trimmed = companyBilledParty.trim();
    if (!trimmed || cityLedgerPickerAvailable) {
      setBilledPartyHint(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.validateCityLedgerBilledParty(propertyId, trimmed);
        if (cancelled) return;
        const body = result.body as { ok?: boolean; billedParty?: string };
        if (body.ok && body.billedParty) {
          setBilledPartyHint(`Valid account: ${body.billedParty}`);
        } else {
          setBilledPartyHint('Not an active account — may still work for grandfathered labels.');
        }
      } catch {
        if (!cancelled) setBilledPartyHint(null);
      }
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [companyBilledParty, cityLedgerPickerAvailable, propertyId]);

  const folioLive = folioQ.isSuccess && paymentsQ.isSuccess;
  const ledgerCurrency = folioQ.data?.ledgerCurrency ?? fxRatesQ.data?.ledgerCurrency ?? 'USD';
  const chargeMinor = parseAmountToMinor(chargeAmount);
  const authMinor = parseAmountToMinor(authAmount);
  const fxAmountMinor = parseAmountToMinor(fxAmount);
  const fxRateTrimmed = fxRate.trim();
  const fxRateValid = fxRateTrimmed !== '' && !Number.isNaN(Number(fxRateTrimmed));
  const discountTrimmed = discountValue.trim();
  const discountValueValid = discountTrimmed !== '' && !Number.isNaN(Number(discountTrimmed));
  const openFxFrom = (fxRatesQ.data?.rates ?? [])
    .filter((r) => r.effectiveTo === null)
    .map((r) => r.fromCurrency);
  const payCurrencies = Array.from(new Set([ledgerCurrency, ...openFxFrom]));
  const selectedPayCurrency = payCurrency || ledgerCurrency;
  const splitReason = adjustDenied
    ? 'Requires permission folio:adjust. Ask a manager.'
    : policy.reasons.split;

  const guestProfileGst = useMemo(() => {
    const body = guestsQ.data as
      | { guests?: Record<string, { profile?: { gstBuyer?: GstBuyerFields } }> }
      | undefined;
    if (!guestRef) return undefined;
    return body?.guests?.[guestRef]?.profile?.gstBuyer;
  }, [guestsQ.data, guestRef]);
  const profileHasGstBuyer = Boolean(guestProfileGst && Object.keys(guestProfileGst).length > 0);

  function prefillBuyerFields(): GstBuyerFields {
    const company = windows.find((w) => w.kind === 'COMPANY' && w.billedParty);
    const accounts =
      (
        cityLedgerForBuyerQ.data?.body as
          | { accounts?: Array<{ accountId: string; name: string; gst?: GstBuyerFields | null }> }
          | undefined
      )?.accounts ?? [];
    const account = company
      ? accounts.find((a) => a.accountId === company.billedParty || a.name === company.billedParty)
      : undefined;
    return { ...(account?.gst ?? guestProfileGst ?? {}) };
  }

  function buyerPayloadFields(): Record<string, string> | null {
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(buyerFields)) {
      if (typeof value === 'string' && value.trim()) fields[key] = value.trim();
    }
    if (buyerType === 'REGISTERED') {
      const code = gstinStateCode(fields.gstin ?? '');
      if (code) fields.stateCode = code;
    }
    return Object.keys(fields).length > 0 ? fields : null;
  }

  const sellerGstin = sellerGstinFromRegistrations(
    configKeys?.find((k) => k.key === 'pms.tax.registrations')?.value,
  ).gstin;
  const nonPaymentTotalMinor = (folioQ.data?.lines ?? []).reduce((sum, line) => {
    if (line.source === 'PAYMENT') return sum;
    return sum + (line.ledgerAmountMinor ?? line.amountMinor ?? 0);
  }, 0);
  const showUnregisteredNameWarning =
    buyerOpen &&
    buyerType === 'UNREGISTERED' &&
    ledgerCurrency === 'INR' &&
    nonPaymentTotalMinor >= UNREGISTERED_BUYER_NAME_ADDRESS_THRESHOLD_MINOR &&
    !buyerFields.legalName?.trim() &&
    !buyerFields.address?.trim();

  const fold = useMemo(() => {
    const lines = (folioQ.data?.lines ?? []) as FolioLine[];
    return foldFolioLines(
      lines.map((l) => ({
        ...l,
        taxOf: l.taxOf ?? null,
        taxRuleId: l.taxRuleId ?? null,
      })),
    );
  }, [folioQ.data?.lines]);

  const queued = useMemo(() => {
    return partitionQueuedByReservation(queuedCommands.entries(), reservationId);
  }, [reservationId, message, folioQ.dataUpdatedAt, paymentsQ.dataUpdatedAt]);

  const payments = paymentsQ.data?.payments ?? [];
  const held = heldAmount(payments, 'STAY');
  const damageHeld = heldAmount(payments, 'DAMAGE');
  const balanceMinor = folioQ.data?.balanceMinor;
  const windows = folioQ.data?.windows ?? [];
  const buyerSourceNote = buyerOpen
    ? windows.some((w) => w.kind === 'COMPANY')
      ? 'Prefilled from the company account when it has GST details. You can edit every field.'
      : guestProfileGst
        ? 'Prefilled from the guest profile. You can edit every field.'
        : null
    : null;
  const openWindows = windows.filter((w) => w.status === 'OPEN');
  const guestWindowId =
    windows.find((w) => w.kind === 'GUEST')?.folioWindowId ?? `${reservationId}:GUEST`;
  const reservationTerminal = TERMINAL_STATUSES.has(reservationQ.data?.status ?? '');
  const reservationStatus = reservationQ.data?.status ?? null;
  const showDraftBill =
    canReadFolio &&
    (reservationStatus === 'checked_in' || reservationStatus === 'checked_out');
  const invoiceReadsLive =
    readState(folioQ) === 'live' && readState(reservationQ) === 'live';
  const canGenerateInvoice =
    canPost &&
    invoiceReadsLive &&
    folioQ.isSuccess &&
    reservationQ.isSuccess &&
    (reservationStatus === 'checked_in' || reservationStatus === 'checked_out') &&
    reservationInvoicesQ.isSuccess &&
    !activeInvoiceId &&
    ((balanceMinor ?? 0) === 0 || invoiceAllowPending);
  const noPost = Boolean(folioQ.data?.noPost);
  const stayAuthorized = payments.some(
    (p) => p.status === 'authorized' && (p.purpose ?? 'STAY') === 'STAY',
  );
  const showCaptureDue =
    canPost && (captureDueRetry || (stayAuthorized && (balanceMinor ?? 0) > 0));

  function windowCloseDisabled(w: {
    kind: string;
    status: string;
    balanceMinor: number;
  }): boolean {
    if (w.status !== 'OPEN') return true;
    if (w.balanceMinor !== 0) return true;
    if (w.kind === 'GUEST' && !reservationTerminal) return true;
    return false;
  }

  function transferDestsFor(sourceWindowId: string | undefined) {
    return openWindows.filter((w) => w.folioWindowId !== sourceWindowId);
  }

  function invalidateFolioMoneyCaches() {
    void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    void queryClient.invalidateQueries({
      queryKey: ['folio-payments', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({
      queryKey: ['reservation-proforma', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({
      queryKey: ['draft-bill', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({
      queryKey: ['folio-hold', propertyId, reservationId],
    });
    void queryClient.invalidateQueries({ queryKey: ['open-folios', propertyId] });
    void queryClient.invalidateQueries({
      queryKey: ['reservation', propertyId, reservationId],
    });
  }

  const moveCandidateLines = useMemo(() => {
    return fold.roots
      .map((n) => n.line)
      .filter((line) => folioLineSourceGroup(line) != null);
  }, [fold.roots]);

  const moveChargeCodes = useMemo(() => {
    const codes = new Set<string>();
    for (const line of moveCandidateLines) codes.add(line.chargeCode);
    return [...codes].sort();
  }, [moveCandidateLines]);

  const moveFilteredLines = useMemo(() => {
    if (moveSelectBy === 'charge_code') {
      if (!moveChargeCode) return [];
      return moveCandidateLines.filter((l) => l.chargeCode === moveChargeCode);
    }
    return moveCandidateLines.filter((l) => folioLineSourceGroup(l) === moveSourceGroup);
  }, [moveCandidateLines, moveSelectBy, moveChargeCode, moveSourceGroup]);

  function selectMoveLines(lines: FolioLine[]) {
    setMoveSelectedIds(lines.map((l) => l.folioLineId));
  }

  const moveSelectedLines = useMemo(() => {
    const selected = new Set(moveSelectedIds);
    return moveFilteredLines.filter((l) => selected.has(l.folioLineId));
  }, [moveFilteredLines, moveSelectedIds]);

  const moveTotalMinor = useMemo(() => {
    const nodeById = new Map(fold.roots.map((n) => [n.line.folioLineId, n]));
    return moveSelectedLines.reduce((sum, l) => {
      const taxMinor = (nodeById.get(l.folioLineId)?.taxes ?? []).reduce(
        (t, n) => t + n.line.ledgerAmountMinor,
        0,
      );
      return sum + l.ledgerAmountMinor + taxMinor;
    }, 0);
  }, [moveSelectedLines, fold.roots]);

  const moveDestOptions = useMemo(() => {
    const open = windows.filter((w) => w.status === 'OPEN');
    const sourceIds = new Set(moveSelectedLines.map((l) => l.folioWindowId ?? ''));
    if (sourceIds.size === 1) {
      const only = [...sourceIds][0];
      const rest = open.filter((w) => w.folioWindowId !== only);
      if (rest.length > 0) return rest;
    }
    return open;
  }, [windows, moveSelectedLines]);
  const moveDestEffective =
    (moveDestWindowId && moveDestOptions.some((w) => w.folioWindowId === moveDestWindowId)
      ? moveDestWindowId
      : '') ||
    moveDestOptions.find((w) => w.kind !== 'GUEST')?.folioWindowId ||
    moveDestOptions[0]?.folioWindowId ||
    '';

  const splitLineOptions = useMemo(() => {
    const blocked = new Set([
      'SPLIT_REVERSAL',
      'TRANSFER_REVERSAL',
      'CHARGEBACK',
      'CHARGEBACK_FEE',
      'FX_GAIN',
      'FX_LOSS',
      'PAYMENT',
      'PAYMENT_REFUND',
      'TAX',
    ]);
    return fold.roots
      .map((n) => n.line)
      .filter(
        (l) =>
          l.taxOf == null &&
          l.paymentId == null &&
          l.ledgerAmountMinor > 0 &&
          !(l.source != null && blocked.has(l.source)),
      );
  }, [fold.roots]);

  const equalSplitPreview = useMemo(() => {
    if (splitMode !== 'equal' || !splitLineId) return null;
    const source = ((folioQ.data?.lines ?? []) as FolioLine[]).find(
      (l) => l.folioLineId === splitLineId,
    );
    if (!source) return null;
    const sourceMinor = source.ledgerAmountMinor;
    if (!Number.isInteger(sourceMinor) || sourceMinor <= 0) return null;
    const n = splitParts.length;
    if (n < 2 || n > FOLIO_SPLIT_MAX) return null;
    return allocate(
      sourceMinor,
      Array.from({ length: n }, () => 1),
      { policy: 'LAST' },
    );
  }, [splitMode, splitLineId, splitParts.length, folioQ.data?.lines]);

  function splitPayload() {
    const n = splitParts.length;
    if (n < 2 || n > FOLIO_SPLIT_MAX) {
      throw new Error('split_parts_out_of_range');
    }
    let amounts: number[];
    if (splitMode === 'equal') {
      if (!equalSplitPreview) throw new Error('invalid_amount');
      amounts = equalSplitPreview;
    } else {
      amounts = splitParts.map((p) => {
        const minor = parseAmountToMinor(p.amountMajor);
        if (minor == null) throw new Error('invalid_amount');
        return minor;
      });
    }
    return {
      splits: amounts.map((amountMinor, i) => ({
        folioLineId: `${splitLineId}:${i}`,
        amountMinor,
        folioWindowId: splitParts[i]?.folioWindowId || guestWindowId,
      })),
    };
  }

  const addCharge = useFolioActionMutation({
    fallback: 'Charge failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_charge') {
        setMessage(policy.reasons.charge ?? 'Charge refused.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!policy.canPostCharge) throw new Error('policy_blocked_charge');
      const amountMinor = parseAmountToMinor(chargeAmount);
      if (amountMinor == null) throw new Error('invalid_amount');
      return api.addFolioLine(
        propertyId,
        reservationId,
        { chargeCode, amountMinor },
        chargeOpId,
      );
    },
    onSuccess: (result) => {
      if (isQueuedResult(result)) {
        setQueuedNotice(queuedWriteCopy());
      } else {
        setSettledNotice('Charge posted.');
      }
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  const authorize = useFolioActionMutation({
    fallback: 'Authorize failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_pay') {
        setMessage(policy.reasons.pay ?? 'Authorize refused.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!policy.canPay) throw new Error('policy_blocked_pay');
      const amountMinor = parseAmountToMinor(authAmount);
      if (amountMinor == null) throw new Error('invalid_amount');
      const opId = `${authOpId}:${authPurpose}:${amountMinor}:${selectedPayCurrency}`;
      return api.authorizePayment(
        propertyId,
        reservationId,
        {
          paymentId: `pay_${opId}`,
          amountMinor,
          purpose: authPurpose,
          ...(selectedPayCurrency !== ledgerCurrency ? { currency: selectedPayCurrency } : {}),
        },
        opId,
      );
    },
    onSuccess: () => {
      setSettledNotice('Card authorized.');
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
    },
  });

  async function submitForfeit() {
    const payment = (paymentsQ.data?.payments ?? []).find((p) => p.paymentId === forfeitPaymentId);
    if (!payment) return;
    const holdMinor = payment.amountMinor - (payment.capturedAmountMinor ?? 0);
    const typed = parseAmountToMinor(forfeitAmount);
    const amountMinor = forfeitPostedMinor ?? typed;
    if (amountMinor == null || amountMinor <= 0 || amountMinor > holdMinor) {
      setForfeitNote('Enter an amount up to the hold.');
      return;
    }
    const lineOp = `damage-forfeit:${payment.paymentId}:${amountMinor}:line`;
    const captureOp = `damage-forfeit:${payment.paymentId}:${amountMinor}:capture`;
    setForfeitPending(true);
    setForfeitNote(null);
    let linePosted = forfeitPostedMinor != null;
    try {
      if (!linePosted) {
        const posted = await api.addFolioLine(
          propertyId,
          reservationId,
          { chargeCode: 'DAMAGE', amountMinor },
          lineOp,
        );
        if (isQueuedResult(posted)) {
          setQueuedNotice(queuedWriteCopy());
          setForfeitPaymentId(null);
          return;
        }
        linePosted = true;
        setForfeitPostedMinor(amountMinor);
      }
      await api.capturePayment(propertyId, payment.paymentId, { amountMinor }, captureOp);
      setSettledNotice('Damage deposit forfeited.');
      setForfeitPaymentId(null);
      setForfeitPostedMinor(null);
      setForfeitNote(null);
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({ queryKey: ['folio-payments', propertyId, reservationId] });
      void queryClient.invalidateQueries({ queryKey: ['open-shift', propertyId] });
    } catch (err) {
      if (linePosted) {
        setForfeitNote(
          'The damage charge was posted, but capturing the hold failed. Retry capture only.',
        );
      } else {
        setForfeitNote(classifiedUserMessage(asClassified(err), { fallback: 'Forfeit failed', fmt }));
      }
    } finally {
      setForfeitPending(false);
    }
  }

  const chargeback = useFolioActionMutation({
    fallback: 'Chargeback failed',
    setMessage,
    mutationFn: () => {
      const feeLedgerMinor = Math.round(Number(chargebackFee) * 100);
      return api.recordChargeback(
        propertyId,
        chargebackPaymentId,
        { feeLedgerMinor, reason: chargebackReason },
        `cb:${chargebackPaymentId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('Chargeback recorded.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
    },
  });

  const fxAdjust = useFolioActionMutation({
    fallback: 'FX adjustment failed',
    setMessage,
    mutationFn: () => {
      const amountMinor = parseAmountToMinor(fxAmount);
      if (amountMinor == null) throw new Error('invalid_amount');
      return api.postFxAdjustment(
        propertyId,
        reservationId,
        {
          folioWindowId: guestWindowId,
          kind: fxKind,
          amountMinor,
          reason: fxReason,
        },
        `fxadj:${reservationId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('FX adjustment posted.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  const createFx = useFolioActionMutation({
    fallback: 'FX rate create failed',
    setMessage,
    mutationFn: () => {
      if (!fxRateValid) throw new Error('invalid_fx_rate');
      return api.createFxRate(
        propertyId,
        {
          quoteId: crypto.randomUUID(),
          fromCurrency: fxFrom,
          toCurrency: ledgerCurrency,
          rate: fxRateTrimmed,
          effectiveFrom: Date.now(),
        },
        `fxcreate:${propertyId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('FX rate created.');
      void queryClient.invalidateQueries({ queryKey: ['fx-rates', propertyId] });
    },
  });

  const capture = useFolioActionMutation({
    fallback: 'Capture failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_pay') {
        setMessage(policy.reasons.pay ?? 'Capture refused.');
        return true;
      }
      return false;
    },
    mutationFn: (input: { paymentId: string; amountMinor: number; opId: string }) => {
      if (!policy.canPay) throw new Error('policy_blocked_pay');
      return api.capturePayment(
        propertyId,
        input.paymentId,
        { amountMinor: input.amountMinor },
        input.opId,
      );
    },
    onSuccess: () => {
      setSettledNotice('Capture posted.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
      void queryClient.invalidateQueries({ queryKey: ['open-shift', propertyId] });
    },
  });

  const split = useFolioActionMutation({
    fallback: 'Split failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_split') {
        setMessage(splitReason ?? 'Split refused.');
        return true;
      }
      if (err instanceof Error && err.message === 'split_parts_out_of_range') {
        setMessage(`Split supports 2–${FOLIO_SPLIT_MAX} parts.`);
        return true;
      }
      if (err instanceof Error && err.message === 'invalid_amount') {
        setMessage('Enter a valid amount for each part.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!canSplit) throw new Error('policy_blocked_split');
      const opId = `split:${reservationId}:${splitLineId}:${crypto.randomUUID()}`;
      return api.splitFolioLine(propertyId, splitLineId, splitPayload(), opId);
    },
    onSuccess: () => {
      setSettledNotice('Split posted.');
      invalidateFolioMoneyCaches();
    },
  });

  const splitPayment = useFolioActionMutation({
    fallback: 'Split payment failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_split') {
        setMessage(splitReason ?? 'Split refused.');
        return true;
      }
      if (err instanceof Error && err.message === 'split_parts_out_of_range') {
        setMessage(`Split supports 2–${FOLIO_SPLIT_MAX} parts.`);
        return true;
      }
      if (err instanceof Error && err.message === 'invalid_amount') {
        setMessage('Enter a valid amount for each part.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!canSplit) throw new Error('policy_blocked_split');
      const opId = `splitpay:${reservationId}:${splitLineId}:${crypto.randomUUID()}`;
      return api.splitFolioLine(propertyId, splitLineId, splitPayload(), opId);
    },
    onSuccess: () => {
      setSettledNotice('Payment split posted.');
      invalidateFolioMoneyCaches();
    },
  });

  const checkOut = useFolioActionMutation({
    fallback: 'Checkout failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_checkout') {
        setMessage(policy.reasons.checkout ?? 'Checkout unavailable.');
        return true;
      }
      return false;
    },
    mutationFn: async (overrideBalance: boolean) => {
      if (!policy.canCheckout) throw new Error('policy_blocked_checkout');
      if (invoiceGenMode === 'Automatically') {
        const gen = await generateInvoiceForFolio(`invoice:checkout:${reservationId}`, {
          generatedBy: 'checkout',
        });
        if (invoiceIdFromGenerateResult(gen)) {
          void queryClient.invalidateQueries({ queryKey: reservationInvoicesKey });
        }
      }
      return api.checkOut(
        propertyId,
        reservationId,
        `checkout:${reservationId}`,
        overrideBalance ? { overrideBalance: true } : undefined,
      );
    },
    onSuccess: (result) => {
      if (isQueuedResult(result)) {
        setQueuedNotice('Checkout queued — applies when the connection restores.');
      } else {
        const autoCapture =
          result.body &&
          typeof result.body === 'object' &&
          'autoCapture' in result.body
            ? (result.body as { autoCapture?: string }).autoCapture
            : undefined;
        if (autoCapture === 'failed') {
          setCaptureDueRetry(true);
          setMessage('Checkout succeeded but auto-capture failed. Retry capture-due.');
        } else {
          setSettledNotice('Checked out.');
        }
        if (autoCapture === 'captured') {
          void queryClient.invalidateQueries({
            queryKey: ['folio', propertyId, reservationId],
          });
          void queryClient.invalidateQueries({
            queryKey: ['folio-payments', propertyId, reservationId],
          });
        }
      }
      void queryClient.invalidateQueries({
        queryKey: ['reservation', propertyId, reservationId],
      });
      if (!isQueuedResult(result)) {
        void queryClient.invalidateQueries({ queryKey: ['board'] });
        void queryClient.invalidateQueries({ queryKey: ['front-desk-tape', propertyId] });
        void queryClient.invalidateQueries({ queryKey: ['front-desk-free', propertyId] });
        void queryClient.invalidateQueries({ queryKey: ['front-desk-available', propertyId] });
      }
    },
  });

  const closeWindow = useFolioActionMutation({
    fallback: 'Close window failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'close_cancelled') return true;
      return false;
    },
    mutationFn: (folioWindowId: string) => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      return api.closeFolioWindow(
        propertyId,
        folioWindowId,
        `close-win:${folioWindowId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('Window closed.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  const reopenWindow = useFolioActionMutation({
    fallback: 'Reopen window failed',
    setMessage,
    mutationFn: (folioWindowId: string) => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      return api.reopenFolioWindow(
        propertyId,
        folioWindowId,
        `reopen-win:${folioWindowId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('Window reopened.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  const openCompany = useFolioActionMutation({
    fallback: 'Open company folio failed',
    setMessage,
    mutationFn: () => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      return api.openFolioWindow(
        propertyId,
        reservationId,
        { kind: 'COMPANY', billedParty: companyBilledParty.trim() || undefined },
        `open-co:${reservationId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('COMPANY window opened.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  const transferLine = useFolioActionMutation<
    FolioTransferResult,
    { folioLineId: string; destinationFolioWindowId: string }
  >({
    fallback: 'Transfer failed',
    setMessage,
    mutationFn: (input) => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      return api.transferFolioLine(
        propertyId,
        input.folioLineId,
        { destinationFolioWindowId: input.destinationFolioWindowId },
        `xfer:${input.folioLineId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: (result, input) => {
      const destWindow = windows.find((w) => w.folioWindowId === input.destinationFolioWindowId);
      const destIsCompany = destWindow?.kind === 'COMPANY';
      if (destIsCompany && result.cityLedgerSynced === true) {
        setSettledNotice('Charge transferred.');
      } else if (destIsCompany) {
        setSettledNotice('Moved to company folio.');
      } else {
        setSettledNotice('Charge transferred.');
      }
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  const moveCharges = useFolioActionMutation<
    { ok: true; results: Array<{ reverseFolioLineId: string; destFolioLineId: string }> },
    void
  >({
    fallback: 'Move charges failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_adjust') {
        setMessage('Requires permission folio:adjust. Ask a manager.');
        return true;
      }
      if (err instanceof Error && err.message === 'move_none_selected') {
        setMessage('Select at least one charge to move.');
        return true;
      }
      if (err instanceof Error && err.message === 'move_limit_exceeded') {
        setMessage(`Select at most ${FOLIO_TRANSFER_BULK_MAX} charges.`);
        return true;
      }
      if (err instanceof Error && err.message === 'move_no_dest') {
        setMessage('Pick a destination window.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      const folioLineIds = [...moveSelectedIds].sort();
      if (folioLineIds.length === 0) throw new Error('move_none_selected');
      if (folioLineIds.length > FOLIO_TRANSFER_BULK_MAX) throw new Error('move_limit_exceeded');
      const destinationFolioWindowId = moveDestEffective;
      if (!destinationFolioWindowId) throw new Error('move_no_dest');
      return api.transferFolioLines(
        propertyId,
        { folioLineIds, destinationFolioWindowId },
        `xfer-bulk:${reservationId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('Charges moved.');
      invalidateFolioMoneyCaches();
    },
  });

  const voidPay = useFolioActionMutation({
    fallback: 'Void failed',
    setMessage,
    mutationFn: (paymentId: string) => {
      if (!canPost) throw new Error('policy_blocked_post');
      return api.voidPayment(
        propertyId,
        paymentId,
        `void:${paymentId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: (_data, paymentId) => {
      const voided = (paymentsQ.data?.payments ?? []).find((p) => p.paymentId === paymentId);
      setSettledNotice(voided?.purpose === 'DAMAGE' ? 'Damage deposit released.' : 'Payment voided.');
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
    },
  });

  const reconcilePay = useFolioActionMutation({
    fallback: 'Reconcile failed',
    setMessage,
    mutationFn: (input: { paymentId: string; outcome: 'authorized' | 'declined' }) => {
      if (!policy.canPay) throw new Error('policy_blocked_pay');
      return api.reconcilePayment(
        propertyId,
        input.paymentId,
        { outcome: input.outcome },
        `reconcile:${input.paymentId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: (_data, input) => {
      setSettledNotice(
        input.outcome === 'authorized' ? 'Payment marked authorized.' : 'Payment marked declined.',
      );
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
    },
  });

  const refundPay = useFolioActionMutation({
    fallback: 'Refund failed',
    setMessage,
    mutationFn: ({
      paymentId,
      amountMinor,
      reference,
    }: {
      paymentId: string;
      amountMinor: number;
      reference?: string;
    }) => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      const trimmed = reference?.trim() ?? '';
      if (trimmed && !UPI_REFERENCE_RE.test(trimmed)) {
        throw new ClassifiedError({
          class: 'client_error',
          status: 422,
          body: { error: 'invalid_upi_reference' },
          retryAfterMs: null,
        });
      }
      return api.refundPayment(
        propertyId,
        paymentId,
        amountMinor,
        `refund:${paymentId}:${crypto.randomUUID()}`,
        trimmed || undefined,
      );
    },
    onSuccess: () => {
      setSettledNotice('Payment refunded.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
      void queryClient.invalidateQueries({ queryKey: ['open-shift', propertyId] });
    },
  });

  const discount = useFolioActionMutation({
    fallback: 'Discount failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'discount_reason_required') {
        setMessage('Discount requires a reason.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!canAdjust) throw new Error('policy_blocked_adjust');
      const reason = discountReason.trim();
      if (!reason) throw new Error('discount_reason_required');
      if (!discountValueValid) throw new Error('invalid_discount_value');
      const sourceId = discountLineId || splitLineId;
      const parsed = Number(discountTrimmed);
      const payload = {
        kind: discountKind,
        reason,
        ...(discountKind === 'percent'
          ? { bps: Math.round(parsed * 100) }
          : { amountMinor: Math.round(parsed * 100) }),
      };
      if (!sourceId) {
        return api.postStayDiscount(
          propertyId,
          reservationId,
          {
            ...payload,
            folioLineId: `${reservationId}:stay-disc:${crypto.randomUUID()}`,
          },
          `stay-disc:${reservationId}:${crypto.randomUUID()}`,
        );
      }
      return api.postDiscount(
        propertyId,
        sourceId,
        {
          ...payload,
          folioLineId: `${sourceId}:disc:${crypto.randomUUID()}`,
        },
        `disc:${sourceId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setSettledNotice('Discount posted.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
    },
  });

  function invoiceIdFromGenerateResult(result: {
    body: unknown;
    classified: { class: string; status?: number; body?: unknown };
  }): string | null {
    const body = result.body;
    if (body && typeof body === 'object' && 'invoiceId' in body) {
      const id = (body as { invoiceId?: unknown }).invoiceId;
      if (typeof id === 'string' && id.length > 0) return id;
    }
    return null;
  }

  async function generateInvoiceForFolio(
    idempotencyKey?: string,
    extra?: {
      generatedBy?: 'checkout' | 'desk';
      buyer?: { type: 'REGISTERED' | 'UNREGISTERED'; fields: Record<string, string> } | null;
    },
  ) {
    try {
      return await api.generateInvoice(propertyId, {
        reservationId,
        idempotencyKey,
        ...(extra?.generatedBy ? { generatedBy: extra.generatedBy } : {}),
        ...(extra && 'buyer' in extra ? { buyer: extra.buyer } : {}),
      });
    } catch (err) {
      if (err instanceof ClassifiedError) {
        const body = err.classified.body;
        if (
          err.classified.status === 409 &&
          body &&
          typeof body === 'object' &&
          'error' in body &&
          (body as { error?: string }).error === 'invoice_already_exists' &&
          'invoiceId' in body &&
          typeof (body as { invoiceId?: unknown }).invoiceId === 'string'
        ) {
          return { classified: err.classified, body };
        }
      }
      throw err;
    }
  }

  const generateInv = useFolioActionMutation<
    Awaited<ReturnType<typeof generateInvoiceForFolio>>,
    { buyer: { type: 'REGISTERED' | 'UNREGISTERED'; fields: Record<string, string> } | null }
  >({
    fallback: 'Invoice generation failed',
    setMessage,
    mutationFn: (vars) =>
      generateInvoiceForFolio(`invoice:desk:${reservationId}:${crypto.randomUUID()}`, {
        generatedBy: 'desk',
        buyer: vars.buyer,
      }),
    onSuccess: (result) => {
      const invoiceId = invoiceIdFromGenerateResult(result);
      if (invoiceId) {
        setBuyerOpen(false);
        const body = result.body as { error?: string } | undefined;
        setSettledNotice(
          body?.error === 'invoice_already_exists'
            ? classifiedUserMessage(
                { ...result.classified, body: result.body } as Parameters<
                  typeof classifiedUserMessage
                >[0],
                { fallback: 'Invoice opened.', fmt },
              )
            : 'Invoice opened.',
        );
        void queryClient.invalidateQueries({ queryKey: reservationInvoicesKey });
        void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
        void queryClient.invalidateQueries({ queryKey: ['invoice', propertyId, invoiceId] });
        void queryClient.invalidateQueries({ queryKey: ['invoice-buyer', propertyId, invoiceId] });
      } else {
        setMessage('Invoice generation failed.');
      }
    },
  });

  const voidInv = useFolioActionMutation({
    fallback: 'Void invoice failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'void_reason_required') {
        setMessage('Give a reason to void this invoice.');
        return true;
      }
      if (err instanceof Error && err.message === 'policy_blocked_reverse') {
        setMessage('Requires permission folio:reverse. Ask a manager.');
        return true;
      }
      return false;
    },
    mutationFn: (reason: string) => {
      if (!activeInvoiceId) throw new Error('no_active_invoice');
      if (!canReverse) throw new Error('policy_blocked_reverse');
      const trimmed = reason.trim();
      if (!trimmed) throw new Error('void_reason_required');
      return api.voidInvoice(propertyId, activeInvoiceId, {
        reason: trimmed,
        idempotencyKey: `void:${activeInvoiceId}:${crypto.randomUUID()}`,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: reservationInvoicesKey });
      void queryClient.removeQueries({ queryKey: ['invoice', propertyId, activeInvoiceId] });
      setVoidInvoiceReason('');
      setSettledNotice('Invoice voided.');
      invalidateFolioMoneyCaches();
    },
  });

  const captureDueHolds = useFolioActionMutation({
    fallback: 'Capture-due failed',
    setMessage,
    mutationFn: () => {
      if (!canPost) throw new Error('policy_blocked_post');
      return api.captureDue(
        propertyId,
        reservationId,
        `capture-due:${reservationId}:${crypto.randomUUID()}`,
      );
    },
    onSuccess: () => {
      setCaptureDueRetry(false);
      setSettledNotice('Due holds captured.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['folio-payments', propertyId, reservationId],
      });
    },
  });

  const toggleNoPost = useFolioActionMutation({
    fallback: 'No-post update failed',
    setMessage,
    mutationFn: () => {
      if (!canWrite) throw new Error('policy_blocked_write');
      return api.updateFrontOffice(
        propertyId,
        reservationId,
        `no-post:${reservationId}:${crypto.randomUUID()}`,
        { noPost: !noPost },
      );
    },
    onSuccess: (result) => {
      if (isQueuedResult(result)) {
        setQueuedNotice(queuedWriteCopy());
      } else {
        setSettledNotice(noPost ? 'No-post cleared.' : 'No-post set.');
      }
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['reservation', propertyId, reservationId],
      });
    },
  });

  const guestState = guestRef ? guestsQ.data?.states[guestRef] : undefined;
  const guestResolved = guestState?.kind === 'resolved';
  const propertyTz = propertyQ.data?.property?.timeZone ?? 'UTC';
  const businessDate = propertyLocalToday(propertyTz);
  const showRemainingNightsWarn =
    reservationQ.data?.departureDate != null &&
    businessDate != null &&
    reservationQ.data.departureDate > businessDate &&
    policy.canCheckout;

  const earlyDepart = useFolioActionMutation({
    fallback: 'Early depart failed',
    setMessage,
    onLocalError: (err) => {
      if (err instanceof Error && err.message === 'policy_blocked_early_depart') {
        setMessage('Early depart unavailable.');
        return true;
      }
      return false;
    },
    mutationFn: () => {
      if (!showRemainingNightsWarn) throw new Error('policy_blocked_early_depart');
      return api.earlyDepart(propertyId, reservationId, `early-depart:${reservationId}`);
    },
    onSuccess: () => {
      setSettledNotice('Stay shortened to today. Guest remains in house until checkout.');
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, reservationId] });
      void queryClient.invalidateQueries({
        queryKey: ['reservation', propertyId, reservationId],
      });
      void queryClient.invalidateQueries({ queryKey: ['board'] });
    },
  });

  function refundRemainingMinor(p: FolioPaymentRow): number {
    const capturedBase = p.capturedAmountMinor ?? p.amountMinor;
    const refundedBase = p.refundedAmountMinor ?? 0;
    return Math.max(0, capturedBase - refundedBase);
  }

  const settlementRefundCandidates = useMemo(
    () =>
      payments.filter(
        (p) =>
          p.status === 'captured' &&
          refundRemainingMinor(p) > 0 &&
          (p.tenderType === 'CASH' || p.tenderType === 'UPI' || p.tenderType === 'CARD'),
      ),
    [payments],
  );

  const checkedOutToday =
    reservationQ.data?.status === 'checked_out' &&
    businessDate != null &&
    reservationQ.data.checkedOutBusinessDate === businessDate;

  const showCancelSettlement =
    canReverse &&
    (Boolean(activeInvoiceId) || reservationQ.data?.status === 'checked_out');

  function openSettlementCancelDialog() {
    const preselected = settlementRefundCandidates
      .filter((p) => p.tenderType === 'CASH' || p.tenderType === 'UPI')
      .map((p) => p.paymentId);
    setSettlementCancelSelectedIds(preselected);
    setSettlementCancelReason('');
    setSettlementCancelReopen(false);
    settlementCancelSessionRef.current = null;
    setSettlementCancelCanRetry(false);
    setSettlementCancelOpen(true);
  }

  function buildSettlementCancelSession(): NonNullable<typeof settlementCancelSessionRef.current> {
    const runUuid = crypto.randomUUID();
    const reason = settlementCancelReason.trim();
    const steps: NonNullable<typeof settlementCancelSessionRef.current>['steps'] = [];
    if (activeInvoiceId) {
      steps.push({
        kind: 'void',
        invoiceId: activeInvoiceId,
        opId: `settlement-cancel:${reservationId}:void:${runUuid}`,
      });
    }
    for (const paymentId of settlementCancelSelectedIds) {
      const payment = settlementRefundCandidates.find((p) => p.paymentId === paymentId);
      if (!payment) continue;
      const amountMinor = refundRemainingMinor(payment);
      if (amountMinor <= 0) continue;
      steps.push({
        kind: 'refund',
        paymentId,
        amountMinor,
        opId: `settlement-cancel:${reservationId}:refund:${paymentId}:${runUuid}`,
      });
    }
    const reopenStay = settlementCancelReopen && checkedOutToday;
    if (reopenStay) {
      steps.push({
        kind: 'undo',
        opId: `settlement-cancel:${reservationId}:undo:${runUuid}`,
      });
    }
    return { reason, reopenStay, steps, nextIndex: 0 };
  }

  async function runSettlementCancelFrom(session: NonNullable<typeof settlementCancelSessionRef.current>) {
    setSettlementCancelPending(true);
    setMessage(null);
    try {
      for (let i = session.nextIndex; i < session.steps.length; i++) {
        const step = session.steps[i]!;
        session.nextIndex = i;
        settlementCancelSessionRef.current = { ...session };
        try {
          if (step.kind === 'void') {
            await api.voidInvoice(propertyId, step.invoiceId, {
              reason: session.reason,
              idempotencyKey: step.opId,
            });
            void queryClient.invalidateQueries({ queryKey: reservationInvoicesKey });
            void queryClient.removeQueries({
              queryKey: ['invoice', propertyId, step.invoiceId],
            });
          } else if (step.kind === 'refund') {
            await api.refundPayment(propertyId, step.paymentId, step.amountMinor, step.opId);
          } else {
            await api.undoCheckOut(propertyId, reservationId, step.opId, {
              reason: session.reason,
            });
          }
          session.nextIndex = i + 1;
          settlementCancelSessionRef.current = { ...session };
        } catch (err) {
          setSettlementCancelCanRetry(true);
          setMessage(
            classifiedUserMessage(asClassified(err), {
              fallback: 'Cancel settlement failed',
              fmt,
            }),
          );
          return;
        }
      }
      invalidateFolioMoneyCaches();
      if (session.reopenStay) {
        void queryClient.invalidateQueries({ queryKey: ['board'] });
        void queryClient.invalidateQueries({ queryKey: ['front-desk-tape', propertyId] });
        void queryClient.invalidateQueries({ queryKey: ['front-desk-available', propertyId] });
      }
      const notice = session.reopenStay
        ? 'Settlement cancelled. Stay reopened.'
        : 'Settlement cancelled.';
      setSettledNotice(notice);
      settlementCancelSessionRef.current = null;
      setSettlementCancelCanRetry(false);
      setSettlementCancelOpen(false);
      setSettlementCancelConfirmOpen(false);
    } finally {
      setSettlementCancelPending(false);
    }
  }

  function startSettlementCancel() {
    if (!canReverse) {
      setMessage('Requires permission folio:reverse. Ask a manager.');
      return;
    }
    const reason = settlementCancelReason.trim();
    if (!reason) {
      setMessage('Give a reason to cancel the settlement.');
      return;
    }
    const session = buildSettlementCancelSession();
    if (session.steps.length === 0) {
      setMessage('Nothing to cancel on this settlement.');
      return;
    }
    settlementCancelSessionRef.current = session;
    setSettlementCancelOpen(false);
    setSettlementCancelConfirmOpen(true);
  }

  function confirmSettlementCancel() {
    setSettlementCancelConfirmOpen(false);
    const session = settlementCancelSessionRef.current;
    if (!session) return;
    void runSettlementCancelFrom(session);
  }

  function retrySettlementCancel() {
    const session = settlementCancelSessionRef.current;
    if (!session) return;
    void runSettlementCancelFrom(session);
  }

  const regCardLabels = useRegCardLabels(reservationQ.data);
  const roomCode = (() => {
    const roomId = reservationQ.data?.roomId;
    if (!roomId) return undefined;
    const code = roomsQ.data?.rooms.find((r) => r.roomId === roomId)?.code;
    return code && code.length > 0 ? code : undefined;
  })();
  const hasRoomLabel = !reservationQ.data?.roomId || roomCode != null;
  const canPrint = reservationQ.isSuccess && guestResolved && hasRoomLabel;
  const editorDisabled =
    writeDenied ||
    Boolean(reservationQ.data && TERMINAL_STATUSES.has(reservationQ.data.status));
  const chargeCodes = (chargeCodesQ.data?.codes ?? []) as Array<{ code: string; name: string }>;

  const tenderPayments = useMemo(
    () =>
      payments.filter(
        (p) => p.status === 'authorized' || p.status === 'captured' || p.status === 'unknown',
      ),
    [payments],
  );

  const ledgerRows = useMemo(() => {
    const chargeCodesLocal = (chargeCodesQ.data?.codes ?? []) as Array<{ code: string; name: string }>;
    const tenderPayments = payments.filter(
      (p) => p.status === 'authorized' || p.status === 'captured' || p.status === 'unknown',
    );
    const rows: LedgerRow[] = [];
    const tenderById = new Map<string, FolioPaymentRow>();
    for (const p of tenderPayments) tenderById.set(p.paymentId, p);
    for (const node of fold.roots) {
      const line = node.line;
      if (line.paymentId != null && tenderById.has(line.paymentId)) continue;
      const rowDate = line.businessDate
        ? date(line.businessDate)
        : instantDate(line.createdAt);
      const sortKey = line.businessDate
        ? Date.parse(`${line.businessDate}T00:00:00Z`)
        : line.createdAt;
      const parentDesc = chargeDescription(line.chargeCode, chargeCodesLocal);
      rows.push({
        key: line.folioLineId,
        sortKey,
        date: rowDate,
        code: line.chargeCode,
        description: node.orphanTax ? (
          <>
            <strong className="error">Orphan tax (data defect) </strong>
            {parentDesc}
          </>
        ) : (
          parentDesc
        ),
        chargeMinor: line.ledgerAmountMinor > 0 ? line.ledgerAmountMinor : 0,
        paymentMinor: line.ledgerAmountMinor < 0 ? line.ledgerAmountMinor : 0,
      });
      for (const t of node.taxes) {
        rows.push({
          key: t.line.folioLineId,
          sortKey,
          date: rowDate,
          // The tax line's own code (CGST, SGST, TAX…) so a split levy shows each part.
          code: t.line.chargeCode,
          description: `Tax · ${parentDesc}`,
          chargeMinor: t.line.ledgerAmountMinor > 0 ? t.line.ledgerAmountMinor : 0,
          paymentMinor: 0,
        });
      }
    }
    for (const p of tenderById.values()) {
      const method = tenderMethod(p);
      rows.push({
        key: `pay-${p.paymentId}`,
        sortKey: p.createdAt,
        date: instantDate(p.createdAt),
        code: method === 'Cash' ? 'CASH' : method === 'UPI' ? 'UPI' : 'CARD',
        description:
          method === 'Cash'
            ? 'Cash payment'
            : method === 'UPI'
              ? `UPI payment · ${tenderLabel(p)}`
              : `Card payment · ${tenderLabel(p)}`,
        chargeMinor: 0,
        paymentMinor: -p.amountMinor,
      });
    }
    rows.sort((a, b) => a.sortKey - b.sortKey);
    return rows;
  }, [fold, payments, chargeCodesQ.data, date, instantDate]);

  const invoiceBody = invoiceQ.data?.body as
    | { snapshot?: InvoiceSnapshot; presentation?: Record<string, unknown> }
    | undefined;
  const invoiceSnapshot = invoiceBody?.snapshot;
  const invoicePresentation =
    invoiceSnapshot?.presentation ?? invoiceBody?.presentation;
  const showInvoiceTax = presentationFlag(invoicePresentation, 'showTaxfee');
  const invoiceTitleRaw = invoicePresentation?.title;
  const invoiceHeadingTitle =
    typeof invoiceTitleRaw === 'string' && invoiceTitleRaw.trim().length > 0
      ? invoiceTitleRaw.trim()
      : 'Invoice';
  const invoiceHeadingNumber = invoiceSnapshot?.invoiceNumber;
  const invoiceCardTitle = invoiceHeadingNumber
    ? `${invoiceHeadingTitle} ${invoiceHeadingNumber}`
    : invoiceHeadingTitle;
  const invoiceFooterRaw = invoicePresentation?.footer;
  const invoiceFooter =
    typeof invoiceFooterRaw === 'string' && invoiceFooterRaw.trim().length > 0
      ? invoiceFooterRaw.trim()
      : null;
  const invoiceRegistrations = (invoiceSnapshot?.taxRegistrations ?? []).filter((reg) => {
    if (!invoiceSnapshot?.seller?.gstin) return true;
    return (reg.label ?? '').trim().toLowerCase() !== 'gstin';
  });
  const folioDegraded = readState(folioQ) === 'fail_closed' || readState(reservationQ) === 'fail_closed';

  const ledgerChargesMinor = ledgerRows.reduce((sum, r) => sum + r.chargeMinor, 0);
  const ledgerPaymentsMinor = ledgerRows.reduce((sum, r) => sum + Math.max(0, -r.paymentMinor), 0);
  const folioBack = folioBackTarget(reservationQ.data?.status);
  const hasActiveOpenFolioHold = activeFolioHold != null;
  const checkoutNeedsOverride =
    typeof balanceMinor === 'number' && balanceMinor > 0 && !hasActiveOpenFolioHold;
  const checkoutBlockedByInvoiceConfig =
    invoiceGenMode === 'Automatically' &&
    !invoiceAllowPending &&
    typeof balanceMinor === 'number' &&
    balanceMinor > 0;
  const checkedOutNeedsHold =
    reservationStatus === 'checked_out' && !hasActiveOpenFolioHold;
  const canPostChargeNow = policy.canPostCharge && !checkedOutNeedsHold;
  const chargeBlockReason = checkedOutNeedsHold
    ? 'Place an open-folio hold to post charges after checkout.'
    : policy.reasons.charge;

  return (
    <>
      <PageHeader
        back={
          <Link to={folioBack.to}>{folioBack.label}</Link>
        }
        title={guestRef ? <GuestNameLink state={guestState} guestRef={guestRef} /> : 'Guest'}
        subtitle={
          reservationQ.data
            ? (() => {
                const res = reservationQ.data;
                return (
                  <>
                    {isReservationStatus(res.status) ? (
                      <StatusBadge status={res.status} vip={res.vipFlag === true} />
                    ) : (
                      reservationStatusLabel(res.status)
                    )}
                    {roomCode ? (
                      <>
                        <span className="sep">·</span> Room {roomCode}
                      </>
                    ) : null}
                    <span className="sep">·</span>
                    {dateRange(res.arrivalDate, res.departureDate)}
                    <span className="sep">·</span>{' '}
                    {nightsBetween(res.arrivalDate, res.departureDate)} nights
                  </>
                );
              })()
            : undefined
        }
        actions={
          <>
            {guestRef ? (
              <Link className="ui-link-btn" to={`/book?guestRef=${encodeURIComponent(guestRef)}`}>
                Book for guest
              </Link>
            ) : null}
            {reservationQ.data?.roomId && !TERMINAL_STATUSES.has(reservationQ.data.status) ? (
              <GuestRequestButton
                roomId={reservationQ.data.roomId}
                roomCode={roomCode}
                reservationId={reservationId}
              />
            ) : null}
            {showDraftBill ? (
              <Link
                className="ui-link-btn"
                data-testid="draft-bill"
                to={`/reservations/${encodeURIComponent(reservationId)}/draft-bill`}
              >
                Draft bill
              </Link>
            ) : null}
            {policy.canCheckout ? (
              <>
                <Button
                  type="button"
                  intent="primary"
                  data-testid="check-out"
                  disabled={checkOut.isPending || checkoutBlockedByInvoiceConfig}
                  onClick={() => {
                    if (checkoutBlockedByInvoiceConfig) return;
                    if (checkoutNeedsOverride) {
                      setCheckoutOverrideOpen(true);
                      return;
                    }
                    checkOut.mutate(false);
                  }}
                >
                  {hasActiveOpenFolioHold ? 'Check out on open folio' : 'Check out'}
                </Button>
              </>
            ) : null}
            {showRemainingNightsWarn ? (
              <Button
                type="button"
                intent="default"
                data-testid="early-depart"
                disabled={earlyDepart.isPending}
                onClick={() => setEarlyDepartOpen(true)}
              >
                Early depart
              </Button>
            ) : null}
            {showCancelSettlement ? (
              <Button
                type="button"
                intent="destructive"
                data-testid="cancel-settlement"
                disabled={settlementCancelPending || folioDegraded}
                onClick={() => openSettlementCancelDialog()}
              >
                Cancel settlement
              </Button>
            ) : null}
          </>
        }
      />
      <TaxInclusionNote propertyId={tenant.propertyId} />

      {folioQ.isError ? (
        <Alert data-testid="folio-unread">
          {classifiedUserMessage(asClassified(folioQ.error), {
            fallback: 'Could not load this folio.',
          })}
          {policy.reasons.charge ? ` · ${policy.reasons.charge}` : ''}
        </Alert>
      ) : null}
      {reservationQ.isError ? (
        <Alert data-testid="folio-reservation-error">
          {classifiedUserMessage(asClassified(reservationQ.error), {
            fallback: 'Could not load this reservation.',
          })}
        </Alert>
      ) : null}

      {showRemainingNightsWarn ? (
        <Alert intent="informational" data-testid="checkout-remaining-nights-warn">
          Checkout does not release remaining nights — shorten the stay first.
        </Alert>
      ) : null}

      {policy.canCheckout && checkoutBlockedByInvoiceConfig ? (
        <Alert data-testid="checkout-invoice-config-blocked">
          Invoices are issued at checkout and cannot carry a balance here. Settle the balance, or
          allow pending invoices in Settings.
          {!configureDenied ? (
            <>
              {' '}
              <Link className="ui-link-btn" to="/settings/finance">
                Settings
              </Link>
            </>
          ) : null}
        </Alert>
      ) : null}

      {typeof balanceMinor === 'number' && balanceMinor < 0 ? (
        <Alert intent="informational" data-testid="folio-credit-notice">
          <AlertTitle>Guest credit {money(Math.abs(balanceMinor))}</AlertTitle>
          <span>The folio is overpaid. Issue a refund after departure if the guest asks for one.</span>
        </Alert>
      ) : null}

      {policy.canCheckout && folioQ.isError ? (
        <Alert data-testid="checkout-outage-copy">
          {policy.reasons.checkout ??
            'Folio unavailable; checking out will not settle any balance.'}
        </Alert>
      ) : null}

      {openFolioEligible ? (
        <OpenFolioCard
          propertyId={propertyId}
          reservationId={reservationId}
          businessDate={businessDate}
          config={openFolioConfig}
          configLoaded={domainConfigQ.isSuccess}
          hold={
            activeFolioHold
              ? {
                  reason: activeFolioHold.reason,
                  notes: activeFolioHold.notes,
                  followUpDate: activeFolioHold.followUpDate,
                  closeByDate: activeFolioHold.closeByDate,
                  expectedSettlement: activeFolioHold.expectedSettlement,
                  placedAt: activeFolioHold.placedAt,
                }
              : null
          }
          history={folioHoldHistory.map((ev) => ({
            kind: ev.kind,
            reason: ev.reason,
            at: ev.at,
          }))}
          canHold={canHold}
          canConfigure={!configureDenied}
          setSettledNotice={setSettledNotice}
          setMessage={setMessage}
        />
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Charges &amp; payments</CardTitle>
        </CardHeader>
        <CardContent flush>
          {folioQ.isError ? (
            <Alert>
              {classifiedUserMessage(asClassified(folioQ.error), {
                fallback: 'Could not load folio lines.',
              })}
            </Alert>
          ) : (
            <div className="ui-table-scroll">
              <DataTable data-testid="folio-lines">
                <DataTableHead>
                  <DataTableRow>
                    <DataTableHeaderCell>Date</DataTableHeaderCell>
                    <DataTableHeaderCell>Code</DataTableHeaderCell>
                    <DataTableHeaderCell>Description</DataTableHeaderCell>
                    <DataTableHeaderCell align="right">Charge</DataTableHeaderCell>
                    <DataTableHeaderCell align="right">Payment</DataTableHeaderCell>
                  </DataTableRow>
                </DataTableHead>
                <DataTableBody>
                  {ledgerRows.map((row) => (
                    <DataTableRow key={row.key}>
                      <DataTableCell>
                        <span className="ui-num">{row.date}</span>
                      </DataTableCell>
                      <DataTableCell>
                        <span className="ui-code">{row.code}</span>
                      </DataTableCell>
                      <DataTableCell>{row.description}</DataTableCell>
                      <DataTableCell align="right">
                        {row.chargeMinor > 0 ? money(row.chargeMinor) : '—'}
                      </DataTableCell>
                      <DataTableCell align="right">
                        {row.paymentMinor < 0 ? money(row.paymentMinor) : '—'}
                      </DataTableCell>
                    </DataTableRow>
                  ))}
                </DataTableBody>
              </DataTable>
            </div>
          )}
        </CardContent>
        {!folioQ.isError ? (
          <CardFooter>
            <div className="ui-summary">
              <StatField label="Charges" value={money(ledgerChargesMinor)} />
              <StatField label="Payments" value={money(-ledgerPaymentsMinor)} />
            </div>
          </CardFooter>
        ) : null}
      </Card>

      <div className="app-two-col">
        <Card onFocusCapture={() => setChargeCodesRequested(true)}>
          <CardHeader>
            <CardTitle>Post a charge</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="ui-row">
              {products.hasProducts ? (
                <Field
                  size="sm"
                  label="Product"
                  control={
                    <NativeSelect
                      aria-label="charge-product"
                      value={chargeProductId}
                      disabled={!canPostChargeNow}
                      onChange={(e) => {
                        const item = products.byId.get(e.target.value);
                        setChargeProductId(e.target.value);
                        if (item) {
                          setChargeCode(item.chargeCode);
                          setChargeAmount(minorToMajorInput(item.defaultAmountMinor));
                        }
                      }}
                    >
                      <option value="">Choose a product</option>
                      {products.groups.map((g) => (
                        <optgroup key={g.category.categoryId} label={g.category.name}>
                          {g.items.map((i) => (
                            <option key={i.productId} value={i.productId}>
                              {i.name} · {money(i.defaultAmountMinor)}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </NativeSelect>
                  }
                />
              ) : null}
              <Field
                size="sm"
                label="Charge code"
                control={
                  chargeCodesRequested && chargeCodesQ.isPending ? (
                    <Skeleton aria-label="Loading charge codes" />
                  ) : (
                  <NativeSelect
                    aria-label="charge-code"
                    value={chargeCode}
                    onChange={(e) => setChargeCode(e.target.value)}
                    onFocus={() => setChargeCodesRequested(true)}
                    disabled={!canPostChargeNow}
                  >
                    {(chargeCodes.length > 0 ? chargeCodes : [{ code: chargeCode, name: chargeCode }]).map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.code}
                      </option>
                    ))}
                  </NativeSelect>
                  )
                }
              />
              <Field
                size="xs"
                label="Amount"
                control={
                  <Input
                    aria-label="charge-amount"
                    value={chargeAmount}
                    onChange={(e) => setChargeAmount(e.target.value)}
                    disabled={!canPostChargeNow}
                  />
                }
              />
              <Button
                type="button"
                data-testid="add-charge"
                disabled={!canPostChargeNow || addCharge.isPending || chargeMinor == null}
                onFocus={() => setChargeCodesRequested(true)}
                onClick={() => {
                  setChargeCodesRequested(true);
                  addCharge.mutate();
                }}
              >
                Post charge
              </Button>
            </div>
            {!canPostChargeNow && chargeBlockReason ? (
              <p className="muted" data-testid="post-charge-hold-copy">
                {chargeBlockReason}
              </p>
            ) : null}
          </CardContent>
        </Card>

        <RecurringChargesCard
          propertyId={propertyId}
          reservationId={reservationId}
          arrivalDate={reservationQ.data?.arrivalDate}
          businessDate={businessDate}
          status={reservationQ.data?.status ?? null}
          canRead={
            meShell.kind !== 'authority' ||
            meShell.authority.kind !== 'live' ||
            hasPropertyPermission(meShell.authority.me, 'folio:read')
          }
          canPost={!postDenied}
        />

        <Card>
          <CardHeader>
            <CardTitle>Take a payment</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="ui-stack">
              {openShiftQ.isSuccess &&
              (openShiftQ.data as { shift?: unknown } | undefined)?.shift == null ? (
                <p className="muted" data-testid="cash-no-shift-warn">
                  No open cashier shift.
                </p>
              ) : null}
              <AdvancePayments
                propertyId={propertyId}
                reservationId={reservationId}
                context="folio"
                status={reservationQ.data?.status}
                canPay={policy.canPay}
                payBlockedReason={policy.reasons.pay}
                payCurrency={
                  selectedPayCurrency !== ledgerCurrency ? selectedPayCurrency : undefined
                }
              />
              <div className="ui-row">
                <Field
                  size="xs"
                  label="Card"
                  control={
                    <Input
                      aria-label="auth-amount"
                      value={authAmount}
                      onChange={(e) => setAuthAmount(e.target.value)}
                      disabled={!policy.canPay}
                    />
                  }
                />
                <Field
                  label="Purpose"
                  control={
                    <NativeSelect
                      data-testid="authorize-purpose"
                      aria-label="authorize-purpose"
                      value={authPurpose}
                      disabled={!policy.canPay}
                      onChange={(e) => setAuthPurpose(e.target.value === 'DAMAGE' ? 'DAMAGE' : 'STAY')}
                    >
                      <option value="STAY">Stay</option>
                      <option value="DAMAGE">Damage deposit</option>
                    </NativeSelect>
                  }
                />
                <Button
                  type="button"
                  data-testid="authorize-card"
                  disabled={!policy.canPay || authorize.isPending || authMinor == null}
                  onClick={() => authorize.mutate()}
                >
                  Charge card
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent>
          <div data-testid="folio-balance">
            <Total
              label="Balance due"
              tone={
                typeof balanceMinor !== 'number'
                  ? 'neutral'
                  : balanceMinor < 0
                    ? 'credit'
                    : 'due'
              }
              value={
                typeof balanceMinor === 'number'
                  ? balanceMinor < 0
                    ? `${money(Math.abs(balanceMinor))} credit`
                    : money(balanceMinor)
                  : '…'
              }
            />
            {held > 0 || damageHeld > 0 || noPost || folioQ.data?.balanceAtRisk ? (
              <div className="ui-row">
                {held > 0 ? (
                  <span className="muted">{money(held)} held on card</span>
                ) : null}
                {damageHeld > 0 ? (
                  <span className="muted" data-testid="damage-held">
                    {money(damageHeld)} damage deposit held
                  </span>
                ) : null}
                {noPost ? (
                  <Badge rung="informational" data-testid="no-post-chip">
                    No-post
                  </Badge>
                ) : null}
                {folioQ.data?.balanceAtRisk ? (
                  <Badge rung="informational" data-testid="balance-at-risk">
                    Balance at risk
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>


      <Card>
        <CardHeader>
          <CardTitle>Tenders</CardTitle>
        </CardHeader>
        <CardContent>
          {paymentsQ.isError ? (
            <Alert>
              {classifiedUserMessage(asClassified(paymentsQ.error), {
                fallback: 'Could not load payments.',
              })}
            </Alert>
          ) : tenderPayments.length === 0 ? (
            <p className="muted">No tenders</p>
          ) : (
            <DataTable data-testid="folio-tenders">
              <DataTableHead>
                <DataTableRow>
                  <DataTableHeaderCell>Method</DataTableHeaderCell>
                  <DataTableHeaderCell>Amount</DataTableHeaderCell>
                  <DataTableHeaderCell>Status</DataTableHeaderCell>
                  <DataTableHeaderCell>Actions</DataTableHeaderCell>
                </DataTableRow>
              </DataTableHead>
              <DataTableBody>
                {tenderPayments.map((p) => {
                  const remaining = p.amountMinor - (p.capturedAmountMinor ?? 0);
                  const defaultAmt = minorToMajorInput(remaining);
                  const value = captureAmounts[p.paymentId] ?? defaultAmt;
                  const capturedBase = p.capturedAmountMinor ?? p.amountMinor;
                  const refundedBase = p.refundedAmountMinor ?? 0;
                  const remainingMinor = capturedBase - refundedBase;
                  const defaultRefund = minorToMajorInput(remainingMinor);
                  const refundValue = refundAmounts[p.paymentId] ?? defaultRefund;
                  return (
                    <DataTableRow key={p.paymentId}>
                      <DataTableCell>{tenderLabel(p)}</DataTableCell>
                      <DataTableCell>{money(p.amountMinor)}</DataTableCell>
                      <DataTableCell>{tenderStatusLabel(p)}</DataTableCell>
                      <DataTableCell>
                        {p.status === 'unknown' ? (
                          <>
                            <Button
                              type="button"
                              disabled={!policy.canPay || reconcilePay.isPending}
                              onClick={() =>
                                reconcilePay.mutate({
                                  paymentId: p.paymentId,
                                  outcome: 'authorized',
                                })
                              }
                            >
                              Mark authorized
                            </Button>
                            <Button
                              type="button"
                              disabled={!policy.canPay || reconcilePay.isPending}
                              onClick={() =>
                                reconcilePay.mutate({
                                  paymentId: p.paymentId,
                                  outcome: 'declined',
                                })
                              }
                            >
                              Mark declined
                            </Button>
                          </>
                        ) : null}
                        {p.status === 'authorized' && p.purpose === 'DAMAGE' ? (
                          <>
                            {canPost ? (
                              <Button
                                type="button"
                                intent="destructive"
                                data-testid={`release-payment-${p.paymentId}`}
                                disabled={voidPay.isPending}
                                onClick={() => setReleasePaymentId(p.paymentId)}
                              >
                                Release
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              data-testid={`forfeit-payment-${p.paymentId}`}
                              disabled={!policy.canPay || !policy.canPostCharge || forfeitPending}
                              onClick={() => {
                                setForfeitPaymentId(p.paymentId);
                                setForfeitAmount(minorToMajorInput(p.amountMinor - (p.capturedAmountMinor ?? 0)));
                                setForfeitPostedMinor(null);
                                setForfeitNote(null);
                              }}
                            >
                              Forfeit
                            </Button>
                          </>
                        ) : null}
                        {p.status === 'authorized' && p.purpose !== 'DAMAGE' ? (
                          <>
                            <Input
                              aria-label={`capture-amount-${p.paymentId}`}
                              value={value}
                              onChange={(e) =>
                                setCaptureAmounts((prev) => ({
                                  ...prev,
                                  [p.paymentId]: e.target.value,
                                }))
                              }
                              disabled={!policy.canPay}
                            />
                            <Button
                              type="button"
                              disabled={!policy.canPay || capture.isPending}
                              onClick={() =>
                                capture.mutate({
                                  paymentId: p.paymentId,
                                  amountMinor: Math.round(Number(value) * 100),
                                  opId: `capture:${p.paymentId}:${crypto.randomUUID()}`,
                                })
                              }
                            >
                              Capture
                            </Button>
                            {canPost ? (
                              <Button
                                type="button"
                                intent="destructive"
                                data-testid={`void-payment-${p.paymentId}`}
                                disabled={voidPay.isPending}
                                onClick={() => setVoidPaymentId(p.paymentId)}
                              >
                                Void
                              </Button>
                            ) : null}
                          </>
                        ) : null}
                        {p.status === 'captured' && canAdjust ? (
                          <>
                            <Input
                              aria-label={`refund-amount-${p.paymentId}`}
                              value={refundValue}
                              onChange={(e) =>
                                setRefundAmounts((prev) => ({
                                  ...prev,
                                  [p.paymentId]: e.target.value,
                                }))
                              }
                            />
                            {p.tenderType === 'UPI' ? (
                              <Field
                                label={<VisuallyHidden>Return UPI reference</VisuallyHidden>}
                                control={
                                  <Input
                                    placeholder="Return UPI reference (optional)"
                                    data-testid={`refund-reference-${p.paymentId}`}
                                    value={refundReferences[p.paymentId] ?? ''}
                                    onChange={(e) =>
                                      setRefundReferences((prev) => ({
                                        ...prev,
                                        [p.paymentId]: e.target.value,
                                      }))
                                    }
                                  />
                                }
                              />
                            ) : null}
                            <Button
                              type="button"
                              intent="destructive"
                              data-testid={`refund-payment-${p.paymentId}`}
                              disabled={
                                refundPay.isPending ||
                                (p.tenderType === 'UPI' &&
                                  (refundReferences[p.paymentId] ?? '').trim() !== '' &&
                                  !UPI_REFERENCE_RE.test((refundReferences[p.paymentId] ?? '').trim()))
                              }
                              onClick={() =>
                                refundPay.mutate({
                                  paymentId: p.paymentId,
                                  amountMinor: Math.round(Number(refundValue) * 100),
                                  reference:
                                    p.tenderType === 'UPI'
                                      ? refundReferences[p.paymentId]
                                      : undefined,
                                })
                              }
                            >
                              Refund
                            </Button>
                          </>
                        ) : null}
                      </DataTableCell>
                    </DataTableRow>
                  );
                })}
              </DataTableBody>
            </DataTable>
          )}
        </CardContent>
      </Card>

      {profileHasGstBuyer ? (
        <Alert data-testid="checkout-gst-warning">
          <AlertTitle>Guest profile has GST details</AlertTitle>
          Checkout does not copy an individual's GST onto the invoice. Void the checkout invoice and
          regenerate it from this folio if the stay should carry those details.
        </Alert>
      ) : null}

      {canGenerateInvoice ? (
        <section>
          <Button
            type="button"
            data-testid="invoice-generate"
            disabled={generateInv.isPending}
            onClick={() => {
              setDomainConfigRequested(true);
              setBuyerType('UNREGISTERED');
              setBuyerFields(prefillBuyerFields());
              setBuyerOpen(true);
            }}
          >
            Generate invoice
          </Button>
        </section>
      ) : null}

      <Dialog
        open={buyerOpen}
        title="Invoice buyer"
        data-testid="invoice-buyer-dialog"
        onClose={() => setBuyerOpen(false)}
        footer={
          <>
            <Button type="button" onClick={() => setBuyerOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              intent="primary"
              data-testid="invoice-buyer-confirm"
              disabled={generateInv.isPending || (buyerType === 'REGISTERED' && gstinProblem(buyerFields.gstin ?? '') !== null)}
              onClick={() => {
                const fields = buyerPayloadFields();
                generateInv.mutate(
                  fields
                    ? { buyer: { type: buyerType, fields } }
                    : { buyer: null },
                );
              }}
            >
              Generate invoice
            </Button>
          </>
        }
      >
        <Field
          label="Buyer"
          control={
            <NativeSelect
              aria-label="Buyer type"
              value={buyerType}
              onChange={(e) => setBuyerType(e.target.value === 'REGISTERED' ? 'REGISTERED' : 'UNREGISTERED')}
            >
              <option value="UNREGISTERED">Unregistered</option>
              <option value="REGISTERED">Registered business</option>
            </NativeSelect>
          }
        />
        {buyerSourceNote ? <p className="muted">{buyerSourceNote}</p> : null}
        {buyerType === 'REGISTERED' && !sellerGstin ? (
          <Alert data-testid="seller-gstin-warning">
            <AlertTitle>Hotel GSTIN is not set</AlertTitle>
            A registered buyer can still be invoiced. Add the hotel GSTIN in{' '}
            <Link className="ui-link-btn" to="/settings/tax">
              Settings → Tax
            </Link>
            .
          </Alert>
        ) : null}
        {showUnregisteredNameWarning ? (
          <Alert data-testid="unregistered-name-warning">
            <AlertTitle>Name and address</AlertTitle>
            This invoice is at least ₹50,000. An unregistered buyer should have a name and address.
          </Alert>
        ) : null}
        <Field
          label="GSTIN"
          control={
            <Input
              aria-label="Buyer GSTIN"
              value={buyerFields.gstin ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, gstin: e.target.value }))}
            />
          }
        />
        <Field
          label="Legal name"
          control={
            <Input
              aria-label="Buyer legal name"
              value={buyerFields.legalName ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, legalName: e.target.value }))}
            />
          }
        />
        <Field
          label="Trade name"
          control={
            <Input
              aria-label="Buyer trade name"
              value={buyerFields.tradeName ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, tradeName: e.target.value }))}
            />
          }
        />
        <Field
          label="Address"
          control={
            <Input
              aria-label="Buyer address"
              value={buyerFields.address ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, address: e.target.value }))}
            />
          }
        />
        <Field
          label="City"
          control={
            <Input
              aria-label="Buyer city"
              value={buyerFields.city ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, city: e.target.value }))}
            />
          }
        />
        <Field
          label="State"
          control={
            <Input
              aria-label="Buyer state"
              value={buyerFields.state ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, state: e.target.value }))}
            />
          }
        />
        <Field
          label="PIN"
          control={
            <Input
              aria-label="Buyer PIN"
              value={buyerFields.pin ?? ''}
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, pin: e.target.value }))}
            />
          }
        />
        <Field
          label="State code"
          control={
            <Input
              aria-label="Buyer state code"
              readOnly={buyerType === 'REGISTERED'}
              value={
                buyerType === 'REGISTERED'
                  ? (gstinStateCode(buyerFields.gstin ?? '') ?? '')
                  : (buyerFields.stateCode ?? '')
              }
              onChange={(e) => setBuyerFields((prev) => ({ ...prev, stateCode: e.target.value }))}
            />
          }
        />
      </Dialog>

      {activeInvoiceId && invoiceQ.isSuccess ? (
        <Card data-testid="invoice-view">
          <CardHeader>
            <CardTitle>{invoiceCardTitle}</CardTitle>
          </CardHeader>
          <CardContent>
          {invoiceSnapshot?.invoiceDate ? (
            <p className="muted">{date(invoiceSnapshot.invoiceDate)}</p>
          ) : null}
          {invoiceSnapshot?.schemaVersion !== 2 ? (
            <p data-testid="invoice-buyer-legacy">No buyer details (issued before buyer capture)</p>
          ) : (
            <>
              {invoiceSnapshot.seller?.gstin ? <p>Seller GSTIN {invoiceSnapshot.seller.gstin}</p> : null}
              {invoiceSnapshot.placeOfSupplyStateCode ? (
                <p data-testid="invoice-place-of-supply">
                  Place of supply {placeOfSupplyLabel(invoiceSnapshot.placeOfSupplyStateCode)}
                </p>
              ) : null}
              {invoiceSnapshot.buyer?.party === 'BUSINESS' ? (
                <BuyerDetails
                  testId="invoice-buyer-business"
                  fields={recordedBuyerFields(invoiceSnapshot.buyer, undefined)}
                />
              ) : null}
              {invoiceSnapshot.buyer?.party === 'INDIVIDUAL' ? (
                <BuyerDetails
                  testId="invoice-buyer-individual"
                  fields={recordedBuyerFields(
                    invoiceSnapshot.buyer,
                    (
                      invoiceBuyerQ.data?.body as { buyer?: { fields?: GstBuyerFields } } | undefined
                    )?.buyer?.fields,
                  )}
                />
              ) : null}
            </>
          )}
          {invoiceSnapshot?.lines && invoiceSnapshot.lines.length > 0 ? (
            <ul className="ui-list">
              {invoiceSnapshot.lines.map((line, i) => (
                <li key={`${line.chargeName ?? line.chargeCode ?? 'line'}-${i}`}>
                  {line.chargeName ?? line.chargeCode ?? 'Line'}
                  {line.hsnSac ? ` HSN ${line.hsnSac}` : ''}{' '}
                  {money(
                    typeof line.ledgerAmountMinor === 'number'
                      ? line.ledgerAmountMinor
                      : (line.amountMinor ?? 0),
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No lines</p>
          )}
          {invoiceSnapshot?.taxLocation?.country ? (
            <p>
              {[invoiceSnapshot.taxLocation.locality, invoiceSnapshot.taxLocation.region, invoiceSnapshot.taxLocation.country]
                .filter(Boolean)
                .join(', ')}
            </p>
          ) : null}
          {invoiceRegistrations.length > 0 ? (
            <ul className="ui-list">
              {invoiceRegistrations.map((reg) => (
                <li key={`${reg.label ?? ''}:${reg.number ?? ''}`}>
                  {reg.label} {reg.number}
                </li>
              ))}
            </ul>
          ) : null}
          {showInvoiceTax && invoiceSnapshot?.taxSummary && invoiceSnapshot.taxSummary.length > 0 ? (
            <ul className="ui-list">
              {invoiceSnapshot.taxSummary.map((t, i) => (
                <li key={`${t.taxRuleId ?? t.label ?? 'tax'}-${i}`}>
                  {t.label ?? 'Tax'} {money(t.amountMinor ?? 0)}
                </li>
              ))}
            </ul>
          ) : null}
          {invoiceSnapshot?.totals ? (
            <p>
              Charges {money(invoiceSnapshot.totals.chargesMinor ?? 0)}
              {showInvoiceTax && typeof invoiceSnapshot.totals.taxMinor === 'number'
                ? ` · Tax ${money(invoiceSnapshot.totals.taxMinor)}`
                : ''}
              {' · Balance '}
              {money(invoiceSnapshot.totals.balanceMinor ?? 0)}
            </p>
          ) : null}
          {invoiceFooter ? <p className="muted">{invoiceFooter}</p> : null}
          {canReverse ? (
            <Button
              type="button"
              intent="destructive"
              data-testid="invoice-void"
              disabled={voidInv.isPending || folioDegraded}
              onClick={() => {
                setVoidInvoiceReason('');
                setVoidInvoiceOpen(true);
              }}
            >
              Void invoice
            </Button>
          ) : null}
          </CardContent>
        </Card>
      ) : null}

      {message ? (
        <Alert intent={messageIntent} data-testid="folio-message">
          {message}
          {messageIntent === 'exception' && settlementCancelCanRetry ? (
            <Button
              type="button"
              data-testid="cancel-settlement-retry"
              disabled={settlementCancelPending}
              onClick={() => retrySettlementCancel()}
            >
              Retry
            </Button>
          ) : null}
        </Alert>
      ) : null}

      <details
        className="folio-advanced"
        data-testid="folio-advanced"
        onToggle={(e) => setFolioAdvancedOpen(e.currentTarget.open)}
      >
        <summary>Advanced</summary>
        <div className="folio-advanced__body">
          {canWrite ? (
            <div className="folio-advanced__actions">
              <Button
                type="button"
                data-testid="toggle-no-post"
                disabled={toggleNoPost.isPending}
                onClick={() => toggleNoPost.mutate()}
              >
                {noPost ? 'Clear no-post' : 'Set no-post'}
              </Button>
            </div>
          ) : null}

          {reservationQ.isSuccess ? (
            <FrontOfficeEditor
              reservationId={reservationId}
              frontOfficeComment={reservationQ.data.frontOfficeComment}
              vipFlag={reservationQ.data.vipFlag}
              dndFlag={reservationQ.data.dndFlag}
              sourceCode={reservationQ.data.sourceCode}
              marketSegmentCode={reservationQ.data.marketSegmentCode}
              disabled={editorDisabled}
              actions={<PrintRegCardControl canPrint={canPrint} />}
            />
          ) : (
            <PrintRegCardControl canPrint={canPrint} />
          )}
          <RegistrationCard
            propertyName={propertyQ.data?.property?.name ?? null}
            reservation={reservationQ.data}
            displayName={guestState?.kind === 'resolved' ? guestState.displayName : null}
            roomLabel={roomCode ?? null}
            roomTypeLabel={regCardLabels.roomTypeLabel ?? null}
            ratePlanLabel={regCardLabels.ratePlanLabel ?? null}
          />

          {windows.length > 0 ? (
            <section className="folio-advanced__section">
            <h2>Windows</h2>
            <ul className="folio-advanced__window-list" data-testid="folio-windows">
              {windows.map((w) => (
                <li key={w.folioWindowId}>
                  <Badge
                    rung={w.status === 'CLOSED' ? 'informational' : 'neutral'}
                    data-testid={`window-chip-${w.folioWindowId}`}
                  >
                    {w.kind} {w.status} · {money(w.balanceMinor)}
                  </Badge>
                  {canAdjust && w.status === 'OPEN' ? (
                    <Button
                      type="button"
                      data-testid={`close-window-${w.folioWindowId}`}
                      disabled={windowCloseDisabled(w) || closeWindow.isPending}
                      onClick={() => setCloseWindowId(w.folioWindowId)}
                    >
                      Close
                    </Button>
                  ) : null}
                  {canAdjust && w.status === 'CLOSED' ? (
                    <Button
                      type="button"
                      data-testid={`reopen-window-${w.folioWindowId}`}
                      disabled={reopenWindow.isPending}
                      onClick={() => reopenWindow.mutate(w.folioWindowId)}
                    >
                      Reopen
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {canAdjust ? (
              <div className="folio-advanced__actions">
                {cityLedgerPickerAvailable ? (
                  <NativeSelect
                    aria-label="company-billed-party"
                    data-testid="company-account-picker"
                    value={companyBilledParty}
                    onChange={(e) => {
                      setCompanyBilledParty(e.target.value);
                      setBilledPartyHint(null);
                    }}
                  >
                    <option value="">Select city ledger account…</option>
                    {cityLedgerAccounts.map((account) => (
                      <option key={account.accountId} value={account.name}>
                        {account.name} ({account.status})
                      </option>
                    ))}
                  </NativeSelect>
                ) : (
                  <>
                    <Input
                      aria-label="company-billed-party"
                      data-testid="company-account-picker"
                      placeholder="Company or agency name"
                      value={companyBilledParty}
                      onChange={(e) => setCompanyBilledParty(e.target.value)}
                    />
                    {billedPartyHint ? <span className="muted">{billedPartyHint}</span> : null}
                  </>
                )}
                <Button
                  type="button"
                  data-testid="open-company-window"
                  disabled={openCompany.isPending}
                  onClick={() => openCompany.mutate()}
                >
                  Open company folio
                </Button>
              </div>
            ) : null}
            </section>
          ) : canAdjust ? (
            <section className="folio-advanced__section">
            <h2>Windows</h2>
            {cityLedgerPickerAvailable ? (
              <NativeSelect
                aria-label="company-billed-party"
                data-testid="company-account-picker"
                value={companyBilledParty}
                onChange={(e) => {
                  setCompanyBilledParty(e.target.value);
                  setBilledPartyHint(null);
                }}
              >
                <option value="">Select city ledger account…</option>
                {cityLedgerAccounts.map((account) => (
                  <option key={account.accountId} value={account.name}>
                    {account.name} ({account.status})
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <>
                <Input
                  aria-label="company-billed-party"
                  data-testid="company-account-picker"
                  placeholder="Company or agency name"
                  value={companyBilledParty}
                  onChange={(e) => setCompanyBilledParty(e.target.value)}
                />
                {billedPartyHint ? <span className="muted">{billedPartyHint}</span> : null}
              </>
            )}
            <Button
              type="button"
              data-testid="open-company-window"
              disabled={openCompany.isPending}
              onClick={() => openCompany.mutate()}
            >
              Open company folio
            </Button>
            </section>
          ) : null}

          {showCaptureDue ? (
            <div className="folio-advanced__actions">
              <Button
                type="button"
                data-testid="capture-due"
                disabled={captureDueHolds.isPending}
                onClick={() => captureDueHolds.mutate()}
              >
                Capture due
              </Button>
            </div>
          ) : null}

        <ul className="folio-advanced__line-actions">
          {fold.roots.map((node) => (
            <li key={`adv-${node.line.folioLineId}`}>
              {node.line.txnCurrency !== ledgerCurrency ||
              (node.line.fxRate && node.line.fxRate !== '1') ? (
                <span data-testid="line-fx">
                  {money(node.line.amountMinor, node.line.txnCurrency)} →{' '}
                  {money(node.line.ledgerAmountMinor)} @ {node.line.fxRate ?? '1'}
                </span>
              ) : null}
              {canAdjust && transferDestsFor(node.line.folioWindowId).length > 0 ? (
                <>
                  <NativeSelect
                    data-testid={`transfer-dest-${node.line.folioLineId}`}
                    aria-label={`transfer-dest-${node.line.folioLineId}`}
                    value={
                      transferDest[node.line.folioLineId] ??
                      transferDestsFor(node.line.folioWindowId)[0]?.folioWindowId ??
                      ''
                    }
                    onChange={(e) =>
                      setTransferDest((prev) => ({
                        ...prev,
                        [node.line.folioLineId]: e.target.value,
                      }))
                    }
                  >
                    {transferDestsFor(node.line.folioWindowId).map((w) => (
                      <option key={w.folioWindowId} value={w.folioWindowId}>
                        {w.kind}
                      </option>
                    ))}
                  </NativeSelect>
                  <Button
                    type="button"
                    data-testid={`transfer-line-${node.line.folioLineId}`}
                    disabled={transferLine.isPending}
                    onClick={() => {
                      const dest =
                        transferDest[node.line.folioLineId] ??
                        transferDestsFor(node.line.folioWindowId)[0]?.folioWindowId;
                      if (!dest) return;
                      transferLine.mutate({
                        folioLineId: node.line.folioLineId,
                        destinationFolioWindowId: dest,
                      });
                    }}
                  >
                    Transfer
                  </Button>
                </>
              ) : null}
            </li>
          ))}
        </ul>

        <section className="folio-advanced__section">
          <h2>Queued this reservation</h2>
          {queued.forReservation.length === 0 ? (
            <p className="muted">None</p>
          ) : (
            <ul>
              {queued.forReservation.map((e) => (
                <li key={`${e.commandId}-${e.idempotencyKey}`}>
                  {queuedCommandLine(e, fmt)}
                </li>
              ))}
            </ul>
          )}
          {queued.other.length > 0 ? (
            <>
              <h3>Other queued commands</h3>
              <ul>
                {queued.other.map((e) => (
                  <li key={`${e.commandId}-${e.idempotencyKey}`}>
                    {queuedCommandLine(e, fmt)}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>

        <section className="folio-advanced__section folio-advanced__form-row">
          <h2>Split charge</h2>
          <Field
            label="Folio line"
            control={
              <NativeSelect
                aria-label="split-line-id"
                value={splitLineId}
                onChange={(e) => setSplitLineId(e.target.value)}
              >
                <option value="">Select a charge…</option>
                {splitLineOptions.map((l) => {
                  const win = windows.find((w) => w.folioWindowId === l.folioWindowId);
                  return (
                    <option key={l.folioLineId} value={l.folioLineId}>
                      {[
                        l.businessDate ? date(l.businessDate) : null,
                        chargeDescription(l.chargeCode, chargeCodes),
                        money(l.ledgerAmountMinor),
                        win ? folioWindowLabel(win) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </option>
                  );
                })}
              </NativeSelect>
            }
          />
          <FieldGroup legend="Split mode">
            <div className="ui-choice-row">
              <label className="ui-choice">
                <Input
                  type="radio"
                  name="split-mode"
                  value="custom"
                  checked={splitMode === 'custom'}
                  onChange={() => setSplitMode('custom')}
                  aria-label="split-mode-custom"
                />
                Custom
              </label>
              <label className="ui-choice">
                <Input
                  type="radio"
                  name="split-mode"
                  value="equal"
                  checked={splitMode === 'equal'}
                  onChange={() => setSplitMode('equal')}
                  aria-label="split-mode-equal"
                />
                Equal
              </label>
            </div>
          </FieldGroup>
          <Field
            label="Parts"
            control={
              <NativeSelect
                aria-label="split-part-count"
                value={String(splitParts.length)}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  if (!Number.isInteger(next) || next < 2 || next > FOLIO_SPLIT_MAX) return;
                  setSplitParts((prev) => resizeSplitParts(prev, next, guestWindowId));
                }}
              >
                {Array.from({ length: FOLIO_SPLIT_MAX - 1 }, (_, i) => i + 2).map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          {splitParts.map((part, i) => (
            <div key={`split-part-${i}`} className="ui-row">
              {splitMode === 'custom' ? (
                <Field
                  size="sm"
                  label={`Amount ${i + 1}`}
                  control={
                    <Input
                      aria-label={`split-amount-${i}`}
                      placeholder="amount"
                      value={part.amountMajor}
                      onChange={(e) =>
                        setSplitParts((prev) =>
                          prev.map((row, idx) =>
                            idx === i ? { ...row, amountMajor: e.target.value } : row,
                          ),
                        )
                      }
                    />
                  }
                />
              ) : (
                <Field
                  size="sm"
                  label={`Amount ${i + 1}`}
                  control={
                    <Input
                      aria-label={`split-preview-${i}`}
                      readOnly
                      value={
                        equalSplitPreview
                          ? minorToMajorInput(equalSplitPreview[i] ?? 0)
                          : '—'
                      }
                    />
                  }
                />
              )}
              <Field
                size="sm"
                label={`Window ${i + 1}`}
                control={
                  <NativeSelect
                    aria-label={`split-dest-${i}`}
                    value={part.folioWindowId || guestWindowId}
                    onChange={(e) =>
                      setSplitParts((prev) =>
                        prev.map((row, idx) =>
                          idx === i ? { ...row, folioWindowId: e.target.value } : row,
                        ),
                      )
                    }
                  >
                    {openWindows.map((w) => (
                      <option key={w.folioWindowId} value={w.folioWindowId}>
                        {folioWindowLabel(w)}
                      </option>
                    ))}
                  </NativeSelect>
                }
              />
            </div>
          ))}
          {splitMode === 'custom' ? (
            <div className="ui-row">
              <Button
                type="button"
                data-testid="split-add-part"
                disabled={splitParts.length >= FOLIO_SPLIT_MAX}
                onClick={() =>
                  setSplitParts((prev) => {
                    if (prev.length >= FOLIO_SPLIT_MAX) return prev;
                    return [...prev, { amountMajor: '', folioWindowId: guestWindowId }];
                  })
                }
              >
                Add part
              </Button>
              <Button
                type="button"
                data-testid="split-remove-part"
                disabled={splitParts.length <= 2}
                onClick={() =>
                  setSplitParts((prev) => (prev.length <= 2 ? prev : prev.slice(0, -1)))
                }
              >
                Remove part
              </Button>
            </div>
          ) : null}
          <Button
            type="button"
            data-testid="split-charge"
            disabled={
              !canSplit ||
              split.isPending ||
              !splitLineId ||
              splitParts.length < 2 ||
              splitParts.length > FOLIO_SPLIT_MAX ||
              (splitMode === 'equal' && !equalSplitPreview)
            }
            onClick={() => split.mutate()}
          >
            Split
          </Button>
          <Button
            type="button"
            data-testid="split-payment"
            disabled={
              !canSplit ||
              splitPayment.isPending ||
              !splitLineId ||
              splitParts.length < 2 ||
              splitParts.length > FOLIO_SPLIT_MAX ||
              (splitMode === 'equal' && !equalSplitPreview)
            }
            onClick={() => splitPayment.mutate()}
          >
            Split payment
          </Button>
          {!canSplit && splitReason ? <p className="muted">{splitReason}</p> : null}
        </section>

        {canAdjust ? (
          <section className="folio-advanced__section folio-advanced__form-row">
            <h2>Move charges</h2>
            <FieldGroup legend="Select by">
              <div className="ui-choice-row">
                <label className="ui-choice">
                  <Input
                    type="radio"
                    name="move-select-by"
                    value="charge_code"
                    checked={moveSelectBy === 'charge_code'}
                    onChange={() => {
                      setMoveSelectBy('charge_code');
                      if (moveChargeCode) {
                        selectMoveLines(
                          moveCandidateLines.filter((l) => l.chargeCode === moveChargeCode),
                        );
                      } else {
                        selectMoveLines([]);
                      }
                    }}
                    aria-label="move-select-charge-code"
                  />
                  Charge code
                </label>
                <label className="ui-choice">
                  <Input
                    type="radio"
                    name="move-select-by"
                    value="source_group"
                    checked={moveSelectBy === 'source_group'}
                    onChange={() => {
                      setMoveSelectBy('source_group');
                      selectMoveLines(
                        moveCandidateLines.filter(
                          (l) => folioLineSourceGroup(l) === moveSourceGroup,
                        ),
                      );
                    }}
                    aria-label="move-select-source-group"
                  />
                  Source group
                </label>
              </div>
            </FieldGroup>
            {moveSelectBy === 'charge_code' ? (
              <Field
                label="Charge code"
                control={
                  <NativeSelect
                    aria-label="move-charge-code"
                    value={moveChargeCode}
                    onChange={(e) => {
                      const code = e.target.value;
                      setMoveChargeCode(code);
                      selectMoveLines(
                        code
                          ? moveCandidateLines.filter((l) => l.chargeCode === code)
                          : [],
                      );
                    }}
                  >
                    <option value="">Select code…</option>
                    {moveChargeCodes.map((code) => (
                      <option key={code} value={code}>
                        {chargeDescription(code, chargeCodes)}
                      </option>
                    ))}
                  </NativeSelect>
                }
              />
            ) : (
              <Field
                label="Source group"
                control={
                  <NativeSelect
                    aria-label="move-source-group"
                    value={moveSourceGroup}
                    onChange={(e) => {
                      const group = e.target.value as MoveSourceGroup;
                      setMoveSourceGroup(group);
                      selectMoveLines(
                        moveCandidateLines.filter((l) => folioLineSourceGroup(l) === group),
                      );
                    }}
                  >
                    {MOVE_SOURCE_GROUP_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </NativeSelect>
                }
              />
            )}
            {moveFilteredLines.length > 0 ? (
              <ul className="ui-stack" data-testid="move-charge-list">
                {moveFilteredLines.map((line) => (
                  <li key={line.folioLineId}>
                    <Field
                      size="xs"
                      label={`${chargeDescription(line.chargeCode, chargeCodes)} · ${money(line.ledgerAmountMinor)}`}
                      control={
                        <Checkbox
                          aria-label={`move-line-${line.folioLineId}`}
                          checked={moveSelectedIds.includes(line.folioLineId)}
                          onChange={() =>
                            setMoveSelectedIds((prev) =>
                              prev.includes(line.folioLineId)
                                ? prev.filter((id) => id !== line.folioLineId)
                                : [...prev, line.folioLineId],
                            )
                          }
                        />
                      }
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No matching charges.</p>
            )}
            <p data-testid="move-charges-total">
              Total {money(moveTotalMinor)} incl. tax
              {moveSelectedIds.length > FOLIO_TRANSFER_BULK_MAX
                ? ` (max ${FOLIO_TRANSFER_BULK_MAX})`
                : ''}
            </p>
            <Field
              label="Destination window"
              control={
                <NativeSelect
                  aria-label="move-dest"
                  value={moveDestEffective}
                  onChange={(e) => setMoveDestWindowId(e.target.value)}
                >
                  {moveDestOptions.map((w) => (
                    <option key={w.folioWindowId} value={w.folioWindowId}>
                      {folioWindowLabel(w)}
                    </option>
                  ))}
                </NativeSelect>
              }
            />
            <Button
              type="button"
              data-testid="move-charges"
              disabled={
                !canAdjust ||
                moveCharges.isPending ||
                moveSelectedIds.length === 0 ||
                moveSelectedIds.length > FOLIO_TRANSFER_BULK_MAX
              }
              onClick={() => moveCharges.mutate()}
            >
              Move charges
            </Button>
          </section>
        ) : null}

        {canAdjust ? (
          <section className="folio-advanced__section folio-advanced__form-row">
            <h2>Discount</h2>
            <Input
              aria-label="discount-line-id"
              placeholder="folio line id"
              value={discountLineId}
              onChange={(e) => setDiscountLineId(e.target.value)}
            />
            <Input
              aria-label="discount-reason"
              placeholder="reason"
              value={discountReason}
              onChange={(e) => setDiscountReason(e.target.value)}
            />
            <NativeSelect
              aria-label="discount-kind"
              value={discountKind}
              onChange={(e) => setDiscountKind(e.target.value as 'percent' | 'fixed')}
            >
              <option value="percent">percent</option>
              <option value="fixed">fixed</option>
            </NativeSelect>
            <Input
              aria-label="discount-value"
              value={discountValue}
              onChange={(e) => setDiscountValue(e.target.value)}
            />
            <Button
              type="button"
              data-testid="post-discount"
              disabled={!discountReason.trim() || discount.isPending || !discountValueValid}
              onClick={() => discount.mutate()}
            >
              Post discount
            </Button>
          </section>
        ) : null}

        {canAdjust ? (
          <section
            className="folio-advanced__section folio-advanced__form-row"
            data-testid="chargeback-form"
          >
            <h2>Chargeback</h2>
            <Input
              aria-label="chargeback-payment-id"
              placeholder="payment id"
              value={chargebackPaymentId}
              onChange={(e) => setChargebackPaymentId(e.target.value)}
              disabled={!folioLive}
            />
            <Input
              aria-label="chargeback-fee"
              value={chargebackFee}
              onChange={(e) => setChargebackFee(e.target.value)}
              disabled={!folioLive}
            />
            <Input
              aria-label="chargeback-reason"
              placeholder="reason"
              value={chargebackReason}
              onChange={(e) => setChargebackReason(e.target.value)}
              disabled={!folioLive}
            />
            <Button
              type="button"
              data-testid="record-chargeback"
              disabled={
                !folioLive || !chargebackPaymentId || !chargebackReason.trim() || chargeback.isPending
              }
              onClick={() => chargeback.mutate()}
            >
              Record chargeback
            </Button>
          </section>
        ) : null}

        {canAdjust ? (
          <section
            className="folio-advanced__section folio-advanced__form-row"
            data-testid="fx-adjustment-form"
          >
            <h2>FX adjustment</h2>
            <NativeSelect
              aria-label="fx-kind"
              value={fxKind}
              onChange={(e) => setFxKind(e.target.value as 'gain' | 'loss')}
              disabled={!folioLive}
            >
              <option value="loss">Loss</option>
              <option value="gain">Gain</option>
            </NativeSelect>
            <Input
              aria-label="fx-amount"
              value={fxAmount}
              onChange={(e) => setFxAmount(e.target.value)}
              disabled={!folioLive}
            />
            <Input
              aria-label="fx-reason"
              placeholder="reason"
              value={fxReason}
              onChange={(e) => setFxReason(e.target.value)}
              disabled={!folioLive}
            />
            <Button
              type="button"
              data-testid="post-fx-adjustment"
              disabled={!folioLive || !fxReason.trim() || fxAdjust.isPending || fxAmountMinor == null}
              onClick={() => fxAdjust.mutate()}
            >
              Post FX adjustment
            </Button>
          </section>
        ) : null}

        {canConfigureFx ? (
          <details
            className="folio-advanced__subsection"
            data-testid="fx-rates-editor"
            onToggle={(e) => setFxRatesEditorOpen(e.currentTarget.open)}
          >
            <summary>FX rates</summary>
            {fxRatesEditorOpen && fxRatesQ.isPending ? (
              <Skeleton label="Loading FX rates" />
            ) : (
            <>
            <ul className="ui-list">
              {(fxRatesQ.data?.rates ?? [])
                .filter((r) => r.effectiveTo === null)
                .map((r) => (
                  <li key={r.quoteId}>
                    {r.fromCurrency}→{r.toCurrency} @ {r.rate}
                  </li>
                ))}
            </ul>
            <div className="ui-row">
              <Input
                aria-label="fx-from"
                value={fxFrom}
                onChange={(e) => setFxFrom(e.target.value)}
                disabled={!folioLive}
              />
              <Input
                aria-label="fx-rate"
                value={fxRate}
                onChange={(e) => setFxRate(e.target.value)}
                disabled={!folioLive}
              />
            </div>
            <Button
              type="button"
              data-testid="create-fx-rate"
              disabled={!folioLive || createFx.isPending || !fxRateValid}
              onClick={() => createFx.mutate()}
            >
              Create FX rate
            </Button>
            </>
            )}
          </details>
        ) : null}

        <div className="folio-advanced__currency-grid">
          <Field
            label="Cash currency"
            control={
              <NativeSelect
                aria-label="cash-currency"
                data-testid="cash-currency"
                value={selectedPayCurrency}
                disabled={!policy.canPay || !folioLive}
                onChange={(e) => setPayCurrency(e.target.value)}
              >
                {payCurrencies.map((c) => (
                  <option key={`cash-${c}`} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          <Field
            label="Card authorization currency"
            control={
              <NativeSelect
                aria-label="authorize-currency"
                data-testid="authorize-currency"
                value={selectedPayCurrency}
                disabled={!policy.canPay || !folioLive}
                onChange={(e) => setPayCurrency(e.target.value)}
              >
                {payCurrencies.map((c) => (
                  <option key={`auth-${c}`} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          {selectedPayCurrency !== ledgerCurrency ? (
            <p className="muted">Indicative — captured at the rate in force at capture.</p>
            ) : null}
        </div>
        </div>
      </details>
      {voidInvoiceOpen ? (
        <FormDialog
          title="Void this invoice?"
          onClose={() => {
            if (voidInv.isPending) return;
            setVoidInvoiceOpen(false);
          }}
          actions={
            <>
              <Button
                type="button"
                disabled={voidInv.isPending}
                onClick={() => setVoidInvoiceOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                intent="destructive"
                data-testid="invoice-void-confirm"
                disabled={voidInv.isPending || !voidInvoiceReason.trim()}
                onClick={() => {
                  const reason = voidInvoiceReason.trim();
                  if (!reason) return;
                  setVoidInvoiceOpen(false);
                  voidInv.mutate(reason);
                }}
              >
                Void invoice
              </Button>
            </>
          }
        >
          <p className="muted">This cannot be undone.</p>
          <Field
            label="Reason"
            control={
              <Input
                aria-label="invoice-void-reason"
                data-testid="invoice-void-reason"
                value={voidInvoiceReason}
                onChange={(e) => setVoidInvoiceReason(e.target.value)}
              />
            }
          />
        </FormDialog>
      ) : null}
      {settlementCancelOpen ? (
        <FormDialog
          title="Cancel settlement"
          onClose={() => {
            if (settlementCancelPending) return;
            setSettlementCancelOpen(false);
          }}
          actions={
            <>
              <Button
                type="button"
                disabled={settlementCancelPending}
                onClick={() => setSettlementCancelOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                intent="destructive"
                data-testid="cancel-settlement-continue"
                disabled={settlementCancelPending || !settlementCancelReason.trim()}
                onClick={() => startSettlementCancel()}
              >
                Continue
              </Button>
            </>
          }
        >
          <div className="ui-stack">
            <p className="muted">
              Voids the active invoice if any, refunds the selected payments, and can reopen a
              same-day checkout.
            </p>
            <Field
              label="Reason"
              control={
                <Input
                  aria-label="cancel-settlement-reason"
                  data-testid="cancel-settlement-reason"
                  value={settlementCancelReason}
                  onChange={(e) => setSettlementCancelReason(e.target.value)}
                />
              }
            />
            {settlementRefundCandidates.length > 0 ? (
              <div className="ui-stack" data-testid="cancel-settlement-payments">
                {settlementRefundCandidates.map((p) => (
                  <div className="ui-choice-row" key={p.paymentId}>
                    <label className="ui-choice">
                      <Checkbox
                        data-testid={`cancel-settlement-pay-${p.paymentId}`}
                        checked={settlementCancelSelectedIds.includes(p.paymentId)}
                        onChange={() =>
                          setSettlementCancelSelectedIds((prev) =>
                            prev.includes(p.paymentId)
                              ? prev.filter((id) => id !== p.paymentId)
                              : [...prev, p.paymentId],
                          )
                        }
                      />
                      {`Refund ${tenderLabel(p)} · ${money(refundRemainingMinor(p))}`}
                    </label>
                  </div>
                ))}
              </div>
            ) : null}
            {checkedOutToday ? (
              <div className="ui-choice-row">
                <label className="ui-choice">
                  <Checkbox
                    aria-label="cancel-settlement-reopen"
                    data-testid="cancel-settlement-reopen"
                    checked={settlementCancelReopen}
                    onChange={(e) => setSettlementCancelReopen(e.target.checked)}
                  />
                  Also reopen the stay
                </label>
              </div>
            ) : null}
          </div>
        </FormDialog>
      ) : null}
      {settlementCancelConfirmOpen ? (
        <ConfirmDialog
          title="Cancel this settlement?"
          description="This voids the bill, refunds the selected payments, and cannot be undone as a single step."
          confirmLabel="Cancel settlement"
          intent="destructive"
          onCancel={() => {
            setSettlementCancelConfirmOpen(false);
            settlementCancelSessionRef.current = null;
            setSettlementCancelCanRetry(false);
          }}
          onConfirm={() => confirmSettlementCancel()}
        />
      ) : null}
      {voidPaymentId ? (
        <ConfirmDialog
          title="Void this payment?"
          description="This cannot be undone."
          confirmLabel="Void payment"
          intent="destructive"
          onCancel={() => setVoidPaymentId(null)}
          onConfirm={() => {
            const paymentId = voidPaymentId;
            setVoidPaymentId(null);
            voidPay.mutate(paymentId);
          }}
        />
      ) : null}
      {releasePaymentId ? (
        <ConfirmDialog
          title="Release damage deposit"
          description="Release the damage deposit hold?"
          confirmLabel="Release"
          intent="destructive"
          onCancel={() => setReleasePaymentId(null)}
          onConfirm={() => {
            const paymentId = releasePaymentId;
            setReleasePaymentId(null);
            voidPay.mutate(paymentId);
          }}
        />
      ) : null}
      {forfeitPaymentId ? (
        <FormDialog
          title="Forfeit damage deposit"
          onClose={() => {
            if (forfeitPending) return;
            setForfeitPaymentId(null);
          }}
          actions={
            <>
            <Button type="button" disabled={forfeitPending} onClick={() => setForfeitPaymentId(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              intent="destructive"
              data-testid="forfeit-submit"
              disabled={forfeitPending}
              onClick={() => {
                void submitForfeit();
              }}
            >
              {forfeitPostedMinor != null ? 'Retry capture' : 'Forfeit'}
            </Button>
            </>
          }
        >
          <p className="muted">
            Posts a damage charge for this amount to the folio, then takes it from the hold. The
            rest of the hold is released.
          </p>
          <Field
            label="Amount"
            control={
              <Input
                data-testid="forfeit-amount"
                value={forfeitAmount}
                disabled={forfeitPostedMinor != null}
                onChange={(e) => setForfeitAmount(e.target.value)}
              />
            }
          />
          {forfeitNote ? <Alert data-testid="forfeit-note">{forfeitNote}</Alert> : null}
        </FormDialog>
      ) : null}
      {checkoutOverrideOpen ? (
        <ConfirmDialog
          title="Depart with open balance?"
          description={`Depart with open balance ${money(balanceMinor ?? 0)}? This posts checkout with a balance override.`}
          confirmLabel="Check out"
          onCancel={() => setCheckoutOverrideOpen(false)}
          onConfirm={() => {
            setCheckoutOverrideOpen(false);
            checkOut.mutate(true);
          }}
        />
      ) : null}
      {earlyDepartOpen ? (
        <ConfirmDialog
          title="Early depart today?"
          description="Shorten the stay to today's business date. Remaining nights are released from inventory. The guest stays in house until checkout."
          confirmLabel="Early depart"
          onCancel={() => setEarlyDepartOpen(false)}
          onConfirm={() => {
            setEarlyDepartOpen(false);
            earlyDepart.mutate();
          }}
        />
      ) : null}
      {closeWindowId ? (
        <ConfirmDialog
          title="Close this folio window?"
          description="This closes the folio window on the stay."
          confirmLabel="Close window"
          onCancel={() => setCloseWindowId(null)}
          onConfirm={() => {
            const id = closeWindowId;
            setCloseWindowId(null);
            closeWindow.mutate(id);
          }}
        />
      ) : null}
    </>
  );
}
