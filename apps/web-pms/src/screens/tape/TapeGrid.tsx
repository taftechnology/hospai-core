import { addCalendarDays, type FrontDeskItem, type GuestRowState } from '@hospai/client-core';
import { Link } from 'react-router';
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { RoomStatus } from '@hospai/ui-kit';
import { bookHref } from '../../status/book-href.js';
import { useFormat } from '../../shell/PropertyFormat.js';
import { assignLanes, stayDrawnEnd, stayTracks, type StayTrackSpan } from './stay-tracks.js';
import { BlockedBar, StayBar } from './StayBar.js';
import { TapeFreeRow } from './TapeFreeRow.js';
import type { TapeCondition } from './tape-filter.js';

type RoomRow = {
  roomId: string;
  roomTypeId: string;
  code: string;
  status: string;
};

type OooRow = {
  oooId: string;
  roomId: string;
  startDate: string;
  endDate: string;
  reason: string | null;
};

type RoomTypeLabel = { roomTypeId: string; name?: string; code?: string };

function typeLabel(id: string, types: RoomTypeLabel[]): string {
  const hit = types.find((t) => t.roomTypeId === id);
  return hit?.name || hit?.code || 'Room type unavailable';
}

function blockTypeId(block: FrontDeskItem): string {
  const rt = block.roomTypeId;
  return typeof rt === 'string' ? rt : '';
}

type FocusCell = { row: number; col: number };

type StayLaneItem = {
  kind: 'stay';
  block: FrontDeskItem;
  span: StayTrackSpan;
  colStart: number;
  colEnd: number;
  arrivalDate: string;
  order: number;
};
type OooLaneItem = {
  kind: 'ooo';
  row: OooRow;
  span: StayTrackSpan;
  colStart: number;
  colEnd: number;
  arrivalDate: string;
  order: number;
};
type RoomLaneItem = StayLaneItem | OooLaneItem;

type GroupLayout = {
  unassignedLanes: StayLaneItem[][];
  /** Lanes per room; always at least one (an empty room is one empty lane). */
  roomLanes: Map<string, RoomLaneItem[][]>;
};

function spanCoversDay(span: StayTrackSpan, dayIndex: number): boolean {
  const cellStart = 2 + dayIndex * 2;
  const cellEnd = cellStart + 2;
  return span.colStart < cellEnd && span.colEnd > cellStart;
}

function cellTabIndexFor(
  rowIndex: number,
  col: number,
  focus: FocusCell,
  barSpans: StayTrackSpan[],
): number {
  if (focus.row !== rowIndex || focus.col !== col) return -1;
  if (barSpans.some((span) => spanCoversDay(span, col))) return -1;
  return 0;
}

function barTabIndexFor(rowIndex: number, focus: FocusCell, span: StayTrackSpan): number {
  if (focus.row !== rowIndex) return -1;
  return spanCoversDay(span, focus.col) ? 0 : -1;
}

function oooBarLabel(reason: string | null): string {
  const trimmed = reason?.trim();
  return trimmed ? `Maintenance · ${trimmed}` : 'Maintenance';
}

