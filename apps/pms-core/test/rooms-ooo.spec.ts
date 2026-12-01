import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_WRITER_COMMAND_IDS,
  NO_AVAILABILITY,
  NOT_FOUND,
  OOO_INVALID_RANGE,
  OOO_BEYOND_HORIZON,
  OOO_RANGE_OVERLAP,
  OOO_ROOM_ASSIGNED,
  OOO_VIA_RANGE,
  ROOM_ALREADY_ASSIGNED,
  ROOM_NOT_READY,
  ROOM_OUT_OF_ORDER,
} from '@hospai/contracts';
import { HORIZON_DAYS } from '@hospai/pms-inventory';
import { NIGHT_AUDIT_STEPS } from '../src/property-do';
import type { PropertyDO } from '../src/property-do';
import { addCalendarDays } from './date-helpers';
import {
  createGuest,
  idemFor,
  orgStub,
  provisionedPropertyStub,
  seedBarRatesForHorizon,
  TEST_OWNER_ACTOR,
} from './guest-helpers';

async function provisionedPropertyWithGuest(name: string) {
  const { stub, orgId } = await provisionedPropertyStub(name, 'UTC', 'USD');
  const org = orgStub(orgId);
  await org.ensureMetaOrgId(orgId);
  const guest = await createGuest(org, name, `guest_${name}`, 'Test Guest');
  return { stub, orgId, guestRef: guest.guestRef };
}

async function addRoomType(stub: DurableObjectStub<PropertyDO>, roomTypeId: string, roomCount: number) {
  const input = {
    roomTypeId,
    code: 'KING',
    name: 'King Room',
    roomCount,
    maxOccupancy: 2,
    maxAdults: 2,
  };
  const result = await stub.tryAddRoomType(TEST_OWNER_ACTOR, input, await idemFor(`add-${roomTypeId}`, input));
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('add room type failed');
  await stub.flushOutbox();
  await seedBarRatesForHorizon(stub, roomTypeId, result.fromDate);
  return result;
}

async function createRoom(
  stub: DurableObjectStub<PropertyDO>,
  roomId: string,
  code: string,
  roomTypeId = 'rt_king',
) {
  const room = { roomId, roomTypeId, code };
  expect(await stub.tryCreateRoom(TEST_OWNER_ACTOR, room, await idemFor(`rm-${roomId}`, room))).toMatchObject({
    ok: true,
  });
}

async function bookConfirmed(
  stub: DurableObjectStub<PropertyDO>,
  guestRef: string,
  reservationId: string,
  arrival: string,
  departure: string,
) {
  const create = {
    reservationId,
    roomTypeId: 'rt_king',
    guestRef,
    arrivalDate: arrival,
    departureDate: departure,
  };
  expect(
    await stub.tryCreateReservation(TEST_OWNER_ACTOR, create, await idemFor(`c-${reservationId}`, create)),
  ).toMatchObject({ ok: true });
}

async function setupOoo(name: string) {
  const { stub, orgId, guestRef } = await provisionedPropertyWithGuest(name);
  const added = await addRoomType(stub, 'rt_king', 5);
  await createRoom(stub, 'rm_1', '101');
  return { stub, orgId, guestRef, open: added.fromDate };
}

async function setOoo(
  stub: DurableObjectStub<PropertyDO>,
  input: { roomId: string; startDate: string; endDate: string; oooId?: string; reason?: string; releaseReason?: string },
  key: string,
) {
  const payload = {
    roomId: input.roomId,
    startDate: input.startDate,
    endDate: input.endDate,
    ...(input.oooId ? { oooId: input.oooId } : {}),
  };
  return stub.trySetOooRange(TEST_OWNER_ACTOR, input, await idemFor(key, payload));
}

