import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { addCalendarDays, type FrontDeskItem, type PropertyFormat } from '@hospai/client-core';
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Input,
  NativeSelect,
  Skeleton,
  roomStatusWord,
} from '@hospai/ui-kit';
import { api, asClassified, tenant } from '../client.js';
import { classifiedUserMessage } from '../copy/classified-user-message.js';
import { isQueuedResult, queuedWriteCopy } from '../copy/is-queued-result.js';
import { minorToMajorInput, parseMajorToMinor } from '../money.js';
import { propertyLocalToday } from '../status/property-local-today.js';
import { useFormat, usePropertyTimeZone } from '../shell/PropertyFormat.js';
import { usePostableProducts } from './product-picker.js';
import { FormDialog } from '../shell/FormDialog.js';

function failureCopy(err: unknown, fallback: string, fmt?: PropertyFormat): string {
  return classifiedUserMessage(asClassified(err), { fallback, fmt });
}

/**
 * Codes an operator never posts as an incidental: `SYSTEM_CHARGE_CODES` in
 * packages/do-runtime (the DO writes them, or money-ops owns them — DAMAGE is
 * authorize/forfeit) plus TAX, which the tax engine posts. A test pins the
 * system half against do-runtime.
 */
export const NON_INCIDENTAL_CODES: ReadonlySet<string> = new Set([
  'ROOM',
  'PAYMENT',
  'CANCEL',
  'NO_SHOW',
  'DISCOUNT',
  'DAMAGE',
  'FX_GAIN',
  'FX_LOSS',
  'CHARGEBACK_FEE',
  'TAX',
]);

/** Positive amount with at most two decimals — the folio's major-unit field shape. */
export function validAmount(raw: string): boolean {
  if (!/^\d+(\.\d{1,2})?$/.test(raw.trim())) return false;
  return parseMajorToMinor(raw.trim()) > 0;
}

/**
 * Assign a physical room from the arrivals board (R1.3): lists the free rooms
 * of the booked type for the stay and POSTs `reservations.assign_room`.
 * Dirty rooms are listed — assignment allows them; check-in keeps its gate.
 */
export function AssignRoomDialog({
  row,
  guestName,
  onClose,
  onDone,
}: {
  row: FrontDeskItem;
  guestName: string;
  onClose: () => void;
  onDone: (message: string, intent: 'settled' | 'attention') => void;
}) {
  const queryClient = useQueryClient();
  const { fmt } = useFormat();
  const propertyId = tenant.propertyId;
  const roomTypeId = typeof row.roomTypeId === 'string' ? row.roomTypeId : undefined;
  const arrival = row.arrivalDate ?? '';
  const [roomId, setRoomId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const freeQ = useQuery({
    queryKey: ['front-desk-available', propertyId, arrival, row.departureDate, roomTypeId ?? null],
    queryFn: () =>
      api.getAvailableRooms(propertyId, {
        fromDate: arrival,
        toDate: row.departureDate,
        ...(roomTypeId ? { roomTypeId } : {}),
      }),
    enabled: arrival.length > 0,
    retry: false,
  });
  const rooms = freeQ.data?.rooms ?? [];
  const chosen = roomId || rooms[0]?.roomId || '';

  const assign = useMutation({
    mutationFn: () =>
      api.assignRoom(propertyId, row.reservationId, chosen, `assign:${row.reservationId}:${chosen}`),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['board'] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-tape', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-free', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-available', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-summary', propertyId] });
      const code = rooms.find((r) => r.roomId === chosen)?.code ?? chosen;
      const queued = isQueuedResult(result);
      onDone(
        queued ? queuedWriteCopy() : `Room ${code} assigned to ${guestName}.`,
        queued ? 'attention' : 'settled',
      );
    },
    onError: (err) => setError(failureCopy(err, 'Could not assign the room.', fmt)),
  });

  let body;
  if (freeQ.isError) {
    body = <Alert>{failureCopy(freeQ.error, 'Could not load free rooms.', fmt)}</Alert>;
  } else if (!freeQ.isSuccess) {
    body = <Skeleton label="Loading free rooms" />;
  } else if (rooms.length === 0) {
    body = <EmptyState kind="empty" title="No free room of this type for the whole stay." />;
  } else {
    body = (
      <Field
        label="Room"
        control={
          <NativeSelect value={chosen} onChange={(e) => setRoomId(e.target.value)}>
            {rooms.map((r) => (
              <option key={r.roomId} value={r.roomId}>
                {r.code} · {roomStatusWord(r.status)}
              </option>
            ))}
          </NativeSelect>
        }
      />
    );
  }

  return (
    <FormDialog
      title={`Assign room — ${guestName}`}
      onClose={onClose}
      actions={
        <>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            intent="primary"
            disabled={!chosen || assign.isPending}
            onClick={() => {
              setError(null);
              assign.mutate();
            }}
          >
            Assign
          </Button>
        </>
      }
    >
      {body}
      {error ? <Alert>{error}</Alert> : null}
    </FormDialog>
  );
}