export function TapeGrid({
  from,
  to,
  dates,
  today,
  rooms,
  blocks,
  ooo,
  states,
  typeRows,
  conditions,
  availabilityTypeIds,
  hideUnassigned,
}: {
  from: string;
  to: string;
  dates: string[];
  today: string | null;
  rooms: RoomRow[];
  blocks: FrontDeskItem[];
  ooo: OooRow[];
  states: Record<string, GuestRowState | undefined>;
  typeRows: RoomTypeLabel[];
  /** Each room's condition today, or null when today is outside the window. */
  conditions: Map<string, TapeCondition> | null;
  /** Room types the Free and Occupancy rows total over (room-type filter only). */
  availabilityTypeIds: Set<string>;
  /** A status filter is on: unassigned lanes are not rooms, so they step aside. */
  hideUnassigned: boolean;
}) {
  const { date, tapeDay } = useFormat();
  const tapeCols = String(Math.max(dates.length, 1));

  const groups: Array<{ typeId: string; rooms: RoomRow[] }> = [];
  const seen = new Set<string>();
  for (const r of rooms) {
    if (seen.has(r.roomTypeId)) continue;
    seen.add(r.roomTypeId);
    groups.push({
      typeId: r.roomTypeId,
      rooms: rooms.filter((x) => x.roomTypeId === r.roomTypeId),
    });
  }

  const assignedByRoom = new Map<string, FrontDeskItem[]>();
  const unassignedByType = new Map<string, FrontDeskItem[]>();
  for (const b of blocks) {
    if (b.roomId == null) {
      if (hideUnassigned) continue;
      const tid = blockTypeId(b) || groups[0]?.typeId || '';
      const list = unassignedByType.get(tid) ?? [];
      list.push(b);
      unassignedByType.set(tid, list);
    } else {
      const list = assignedByRoom.get(b.roomId) ?? [];
      list.push(b);
      assignedByRoom.set(b.roomId, list);
    }
  }

  /** The bar a block draws, or null when it is outside the window. Overstays run through today. */
  function stayItem(block: FrontDeskItem, order: number): StayLaneItem | null {
    const arrivalDate = block.arrivalDate ?? from;
    const span = stayTracks(
      arrivalDate,
      stayDrawnEnd(block.status, block.departureDate, today),
      dates,
    );
    if (!span) return null;
    return { kind: 'stay', block, span, colStart: span.colStart, colEnd: span.colEnd, arrivalDate, order };
  }

  const layouts = new Map<string, GroupLayout>();
  let totalDataRows = 1;
  for (const g of groups) {
    const unassignedLanes = assignLanes(
      (unassignedByType.get(g.typeId) ?? [])
        .map((block, i) => stayItem(block, i))
        .filter((x): x is StayLaneItem => x != null),
    );
    const roomLanes = new Map<string, RoomLaneItem[][]>();
    for (const room of g.rooms) {
      // Stays first, then maintenance, so a tie in arrival keeps today's DOM order. The earlier
      // arrival (an overstay) takes the first lane; only a real overlap adds a lane.
      const stays = (assignedByRoom.get(room.roomId) ?? [])
        .map((block, i) => stayItem(block, i))
        .filter((x): x is StayLaneItem => x != null);
      const blocked = ooo
        .filter((row) => row.roomId === room.roomId)
        .map((row, i): OooLaneItem | null => {
          const span = stayTracks(row.startDate, row.endDate, dates);
          if (!span) return null;
          return {
            kind: 'ooo',
            row,
            span,
            colStart: span.colStart,
            colEnd: span.colEnd,
            arrivalDate: row.startDate,
            order: stays.length + i,
          };
        })
        .filter((x): x is OooLaneItem => x != null);
      const lanes = assignLanes<RoomLaneItem>([...stays, ...blocked]).map((lane) =>
        [...lane].sort((x, y) => x.order - y.order),
      );
      roomLanes.set(room.roomId, lanes.length > 0 ? lanes : [[]]);
      totalDataRows += roomLanes.get(room.roomId)!.length;
    }
    layouts.set(g.typeId, { unassignedLanes, roomLanes });
    totalDataRows += unassignedLanes.length;
  }
  const [focus, setFocus] = useState<FocusCell>({ row: 1, col: 0 });
  const scrollerRef = useRef<HTMLDivElement>(null);
  const skipMountFocus = useRef(true);

  useEffect(() => {
    if (skipMountFocus.current) {
      skipMountFocus.current = false;
      return;
    }
    const root = scrollerRef.current;
    if (!root) return;
    const target = root.querySelector('[tabindex="0"]');
    if (target instanceof HTMLElement) target.focus();
  }, [focus]);

  const moveFocus = useCallback(
    (next: FocusCell) => {
      const row = Math.max(1, Math.min(totalDataRows - 1, next.row));
      const col = Math.max(0, Math.min(dates.length - 1, next.col));
      setFocus({ row, col });
    },
    [dates.length, totalDataRows],
  );

  function onGridKeyDown(e: KeyboardEvent) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      moveFocus({ row: focus.row, col: focus.col + 1 });
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      moveFocus({ row: focus.row, col: focus.col - 1 });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveFocus({ row: focus.row + 1, col: focus.col });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveFocus({ row: focus.row - 1, col: focus.col });
    } else if (e.key === 'Home') {
      e.preventDefault();
      moveFocus({ row: focus.row, col: 0 });
    } else if (e.key === 'End') {
      e.preventDefault();
      moveFocus({ row: focus.row, col: dates.length - 1 });
    }
  }

  let renderRow = 1;

  /** Dirty today: only the business-date column, only where the shared condition says dirty. */
  function dirtyHere(roomId: string, d: string): boolean {
    return d === today && conditions?.get(roomId) === 'dirty';
  }

  return (
    <div
      ref={scrollerRef}
      className="tape-scroller"
      role="grid"
      aria-label="Room plan"
      onKeyDown={onGridKeyDown}
    >
      <div
        className="tape-row tape-row--head"
        role="row"
        style={{ ['--tape-cols' as string]: tapeCols }}
      >
        <div className="tape-room tape-corner" role="columnheader">
          Room
        </div>
        {dates.map((d, i) => (
          <div
            key={d}
            className={`tape-header-cell tabular-nums${d === today ? ' tape-header-cell--today' : ''}`}
            role="columnheader"
            style={{ ['--tape-col' as string]: String(2 + i * 2) }}
          >
            {tapeDay(d, dates.length <= 7)}
          </div>
        ))}
      </div>

      {groups.map((g) => {
        const typeName = typeLabel(g.typeId, typeRows);
        const { unassignedLanes, roomLanes } = layouts.get(g.typeId)!;

        return (
          <section key={g.typeId}>
            <div className="tape-band" role="row">
              <div className="tape-band__label" role="rowheader">
                {typeName}
              </div>
            </div>
            {unassignedLanes.map((lane, li) => {
              const rIdx = renderRow++;
              const laneBarSpans = lane.map(({ span }) => span);
              return (
                <div
                  key={`un-${g.typeId}-${li}`}
                  data-testid={li === 0 ? 'tape-unassigned' : undefined}
                  className="tape-row content-visibility-auto"
                  role="row"
                  style={{ ['--tape-cols' as string]: tapeCols }}
                >
                  <div className="tape-room" role="rowheader">
                    Unassigned
                  </div>
                  {dates.map((d, i) => {
                    const bookable = today != null && d >= today;
                    const col = i;
                    if (bookable) {
                      return (
                        <Link
                          key={d}
                          to={bookHref({
                            arrival: d,
                            departure: addCalendarDays(d, 1),
                            roomTypeId: g.typeId,
                          })}
                          aria-label={`Book ${typeName} on ${date(d)}`}
                          className={`tape-cell tape-cell--bookable${d === today ? ' tape-cell--today' : ''}`}
                          role="gridcell"
                          tabIndex={cellTabIndexFor(rIdx, col, focus, laneBarSpans)}
                          onFocus={() => setFocus({ row: rIdx, col })}
                          style={{ ['--tape-col' as string]: String(2 + i * 2) }}
                        />
                      );
                    }
                    return (
                      <div
                        key={d}
                        className={`tape-cell${d === today ? ' tape-cell--today' : ''}`}
                        role="gridcell"
                        tabIndex={cellTabIndexFor(rIdx, col, focus, laneBarSpans)}
                        onFocus={() => setFocus({ row: rIdx, col })}
                        style={{ ['--tape-col' as string]: String(2 + i * 2) }}
                      />
                    );
                  })}
                  {lane.map(({ block, span }) => (
                    <StayBar
                      key={block.reservationId}
                      block={block}
                      state={states[block.guestRef]}
                      span={span}
                      today={today}
                      roomTypeName={typeName}
                      tabIndex={barTabIndexFor(rIdx, focus, span)}
                      onFocus={() => {
                        const col =
                          focus.row === rIdx && spanCoversDay(span, focus.col)
                            ? focus.col
                            : dates.findIndex((_, dayIdx) => spanCoversDay(span, dayIdx));
                        if (col >= 0) setFocus({ row: rIdx, col });
                      }}
                    />
                  ))}
                </div>
              );
            })}
            {g.rooms.map((room) => {
              const lanes = roomLanes.get(room.roomId)!;
              return (
                <Fragment key={room.roomId}>
                  {lanes.map((lane, li) => {
                    const rIdx = renderRow++;
                    const first = li === 0;
                    const laneBarSpans = lane
                      .filter((item): item is StayLaneItem => item.kind === 'stay')
                      .map((item) => item.span);
                    return (
                      <div
                        key={first ? room.roomId : `${room.roomId}-lane-${li}`}
                        className="tape-row content-visibility-auto"
                        role="row"
                        style={{ ['--tape-cols' as string]: tapeCols }}
                      >
                        <div className="tape-room min-w-0" role="rowheader">
                          <b>{room.code}</b>
                          {first ? <RoomStatus status={room.status} /> : null}
                        </div>
                        {dates.map((d, i) => {
                          const bookable = today != null && d >= today;
                          const col = i;
                          const dirty = first && dirtyHere(room.roomId, d);
                          if (bookable) {
                            return (
                              <Link
                                key={d}
                                to={bookHref({
                                  arrival: d,
                                  departure: addCalendarDays(d, 1),
                                  roomTypeId: room.roomTypeId,
                                  roomId: room.roomId,
                                })}
                                aria-label={`Book ${typeName} on ${date(d)}`}
                                className={`tape-cell tape-cell--bookable${d === today ? ' tape-cell--today' : ''}${dirty ? ' tape-cell--state' : ''}`}
                                role="gridcell"
                                tabIndex={cellTabIndexFor(rIdx, col, focus, laneBarSpans)}
                                onFocus={() => setFocus({ row: rIdx, col })}
                                style={{ ['--tape-col' as string]: String(2 + i * 2) }}
                              >
                                {dirty ? <span className="room-cond room-cond--dirty">Dirty</span> : null}
                              </Link>
                            );
                          }
                          return (
                            <div
                              key={d}
                              className={`tape-cell${d === today ? ' tape-cell--today' : ''}${dirty ? ' tape-cell--state' : ''}`}
                              role="gridcell"
                              tabIndex={cellTabIndexFor(rIdx, col, focus, laneBarSpans)}
                              onFocus={() => setFocus({ row: rIdx, col })}
                              style={{ ['--tape-col' as string]: String(2 + i * 2) }}
                            >
                              {dirty ? <span className="room-cond room-cond--dirty">Dirty</span> : null}
                            </div>
                          );
                        })}
                        {lane.map((item) => {
                          if (item.kind === 'ooo') {
                            return (
                              <BlockedBar
                                key={item.row.oooId}
                                label={oooBarLabel(item.row.reason)}
                                span={item.span}
                              />
                            );
                          }
                          const { block, span } = item;
                          return (
                            <StayBar
                              key={block.reservationId}
                              block={block}
                              state={states[block.guestRef]}
                              span={span}
                              today={today}
                              roomCode={room.code}
                              roomTypeName={typeName}
                              tabIndex={barTabIndexFor(rIdx, focus, span)}
                              onFocus={() => {
                                const col =
                                  focus.row === rIdx && spanCoversDay(span, focus.col)
                                    ? focus.col
                                    : dates.findIndex((_, dayIdx) => spanCoversDay(span, dayIdx));
                                if (col >= 0) setFocus({ row: rIdx, col });
                              }}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </Fragment>
              );
            })}
          </section>
        );
      })}

      <TapeFreeRow
        dates={dates}
        tapeCols={tapeCols}
        roomTypeIdsOnTape={availabilityTypeIds}
        from={from}
        to={to}
      />
    </div>
  );
}