describe('rooms.set_ooo_range', () => {
  it('1. vacant [open, open+3) increments blocked three nights; status OOO; events', async () => {
    const { stub, open } = await setupOoo(`ooo-1-${crypto.randomUUID()}`);
    const endDate = addCalendarDays(open, 3);
    const before = await stub.readAvailabilityDay('rt_king', open);
    const result = await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate }, 'ooo-1');
    expect(result).toMatchObject({ ok: true, roomId: 'rm_1' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.oooId).toMatch(/^ooo_/);

    for (let i = 0; i < 3; i++) {
      const day = await stub.readAvailabilityDay('rt_king', addCalendarDays(open, i));
      expect(day?.blocked).toBe((before?.blocked ?? 0) + 1);
      expect(day?.physical).toBe(before?.physical);
      expect(day?.sold).toBe(before?.sold);
      expect(day?.free).toBe((before?.free ?? 0) - 1);
    }
    const afterRange = await stub.readAvailabilityDay('rt_king', endDate);
    expect(afterRange?.blocked).toBe(before?.blocked);

    const rooms = await stub.listRooms();
    expect(rooms.rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('out_of_order');

    const events = await stub.listOutboxEventTypes();
    expect(events.filter((e) => e === 'availability.changed')).toHaveLength(1);
    expect(events.filter((e) => e === 'room.ooo_changed')).toHaveLength(1);
    const payloads = await stub.listOutboxPayloads();
    const ooo = payloads.find((p) => p.eventType === 'room.ooo_changed');
    expect(JSON.parse(ooo!.payload)).toMatchObject({ action: 'created', roomId: 'rm_1' });
  });

  it('2. same idempotency key replay is alreadyApplied; no second audit/outbox', async () => {
    const { stub, open } = await setupOoo(`ooo-2-${crypto.randomUUID()}`);
    const endDate = addCalendarDays(open, 3);
    const input = { roomId: 'rm_1', startDate: open, endDate };
    const first = await setOoo(stub, input, 'ooo-2');
    expect(first).toMatchObject({ ok: true });
    const audit1 = await stub.listAuditLog(TEST_OWNER_ACTOR, { limit: 500 });
    expect(audit1.ok).toBe(true);
    const oooAudits1 = (
      audit1 as unknown as { ok: true; rows: Array<{ commandId: string }> }
    ).rows.filter((r) => r.commandId === 'rooms.set_ooo_range');
    const events1 = (await stub.listOutboxEventTypes()).length;
    const second = await setOoo(stub, input, 'ooo-2');
    expect(second).toMatchObject({ ok: true, alreadyApplied: true });
    const audit2 = await stub.listAuditLog(TEST_OWNER_ACTOR, { limit: 500 });
    const oooAudits2 = (
      audit2 as unknown as { ok: true; rows: Array<{ commandId: string }> }
    ).rows.filter((r) => r.commandId === 'rooms.set_ooo_range');
    expect(oooAudits2).toHaveLength(oooAudits1.length);
    expect((await stub.listOutboxEventTypes()).length).toBe(events1);
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(1);
  });

  it('3. book blocked night → NO_AVAILABILITY; night after endDate succeeds', async () => {
    const name = `ooo-3-${crypto.randomUUID()}`;
    const { stub, guestRef } = await provisionedPropertyWithGuest(name);
    const added = await addRoomType(stub, 'rt_king', 1);
    const open = added.fromDate;
    await createRoom(stub, 'rm_1', '101');
    const endDate = addCalendarDays(open, 1);
    expect(await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate }, 'ooo-3')).toMatchObject({ ok: true });
    const blocked = {
      reservationId: `res_b_${crypto.randomUUID()}`,
      roomTypeId: 'rt_king',
      guestRef,
      arrivalDate: open,
      departureDate: addCalendarDays(open, 1),
    };
    expect(
      await stub.tryCreateReservation(TEST_OWNER_ACTOR, blocked, await idemFor('book-b', blocked)),
    ).toMatchObject({ ok: false, error: NO_AVAILABILITY });
    const after = {
      reservationId: `res_a_${crypto.randomUUID()}`,
      roomTypeId: 'rt_king',
      guestRef,
      arrivalDate: endDate,
      departureDate: addCalendarDays(endDate, 1),
    };
    expect(
      await stub.tryCreateReservation(TEST_OWNER_ACTOR, after, await idemFor('book-a', after)),
    ).toMatchObject({ ok: true });
  });

  it('4 create-half. future-only range leaves status clean and blocks those nights', async () => {
    const { stub, open } = await setupOoo(`ooo-4c-${crypto.randomUUID()}`);
    const startDate = addCalendarDays(open, 5);
    const endDate = addCalendarDays(open, 8);
    expect(await setOoo(stub, { roomId: 'rm_1', startDate, endDate }, 'ooo-4c')).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('clean');
    for (let i = 5; i < 8; i++) {
      expect((await stub.readAvailabilityDay('rt_king', addCalendarDays(open, i)))?.blocked).toBe(1);
    }
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(0);
  });

  it('4 assign-half. overlapping stay is ROOM_OUT_OF_ORDER; stay ending on startDate is ok', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-4a-${crypto.randomUUID()}`);
    const startDate = addCalendarDays(open, 5);
    const endDate = addCalendarDays(open, 8);
    expect(await setOoo(stub, { roomId: 'rm_1', startDate, endDate }, 'ooo-4a')).toMatchObject({ ok: true });
    await bookConfirmed(stub, guestRef, 'res_4overlap', startDate, addCalendarDays(startDate, 2));
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_4overlap', roomId: 'rm_1' },
        await idemFor('as4o', { reservationId: 'res_4overlap', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: false, error: ROOM_OUT_OF_ORDER });
    await bookConfirmed(stub, guestRef, 'res_4adj', open, startDate);
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_4adj', roomId: 'rm_1' },
        await idemFor('as4a', { reservationId: 'res_4adj', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
  });

  it('5. disjoint ranges apply; overlapping create is OOO_RANGE_OVERLAP', async () => {
    const { stub, open } = await setupOoo(`ooo-5-${crypto.randomUUID()}`);
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) }, 'ooo-5a'),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', startDate: addCalendarDays(open, 3), endDate: addCalendarDays(open, 5) },
        'ooo-5b',
      ),
    ).toMatchObject({ ok: true });
    const blockedBefore = (await stub.readAvailabilityDay('rt_king', open))?.blocked;
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-5c'),
    ).toMatchObject({ ok: false, error: OOO_RANGE_OVERLAP });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(blockedBefore);
  });

  it('6. startDate >= endDate on create → OOO_INVALID_RANGE', async () => {
    const { stub, open } = await setupOoo(`ooo-6-${crypto.randomUUID()}`);
    expect(await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: open }, 'ooo-6')).toMatchObject({
      ok: false,
      error: OOO_INVALID_RANGE,
    });
  });

  it('7. past-start create → OOO_INVALID_RANGE; blocked unchanged', async () => {
    const { stub, open } = await setupOoo(`ooo-7-${crypto.randomUUID()}`);
    const before = (await stub.readAvailabilityDay('rt_king', open))?.blocked;
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', startDate: addCalendarDays(open, -1), endDate: addCalendarDays(open, 1) },
        'ooo-7',
      ),
    ).toMatchObject({ ok: false, error: OOO_INVALID_RANGE });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(before);
  });

  it('8. unknown roomId → NOT_FOUND', async () => {
    const { stub, open } = await setupOoo(`ooo-8-${crypto.randomUUID()}`);
    expect(
      await setOoo(stub, { roomId: 'rm_missing', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-8'),
    ).toMatchObject({ ok: false, error: NOT_FOUND });
  });

  it('12. extend endDate by two nights increments only those nights', async () => {
    const { stub, open } = await setupOoo(`ooo-12-${crypto.randomUUID()}`);
    const created = await setOoo(
      stub,
      { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) },
      'ooo-12a',
    );
    expect(created).toMatchObject({ ok: true });
    if (!created.ok) throw new Error('expected ok');
    const extended = await setOoo(
      stub,
      {
        roomId: 'rm_1',
        oooId: created.oooId,
        startDate: open,
        endDate: addCalendarDays(open, 4),
      },
      'ooo-12b',
    );
    expect(extended).toMatchObject({ ok: true });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(1);
    expect((await stub.readAvailabilityDay('rt_king', addCalendarDays(open, 2)))?.blocked).toBe(1);
    expect((await stub.readAvailabilityDay('rt_king', addCalendarDays(open, 3)))?.blocked).toBe(1);
    const payloads = await stub.listOutboxPayloads();
    const updated = payloads.filter((p) => p.eventType === 'room.ooo_changed').map((p) => JSON.parse(p.payload));
    expect(updated.some((p) => p.action === 'updated')).toBe(true);
  });

  it('13. early-release shrink drops nights; status stays OOO while open is covered', async () => {
    const { stub, open } = await setupOoo(`ooo-13-${crypto.randomUUID()}`);
    const created = await setOoo(
      stub,
      { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 3) },
      'ooo-13a',
    );
    if (!created.ok) throw new Error('expected ok');
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', oooId: created.oooId, startDate: open, endDate: addCalendarDays(open, 1) },
        'ooo-13b',
      ),
    ).toMatchObject({ ok: true });
    expect((await stub.readAvailabilityDay('rt_king', addCalendarDays(open, 1)))?.blocked).toBe(0);
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(1);
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('out_of_order');
  });

  it('14. full release deletes the row and restores status; second release is NOT_FOUND', async () => {
    const { stub, open } = await setupOoo(`ooo-14-${crypto.randomUUID()}`);
    const created = await setOoo(
      stub,
      { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) },
      'ooo-14a',
    );
    if (!created.ok) throw new Error('expected ok');
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', oooId: created.oooId, startDate: open, endDate: open, releaseReason: 'Repaired' },
        'ooo-14b',
      ),
    ).toMatchObject({ ok: true });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(0);
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('clean');
    const payloads = await stub.listOutboxPayloads();
    expect(
      payloads.some((p) => p.eventType === 'room.ooo_changed' && JSON.parse(p.payload).action === 'released'),
    ).toBe(true);
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', oooId: created.oooId, startDate: open, endDate: addCalendarDays(open, 1) },
        'ooo-14c',
      ),
    ).toMatchObject({ ok: false, error: NOT_FOUND });
  });

  it('15. extend onto assigned confirmed stay → OOO_ROOM_ASSIGNED; move then extend', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-15-${crypto.randomUUID()}`);
    await createRoom(stub, 'rm_2', '102');
    const stayEnd = addCalendarDays(open, 3);
    await bookConfirmed(stub, guestRef, 'res_15', open, stayEnd);
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_15', roomId: 'rm_1' },
        await idemFor('as15', { reservationId: 'res_15', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    const created = await setOoo(
      stub,
      { roomId: 'rm_1', startDate: addCalendarDays(open, 5), endDate: addCalendarDays(open, 7) },
      'ooo-15a',
    );
    if (!created.ok) throw new Error('expected ok');
    const blockedBefore = (await stub.readAvailabilityDay('rt_king', open))?.blocked;
    expect(
      await setOoo(
        stub,
        {
          roomId: 'rm_1',
          oooId: created.oooId,
          startDate: open,
          endDate: addCalendarDays(open, 7),
        },
        'ooo-15b',
      ),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(blockedBefore);
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_15', roomId: 'rm_2' },
        await idemFor('as15b', { reservationId: 'res_15', roomId: 'rm_2' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(
        stub,
        {
          roomId: 'rm_1',
          oooId: created.oooId,
          startDate: open,
          endDate: addCalendarDays(open, 7),
        },
        'ooo-15c',
      ),
    ).toMatchObject({ ok: true });
  });

  it('16. checked_in covering today blocks OOO; cancel_check_in still blocks until move', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-16-${crypto.randomUUID()}`);
    await createRoom(stub, 'rm_2', '102');
    await bookConfirmed(stub, guestRef, 'res_16', open, addCalendarDays(open, 1));
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_16', roomId: 'rm_1' },
        await idemFor('ci16', { reservationId: 'res_16', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-16a'),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED });
    expect(
      await stub.tryCancelCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_16' },
        await idemFor('cci16', { reservationId: 'res_16' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-16b'),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED });
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_16', roomId: 'rm_2' },
        await idemFor('as16', { reservationId: 'res_16', roomId: 'rm_2' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-16c'),
    ).toMatchObject({ ok: true });
  });

  it('17. pending assigned overlap blocks; cancelled leftover room_id does not', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-17-${crypto.randomUUID()}`);
    const reservationId = `res_17_${crypto.randomUUID()}`;
    const create = {
      reservationId,
      roomTypeId: 'rt_king',
      guestRef,
      arrivalDate: open,
      departureDate: addCalendarDays(open, 1),
      status: 'pending' as const,
    };
    expect(await stub.tryCreateReservation(TEST_OWNER_ACTOR, create, await idemFor('c17', create))).toMatchObject({
      ok: true,
    });
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId, roomId: 'rm_1' },
        await idemFor('as17', { reservationId, roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-17a'),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED });
    expect(
      await stub.tryCancelReservation(
        TEST_OWNER_ACTOR,
        { reservationId },
        await idemFor('cx17', { reservationId }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-17b'),
    ).toMatchObject({ ok: true });
  });

  it('18. OOO range past horizon returns ooo_beyond_horizon; no blocked increment on far nights', async () => {
    const name = `ooo-18-${crypto.randomUUID()}`;
    const { stub } = await provisionedPropertyStub(name, 'UTC', 'USD');
    const today = (await stub.readBusinessDate())!;
    const open = addCalendarDays(today, -1);
    await stub.setBusinessDateForTest(open);
    await addRoomType(stub, 'rt_king', 5);
    await createRoom(stub, 'rm_1', '101');
    const horizonEnd = addCalendarDays(open, HORIZON_DAYS - 1);
    const endDate = addCalendarDays(horizonEnd, 3);
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate }, 'ooo-18'),
    ).toMatchObject({ ok: false, error: OOO_BEYOND_HORIZON });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(0);
    expect((await stub.readAvailabilityDay('rt_king', horizonEnd))?.blocked).toBe(0);
    expect(await stub.readAvailabilityDay('rt_king', addCalendarDays(horizonEnd, 1))).toBeNull();
  });

  it('19. roll into a future-start range flips status without a second OOO command', async () => {
    const name = `ooo-19-${crypto.randomUUID()}`;
    const { stub } = await provisionedPropertyStub(name, 'UTC', 'USD');
    const today = (await stub.readBusinessDate())!;
    const open = addCalendarDays(today, -2);
    await stub.setBusinessDateForTest(open);
    await addRoomType(stub, 'rt_king', 5);
    await createRoom(stub, 'rm_1', '101');
    const startDate = addCalendarDays(open, 1);
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'dirty', reason: 'Test' },
        await idemFor('dirty19', { roomId: 'rm_1', status: 'dirty', reason: 'Test' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate, endDate: addCalendarDays(startDate, 2) }, 'ooo-19'),
    ).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('dirty');
    expect(await stub.startNightAudit({ pendingOpenCount: 0 })).toMatchObject({ ok: true });
    expect(await stub.readBusinessDate()).toBe(startDate);
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('out_of_order');
  });

  it('19b. roll-out restores status_before dirty, not clean', async () => {
    const name = `ooo-19b-${crypto.randomUUID()}`;
    const { stub } = await provisionedPropertyStub(name, 'UTC', 'USD');
    const today = (await stub.readBusinessDate())!;
    const open = addCalendarDays(today, -3);
    await stub.setBusinessDateForTest(open);
    await addRoomType(stub, 'rt_king', 5);
    await createRoom(stub, 'rm_1', '101');
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'dirty', reason: 'Test' },
        await idemFor('dirty19b', { roomId: 'rm_1', status: 'dirty', reason: 'Test' }),
      ),
    ).toMatchObject({ ok: true });
    const endDate = addCalendarDays(open, 2);
    expect(await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate }, 'ooo-19b')).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('out_of_order');
    expect(await stub.startNightAudit({ pendingOpenCount: 0 })).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('out_of_order');
    expect(await stub.startNightAudit({ pendingOpenCount: 0 })).toMatchObject({ ok: true });
    expect(await stub.readBusinessDate()).toBe(endDate);
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('dirty');
  });

  it('21. already-current night audit (not due) does not rewrite in-horizon blocked', async () => {
    const { stub, open } = await setupOoo(`ooo-21-${crypto.randomUUID()}`);
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) }, 'ooo-21'),
    ).toMatchObject({ ok: true });
    const blocked = (await stub.readAvailabilityDay('rt_king', open))?.blocked;
    // Not due (the day has not ended): the gate refuses; a direct roll is a no-op refusal.
    expect(await stub.startNightAudit({ pendingOpenCount: 0 })).toMatchObject({
      ok: false,
      error: 'night_audit_not_due',
    });
    expect(await stub.runAuditStep(open, 'ROLL_BUSINESS_DATE')).toEqual({ status: 'COMPLETED' });
    expect(await stub.readBusinessDate()).toBe(open);
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(blocked);
  });

  it('26. stay overlapping a future range rejects assign and check-in while status is clean', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-26-${crypto.randomUUID()}`);
    const startDate = addCalendarDays(open, 5);
    const endDate = addCalendarDays(open, 8);
    expect(await setOoo(stub, { roomId: 'rm_1', startDate, endDate }, 'ooo-26')).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('clean');
    await bookConfirmed(stub, guestRef, 'res_26a', startDate, addCalendarDays(startDate, 2));
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_26a', roomId: 'rm_1' },
        await idemFor('as26', { reservationId: 'res_26a', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: false, error: ROOM_OUT_OF_ORDER });
    await bookConfirmed(stub, guestRef, 'res_26b', startDate, addCalendarDays(startDate, 2));
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_26b', roomId: 'rm_1' },
        await idemFor('ci26', { reservationId: 'res_26b', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: false, error: ROOM_OUT_OF_ORDER });
  });

  it('27. require_inspection strict + clean → ROOM_NOT_READY; inspected allows; default clean allows', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-27-${crypto.randomUUID()}`);
    await createRoom(stub, 'rm_2', '102');
    await bookConfirmed(stub, guestRef, 'res_27def', open, addCalendarDays(open, 1));
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_27def', roomId: 'rm_2' },
        await idemFor('ci27def', { reservationId: 'res_27def', roomId: 'rm_2' }),
      ),
    ).toMatchObject({ ok: true });

    expect(
      await stub.tryPutDomainConfig(
        TEST_OWNER_ACTOR,
        'pms.housekeeping.require_inspection',
        true,
        { reason: 'strict inspect' },
        await idemFor('cfg-insp', {
          key: 'pms.housekeeping.require_inspection',
          value: true,
          reason: 'strict inspect',
        }),
      ),
    ).toMatchObject({ ok: true });

    await bookConfirmed(stub, guestRef, 'res_27clean', open, addCalendarDays(open, 1));
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_27clean', roomId: 'rm_1' },
        await idemFor('ci27c', { reservationId: 'res_27clean', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: false, error: ROOM_NOT_READY });
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'inspected' },
        await idemFor('insp27', { roomId: 'rm_1', status: 'inspected' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_27clean', roomId: 'rm_1' },
        await idemFor('ci27i', { reservationId: 'res_27clean', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
  });

  it('28. check-out of a cleanliness room dirties; OOO skip via test hook does not', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-28-${crypto.randomUUID()}`);
    await createRoom(stub, 'rm_2', '102');
    await bookConfirmed(stub, guestRef, 'res_28a', open, addCalendarDays(open, 1));
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_28a', roomId: 'rm_1' },
        await idemFor('ci28a', { reservationId: 'res_28a', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    await stub.flushOutbox();
    await stub.writeConfigValueForTest('pms.invoice.gen_mode', 'Manually');
    expect(
      await stub.tryCheckOut(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_28a' },
        await idemFor('co28a', { reservationId: 'res_28a' }),
      ),
    ).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('dirty');
    const dirtyEvents = (await stub.listOutboxPayloads()).filter(
      (p) => p.eventType === 'room.status_changed' && JSON.parse(p.payload).toStatus === 'dirty',
    );
    expect(dirtyEvents.length).toBeGreaterThan(0);

    await bookConfirmed(stub, guestRef, 'res_28b', open, addCalendarDays(open, 1));
    expect(
      await stub.tryCheckIn(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_28b', roomId: 'rm_2' },
        await idemFor('ci28b', { reservationId: 'res_28b', roomId: 'rm_2' }),
      ),
    ).toMatchObject({ ok: true });
    await stub.flushOutbox();
    // Product-unreachable under invariant 4; hook-only.
    await stub.setRoomStatusRawForTest({ roomId: 'rm_2', status: 'out_of_order' });
    expect(
      await stub.tryCheckOut(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_28b' },
        await idemFor('co28b', { reservationId: 'res_28b' }),
      ),
    ).toMatchObject({ ok: true });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_2')?.status).toBe('out_of_order');
    const afterSkip = await stub.listOutboxPayloads();
    expect(
      afterSkip.some(
        (p) => p.eventType === 'room.status_changed' && JSON.parse(p.payload).toStatus === 'dirty',
      ),
    ).toBe(false);
  });

  it('31. modify that extends an assigned stay into a future OOO is ROOM_OUT_OF_ORDER', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-31-${crypto.randomUUID()}`);
    const arrival = addCalendarDays(open, 1);
    const departure = addCalendarDays(open, 3);
    await bookConfirmed(stub, guestRef, 'res_31', arrival, departure);
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_31', roomId: 'rm_1' },
        await idemFor('as31', { reservationId: 'res_31', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', startDate: addCalendarDays(open, 4), endDate: addCalendarDays(open, 6) },
        'ooo-31',
      ),
    ).toMatchObject({ ok: true });
    const soldBefore = (await stub.readAvailabilityDay('rt_king', arrival))?.sold;
    const modify = {
      reservationId: 'res_31',
      roomTypeId: 'rt_king',
      arrivalDate: arrival,
      departureDate: addCalendarDays(open, 5),
    };
    expect(
      await stub.tryModifyReservation(TEST_OWNER_ACTOR, modify, await idemFor('m31', modify)),
    ).toMatchObject({ ok: false, error: ROOM_OUT_OF_ORDER });
    expect((await stub.readAvailabilityDay('rt_king', arrival))?.sold).toBe(soldBefore);
    const read = await stub.readReservation('res_31');
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.reservation.arrivalDate).toBe(arrival);
      expect(read.reservation.departureDate).toBe(departure);
    }
  });

  it('32. modify with unchanged dates and type succeeds (cheap short-circuit)', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-32-${crypto.randomUUID()}`);
    const arrival = addCalendarDays(open, 1);
    const departure = addCalendarDays(open, 3);
    await bookConfirmed(stub, guestRef, 'res_32', arrival, departure);
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_32', roomId: 'rm_1' },
        await idemFor('as32', { reservationId: 'res_32', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', startDate: addCalendarDays(open, 4), endDate: addCalendarDays(open, 6) },
        'ooo-32',
      ),
    ).toMatchObject({ ok: true });
    const modify = {
      reservationId: 'res_32',
      roomTypeId: 'rt_king',
      arrivalDate: arrival,
      departureDate: departure,
    };
    expect(
      await stub.tryModifyReservation(TEST_OWNER_ACTOR, modify, await idemFor('m32', modify)),
    ).toMatchObject({ ok: true });
  });

  it('33. modify that extends into another assigned stay is ROOM_ALREADY_ASSIGNED', async () => {
    const { stub, guestRef, open } = await setupOoo(`ooo-33-${crypto.randomUUID()}`);
    await bookConfirmed(stub, guestRef, 'res_33a', open, addCalendarDays(open, 2));
    await bookConfirmed(stub, guestRef, 'res_33b', addCalendarDays(open, 2), addCalendarDays(open, 4));
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_33a', roomId: 'rm_1' },
        await idemFor('as33a', { reservationId: 'res_33a', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await stub.tryAssignRoom(
        TEST_OWNER_ACTOR,
        { reservationId: 'res_33b', roomId: 'rm_1' },
        await idemFor('as33b', { reservationId: 'res_33b', roomId: 'rm_1' }),
      ),
    ).toMatchObject({ ok: true });
    const soldBefore = (await stub.readAvailabilityDay('rt_king', open))?.sold;
    const modify = {
      reservationId: 'res_33a',
      roomTypeId: 'rt_king',
      arrivalDate: open,
      departureDate: addCalendarDays(open, 3),
    };
    expect(
      await stub.tryModifyReservation(TEST_OWNER_ACTOR, modify, await idemFor('m33', modify)),
    ).toMatchObject({ ok: false, error: ROOM_ALREADY_ASSIGNED });
    expect((await stub.readAvailabilityDay('rt_king', open))?.sold).toBe(soldBefore);
  });

  it('22. tryUpdateRoomStatus out_of_order → OOO_VIA_RANGE; blocked and status unchanged', async () => {
    const { stub, open } = await setupOoo(`ooo-22-${crypto.randomUUID()}`);
    const before = (await stub.readAvailabilityDay('rt_king', open))?.blocked;
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'out_of_order' },
        await idemFor('st22', { roomId: 'rm_1', status: 'out_of_order' }),
      ),
    ).toMatchObject({ ok: false, error: OOO_VIA_RANGE });
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(before);
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('clean');
  });

  it('23. bulk including one out_of_order payload fails all-or-nothing', async () => {
    const { stub } = await setupOoo(`ooo-23-${crypto.randomUUID()}`);
    await createRoom(stub, 'rm_2', '102');
    const bulk = {
      updates: [
        { roomId: 'rm_1', status: 'dirty' },
        { roomId: 'rm_2', status: 'out_of_order' },
      ],
      reason: 'Test',
    };
    expect(
      await stub.tryBulkUpdateRoomStatus(TEST_OWNER_ACTOR, bulk, await idemFor('bulk23', bulk)),
    ).toMatchObject({ ok: false, error: OOO_VIA_RANGE });
    const rooms = (await stub.listRooms()).rooms;
    expect(rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('clean');
    expect(rooms.find((r) => r.roomId === 'rm_2')?.status).toBe('clean');
  });

  it('24. covering OOO range rejects cleanliness write with ROOM_OUT_OF_ORDER', async () => {
    const { stub, open } = await setupOoo(`ooo-24-${crypto.randomUUID()}`);
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 1) }, 'ooo-24'),
    ).toMatchObject({ ok: true });
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'clean' },
        await idemFor('st24', { roomId: 'rm_1', status: 'clean' }),
      ),
    ).toMatchObject({ ok: false, error: ROOM_OUT_OF_ORDER });
    expect((await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status).toBe('out_of_order');
  });

  it('30. dirty→clean writes audit_log; rooms.update_status is not an AUDIT_WRITER', async () => {
    const { stub } = await setupOoo(`ooo-30-${crypto.randomUUID()}`);
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'dirty', reason: 'Test' },
        await idemFor('st30d', { roomId: 'rm_1', status: 'dirty', reason: 'Test' }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      await stub.tryUpdateRoomStatus(
        TEST_OWNER_ACTOR,
        { roomId: 'rm_1', status: 'clean' },
        await idemFor('st30c', { roomId: 'rm_1', status: 'clean' }),
      ),
    ).toMatchObject({ ok: true });
    const audit = await stub.listAuditLog(TEST_OWNER_ACTOR, { limit: 500 });
    expect(audit.ok).toBe(true);
    const rows = (
      audit as unknown as {
        ok: true;
        rows: Array<{ commandId: string; beforeJson: unknown; afterJson: unknown }>;
      }
    ).rows.filter((r) => r.commandId === 'rooms.update_status');
    expect(rows.some((r) => JSON.stringify(r.afterJson).includes('clean'))).toBe(true);
    expect(rows.some((r) => JSON.stringify(r.beforeJson).includes('dirty'))).toBe(true);
    expect(AUDIT_WRITER_COMMAND_IDS.has('rooms.update_status')).toBe(false);
  });
});

describe('rooms.set_ooo_range and overstays (desk date rule)', () => {
  /** A UTC hotel with one room (rm_1). The business date is set to `open`, the calendar date. */
  async function setupOverstay(name: string) {
    const { stub, orgId } = await provisionedPropertyStub(name, 'UTC', 'USD');
    const org = orgStub(orgId);
    await org.ensureMetaOrgId(orgId);
    const { guestRef, piiKeyId } = await createGuest(org, name, `guest_${name}`, 'Late Guest');
    const added = await addRoomType(stub, 'rt_king', 5);
    await createRoom(stub, 'rm_1', '101');
    await stub.setBusinessDateForTest(added.fromDate);
    const addStay = (input: {
      id: string;
      arrival: string;
      departure: string;
      status: string;
      roomId?: string;
    }) =>
      stub.insertReservationForTest({
        reservationId: input.id,
        roomTypeId: 'rt_king',
        guestRef,
        piiKeyId,
        arrivalDate: input.arrival,
        departureDate: input.departure,
        status: input.status,
        roomId: input.roomId ?? 'rm_1',
      });
    return { stub, open: added.fromDate, addStay };
  }

  const roomStatus = async (stub: DurableObjectStub<PropertyDO>) =>
    (await stub.listRooms()).rooms.find((r) => r.roomId === 'rm_1')?.status;
  const oooRows = (stub: DurableObjectStub<PropertyDO>) =>
    runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec(`SELECT ooo_id FROM room_ooo`).toArray(),
    );

  it('a. an overstay in the room refuses a block from the desk date; none is written; ok after check-out', async () => {
    const { stub, open, addStay } = await setupOverstay(`ooo-ov-a-${crypto.randomUUID()}`);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(open, -3),
      departure: addCalendarDays(open, -1),
      status: 'checked_in',
    });
    const statusBefore = await roomStatus(stub);
    const blockedBefore = (await stub.readAvailabilityDay('rt_king', open))?.blocked;
    const block = { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) };
    expect(await setOoo(stub, block, 'ooo-ov-a1')).toMatchObject({
      ok: false,
      error: OOO_ROOM_ASSIGNED,
      reservationId: 'res_over',
    });
    expect(await oooRows(stub)).toEqual([]);
    expect((await stub.readAvailabilityDay('rt_king', open))?.blocked).toBe(blockedBefore);
    expect(await roomStatus(stub)).toBe(statusBefore);

    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(`UPDATE reservation SET status = 'checked_out' WHERE reservation_id = 'res_over'`);
    });
    expect(await setOoo(stub, block, 'ooo-ov-a2')).toMatchObject({ ok: true });
  });

  it('b. a block starting the day after the desk date is accepted', async () => {
    const { stub, open, addStay } = await setupOverstay(`ooo-ov-b-${crypto.randomUUID()}`);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(open, -3),
      departure: addCalendarDays(open, -1),
      status: 'checked_in',
    });
    expect(
      await setOoo(
        stub,
        { roomId: 'rm_1', startDate: addCalendarDays(open, 1), endDate: addCalendarDays(open, 3) },
        'ooo-ov-b',
      ),
    ).toMatchObject({ ok: true });
  });

  it('c. between midnight and the audit, the business date and the calendar date are both refused', async () => {
    const { stub, open, addStay } = await setupOverstay(`ooo-ov-c-${crypto.randomUUID()}`);
    const businessDate = addCalendarDays(open, -1);
    await stub.setBusinessDateForTest(businessDate);
    // Booked to leave on the business date, so it is an overstay now that the calendar is a day ahead.
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(open, -3),
      departure: businessDate,
      status: 'checked_in',
    });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: businessDate, endDate: open }, 'ooo-ov-c1'),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED, reservationId: 'res_over' });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) }, 'ooo-ov-c2'),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED, reservationId: 'res_over' });
    expect(await oooRows(stub)).toEqual([]);
  });

  it('d. a guest due out on the desk date does not stop a block starting that day', async () => {
    const { stub, open, addStay } = await setupOverstay(`ooo-ov-d-${crypto.randomUUID()}`);
    await addStay({
      id: 'res_due',
      arrival: addCalendarDays(open, -2),
      departure: open,
      status: 'checked_in',
    });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) }, 'ooo-ov-d'),
    ).toMatchObject({ ok: true });
  });

  it('e. extending a block earlier onto an overstay night is refused; shrink and release still work', async () => {
    const { stub, open, addStay } = await setupOverstay(`ooo-ov-e-${crypto.randomUUID()}`);
    const created = await setOoo(
      stub,
      { roomId: 'rm_1', startDate: addCalendarDays(open, 2), endDate: addCalendarDays(open, 5) },
      'ooo-ov-e0',
    );
    if (!created.ok) throw new Error('expected ok');
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(open, -3),
      departure: addCalendarDays(open, -1),
      status: 'checked_in',
    });
    const edit = (startDate: string, endDate: string, extra: Record<string, string> = {}) => ({
      roomId: 'rm_1',
      oooId: created.oooId,
      startDate,
      endDate,
      ...extra,
    });
    // Pulling the start back to the desk date adds the overstay's night.
    expect(
      await setOoo(stub, edit(open, addCalendarDays(open, 5)), 'ooo-ov-e1'),
    ).toMatchObject({ ok: false, error: OOO_ROOM_ASSIGNED, reservationId: 'res_over' });
    // Only adding the night after it is fine.
    expect(
      await setOoo(stub, edit(addCalendarDays(open, 1), addCalendarDays(open, 5)), 'ooo-ov-e2'),
    ).toMatchObject({ ok: true });
    // Shrink and release add no nights, so the overstay does not matter.
    expect(
      await setOoo(stub, edit(addCalendarDays(open, 1), addCalendarDays(open, 4)), 'ooo-ov-e3'),
    ).toMatchObject({ ok: true });
    expect(
      await setOoo(stub, edit(open, open, { releaseReason: 'Repaired' }), 'ooo-ov-e4'),
    ).toMatchObject({ ok: true });
    expect(await oooRows(stub)).toEqual([]);
  });

  it('f. a confirmed or pending stay past its booked departure is not extended and does not block', async () => {
    const { stub, open, addStay } = await setupOverstay(`ooo-ov-f-${crypto.randomUUID()}`);
    await addStay({
      id: 'res_conf_past',
      arrival: addCalendarDays(open, -3),
      departure: addCalendarDays(open, -1),
      status: 'confirmed',
    });
    await addStay({
      id: 'res_pend_past',
      arrival: addCalendarDays(open, -3),
      departure: addCalendarDays(open, -1),
      status: 'pending',
    });
    expect(
      await setOoo(stub, { roomId: 'rm_1', startDate: open, endDate: addCalendarDays(open, 2) }, 'ooo-ov-f'),
    ).toMatchObject({ ok: true });
  });
});