/**
 * Move a checked-in guest to another same-type room (R1.19) through
 * `reservations.assign_room`. Candidates are clean or inspected and vacant
 * for the rest of the stay; the current room is excluded, and so is a room
 * another guest is still checked in to (a guest due out today), which the
 * server would refuse. A reason is required.
 */
export function MoveRoomDialog({
  row,
  guestName,
  onClose,
  onDone,
}: {
  row: FrontDeskItem;
  guestName: string;
  onClose: () => void;
  onDone: (message: string, intent: 'settled' | 'attention') => void;
}) {
  const queryClient = useQueryClient();
  const { fmt } = useFormat();
  const timeZone = usePropertyTimeZone();
  const propertyId = tenant.propertyId;
  const roomTypeId = typeof row.roomTypeId === 'string' ? row.roomTypeId : undefined;
  const arrival = row.arrivalDate ?? '';
  const departure = row.departureDate ?? '';
  const today = timeZone ? propertyLocalToday(timeZone) : '';
  const fromDate = arrival && today ? (arrival > today ? arrival : today) : '';
  const toDate = fromDate
    ? departure > fromDate
      ? departure
      : addCalendarDays(fromDate, 1)
    : '';
  const fromRoom = typeof row.roomId === 'string' ? row.roomId : '';
  const [roomId, setRoomId] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const freeQ = useQuery({
    queryKey: ['front-desk-available', propertyId, fromDate, toDate, roomTypeId ?? null],
    queryFn: () =>
      api.getAvailableRooms(propertyId, {
        fromDate,
        toDate,
        ...(roomTypeId ? { roomTypeId } : {}),
      }),
    enabled: fromDate.length > 0 && toDate.length > 0,
    retry: false,
  });
  const roomsQ = useQuery({
    queryKey: ['rooms', propertyId],
    queryFn: () => api.listRooms(propertyId),
    retry: false,
  });
  const typesQ = useQuery({
    queryKey: ['room-types', propertyId, 'active'],
    queryFn: () => api.listRoomTypes(propertyId, { status: 'active' }),
    enabled: Boolean(roomTypeId),
    retry: false,
  });
  const rooms = (freeQ.data?.rooms ?? []).filter(
    (r) =>
      r.roomId !== fromRoom &&
      !r.occupiedNow &&
      (r.status === 'clean' || r.status === 'inspected'),
  );
  const chosen = roomId || rooms[0]?.roomId || '';
  const reasonTrimmed = reason.trim();
  const typeName =
    typesQ.data?.roomTypes.find((t) => t.roomTypeId === roomTypeId)?.name ?? 'this type';
  const oldCode =
    roomsQ.data?.rooms.find((r) => r.roomId === fromRoom)?.code ?? (fromRoom || 'the current room');

  const move = useMutation({
    mutationFn: () =>
      api.assignRoom(
        propertyId,
        row.reservationId,
        chosen,
        `move:${row.reservationId}:${fromRoom}:${chosen}:${reasonTrimmed}`,
        { reason: reasonTrimmed },
      ),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['board'] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-tape', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-free', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-available', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['front-desk-summary', propertyId] });
      // Housekeeping reads room status from ['rooms'] and queues the now-dirty old room in its priorities.
      void queryClient.invalidateQueries({ queryKey: ['rooms', propertyId] });
      void queryClient.invalidateQueries({ queryKey: ['housekeeping-priorities', propertyId] });
      void queryClient.invalidateQueries({
        queryKey: ['reservation', propertyId, row.reservationId],
      });
      const code = rooms.find((r) => r.roomId === chosen)?.code ?? chosen;
      const queued = isQueuedResult(result);
      onDone(
        queued
          ? queuedWriteCopy()
          : `Moved ${guestName} from ${oldCode} to ${code}. Room ${oldCode} is now dirty.`,
        queued ? 'attention' : 'settled',
      );
    },
    onError: (err) => setError(failureCopy(err, 'Could not move the room.', fmt)),
  });

  let body;
  if (freeQ.isError) {
    body = <Alert>{failureCopy(freeQ.error, 'Could not load free rooms.', fmt)}</Alert>;
  } else if (!freeQ.isSuccess) {
    body = <Skeleton label="Loading free rooms" />;
  } else if (rooms.length === 0) {
    body = (
      <EmptyState
        kind="empty"
        title={`No clean, vacant ${typeName} room for the rest of the stay.`}
      />
    );
  } else {
    body = (
      <>
        <Field
          label="Room"
          control={
            <NativeSelect value={chosen} onChange={(e) => setRoomId(e.target.value)}>
              {rooms.map((r) => (
                <option key={r.roomId} value={r.roomId}>
                  {r.code} · {roomStatusWord(r.status)}
                </option>
              ))}
            </NativeSelect>
          }
        />
        <Field
          label="Reason"
          control={<Input value={reason} onChange={(e) => setReason(e.target.value)} />}
        />
      </>
    );
  }

  return (
    <FormDialog
      title={`Move room — ${guestName}`}
      onClose={onClose}
      actions={
        <>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            intent="primary"
            disabled={!chosen || reasonTrimmed.length === 0 || move.isPending}
            onClick={() => {
              setError(null);
              move.mutate();
            }}
          >
            Move
          </Button>
        </>
      }
    >
      {body}
      {error ? <Alert>{error}</Alert> : null}
    </FormDialog>
  );
}

/**
 * Post an incidental charge from the board (R1.3) through the existing
 * `folio.add_item` route. The server enforces `no_post` and folio state.
 */
export function PostChargeDialog({
  row,
  guestName,
  onClose,
  onDone,
}: {
  row: FrontDeskItem;
  guestName: string;
  onClose: () => void;
  onDone: (message: string, intent: 'settled' | 'attention') => void;
}) {
  const queryClient = useQueryClient();
  const { money, fmt } = useFormat();
  const propertyId = tenant.propertyId;
  const [opId] = useState(() => `incidental:${row.reservationId}:${crypto.randomUUID()}`);
  const [code, setCode] = useState('');
  const [productId, setProductId] = useState('');
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const products = usePostableProducts();

  const codesQ = useQuery({
    queryKey: ['charge-codes', propertyId],
    queryFn: () => api.listChargeCodes(propertyId, { status: 'all' }),
    retry: false,
  });
  const codes = (
    (codesQ.data?.codes ?? []) as Array<{ code: string; name: string; status?: string }>
  ).filter((c) => c.status !== 'archived' && !NON_INCIDENTAL_CODES.has(c.code));
  const byProduct = products.hasProducts;
  const chosen = byProduct
    ? (products.byId.get(productId)?.chargeCode ?? '')
    : code || (codes.some((c) => c.code === 'MISC') ? 'MISC' : codes[0]?.code) || '';
  const canPost = chosen.length > 0 && validAmount(amount);

  const post = useMutation({
    mutationFn: () =>
      api.addFolioLine(
        propertyId,
        row.reservationId,
        { chargeCode: chosen, amountMinor: parseMajorToMinor(amount.trim()) },
        opId,
      ),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['folio', propertyId, row.reservationId] });
      const queued = isQueuedResult(result);
      onDone(
        queued ? queuedWriteCopy() : `Charge posted to ${guestName}.`,
        queued ? 'attention' : 'settled',
      );
    },
    onError: (err) => setError(failureCopy(err, 'Could not post the charge.', fmt)),
  });

  return (
    <FormDialog
      title={`Post charge — ${guestName}`}
      onClose={onClose}
      actions={
        <>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            intent="primary"
            disabled={!canPost || post.isPending}
            onClick={() => {
              setError(null);
              post.mutate();
            }}
          >
            Post
          </Button>
        </>
      }
    >
      {products.query.isPending ? (
        <Skeleton aria-label="Loading products" />
      ) : byProduct ? (
        <>
          <Field
            label="Product"
            control={
              <NativeSelect
                value={productId}
                onChange={(e) => {
                  const item = products.byId.get(e.target.value);
                  setProductId(e.target.value);
                          if (item) setAmount(minorToMajorInput(item.defaultAmountMinor));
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
          <Field
            label="Amount"
            control={
              <Input placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
            }
          />
        </>
      ) : codesQ.isError ? (
        <Alert>{failureCopy(codesQ.error, 'Could not load charge codes.', fmt)}</Alert>
      ) : !codesQ.isSuccess ? (
        <Skeleton aria-label="Loading charge codes" />
      ) : (
        <>
          {products.query.isError ? (
            <Alert intent="attention">Products unavailable — posting by charge code.</Alert>
          ) : null}
          <Field
            label="Charge code"
            control={
              <NativeSelect value={chosen} onChange={(e) => setCode(e.target.value)}>
                {codes.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} · {c.name}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          <Field
            label="Amount"
            control={
              <Input placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
            }
          />
        </>
      )}
      {error ? <Alert>{error}</Alert> : null}
    </FormDialog>
  );
}
