import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveOrgStub } from '@hospai/tenant-router';
import worker from '../src/index.js';
import type { OrgDO } from '../src/org-do.js';
import type { PropertyDO } from '../src/property-do.js';
import { resolvePropertyFromRegistry } from '../src/provision.js';
import {
  ensurePlatformSchema,
  resetPlatformSchemaGate,
  setKillSwitch,
} from '../src/registry.js';
import { addCalendarDays } from './date-helpers.js';
import { seedBarRatesForHorizon } from './fixtures.js';
import { createGuest, idemFor, orgStub as testOrgStub } from './guest-helpers.js';

type TapeBody = {
  ok: true;
  fromDate: string;
  toDate: string;
  asOf: number;
  rooms: Array<{ roomId: string; code: string; status: string }>;
  blocks: Array<{
    reservationId: string;
    roomId: string | null;
    arrivalDate: string;
    departureDate: string;
    status: string;
    displayName?: unknown;
  }>;
  ooo: Array<{ oooId: string; roomId: string; startDate: string; endDate: string }>;
};

type DirectoryBody = {
  ok: true;
  items: Array<{ reservationId: string; arrivalDate: string; status: string; displayName?: unknown }>;
  nextCursor: string | null;
};

type AvailableBody = {
  ok: true;
  rooms: Array<{ roomId: string; code: string; status: string }>;
};

type SummaryBody = {
  ok: true;
  arrivals: number;
  overstay: number;
  occupancy: { occupiedRooms: number; sellableRooms: number };
};

async function postOrg(orgId: string, name: string, actor: string) {
  return worker.fetch(
    new Request('http://localhost/v1/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({ orgId, name }),
    }),
    env,
  );
}

async function postProperty(orgId: string, propertyId: string, actor: string) {
  return worker.fetch(
    new Request(`http://localhost/v1/orgs/${encodeURIComponent(orgId)}/properties`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({
        propertyId,
        name: 'Tape Hotel',
        timeZone: 'UTC',
        currency: 'USD',
      }),
    }),
    env,
  );
}

async function getJson(path: string, actor: string) {
  return worker.fetch(new Request(`http://localhost${path}`, { headers: { 'x-dev-actor': actor } }), env);
}

async function provisionHotel(actor: string) {
  const orgId = `org_tape_${crypto.randomUUID()}`;
  const propertyId = `prop_tape_${crypto.randomUUID()}`;
  expect((await postOrg(orgId, 'Tape Org', actor)).status).toBe(201);
  expect((await postProperty(orgId, propertyId, actor)).status).toBe(201);
  const roomTypeRes = await worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/room-types`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({
        roomTypeId: 'rt_king',
        code: 'KNG',
        name: 'King',
        roomCount: 10,
        maxOccupancy: 2,
        maxAdults: 2,
        idempotencyKey: `idem-rt-${crypto.randomUUID()}`,
      }),
    }),
    env,
  );
  expect(roomTypeRes.status).toBe(201);
  const { fromDate } = (await roomTypeRes.json()) as { fromDate: string };
  const resolved = await resolvePropertyFromRegistry(env, propertyId);
  if (resolved) {
    await resolved.stub.flushOutbox();
    await seedBarRatesForHorizon(resolved.stub, 'rt_king', fromDate);
  }
  const org = testOrgStub(orgId);
  await org.ensureMetaOrgId(orgId);
  return {
    orgId,
    propertyId,
    A: fromDate,
    stub: resolved!.stub as DurableObjectStub<PropertyDO>,
    org,
  };
}

async function postRoom(propertyId: string, actor: string, roomId: string, code: string) {
  return worker.fetch(
    new Request(`http://localhost/v1/properties/${encodeURIComponent(propertyId)}/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
      body: JSON.stringify({
        roomId,
        roomTypeId: 'rt_king',
        code,
        idempotencyKey: `idem-rm-${crypto.randomUUID()}`,
      }),
    }),
    env,
  );
}

async function seedBoard(actor: string) {
  const hotel = await provisionHotel(actor);
  const { propertyId, A, stub, org } = hotel;
  const rm101 = `rm_${crypto.randomUUID()}`;
  const rm102 = `rm_${crypto.randomUUID()}`;
  const rm103 = `rm_${crypto.randomUUID()}`;
  expect((await postRoom(propertyId, actor, rm101, '101')).status).toBe(201);
  expect((await postRoom(propertyId, actor, rm102, '102')).status).toBe(201);
  expect((await postRoom(propertyId, actor, rm103, '103')).status).toBe(201);
  expect(
    (
      await stub.tryUpdateRoomStatus(
        { kind: 'user', userId: actor },
        { roomId: rm103, status: 'dirty', reason: 'Test' },
        await idemFor(`dirty-${rm103}`, { roomId: rm103, status: 'dirty', reason: 'Test' }),
      )
    ).ok,
  ).toBe(true);

  const oooRes = await worker.fetch(
    new Request(
      `http://localhost/v1/properties/${encodeURIComponent(propertyId)}/rooms/${encodeURIComponent(rm102)}/ooo`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
        body: JSON.stringify({
          startDate: A,
          endDate: addCalendarDays(A, 1),
          idempotencyKey: `idem-ooo-${crypto.randomUUID()}`,
        }),
      },
    ),
    env,
  );
  expect(oooRes.status).toBe(200);

  const guest = await createGuest(org, propertyId, `guest_${crypto.randomUUID()}`, 'Tape Guest', {
    kind: 'user',
    userId: actor,
  });
  const occupyingId = `res_occ_${crypto.randomUUID()}`;
  const pendingId = `res_pend_${crypto.randomUUID()}`;
  const inquiryId = `res_inq_${crypto.randomUUID()}`;
  const checkedOutId = `res_out_${crypto.randomUUID()}`;
  const overstayId = `res_over_${crypto.randomUUID()}`;
  await stub.insertReservationForTest({
    reservationId: occupyingId,
    roomTypeId: 'rt_king',
    guestRef: guest.guestRef,
    piiKeyId: guest.piiKeyId,
    arrivalDate: A,
    departureDate: addCalendarDays(A, 2),
    status: 'confirmed',
    roomId: rm101,
  });
  await stub.insertReservationForTest({
    reservationId: pendingId,
    roomTypeId: 'rt_king',
    guestRef: guest.guestRef,
    piiKeyId: guest.piiKeyId,
    arrivalDate: A,
    departureDate: addCalendarDays(A, 1),
    status: 'pending',
  });
  await stub.insertReservationForTest({
    reservationId: inquiryId,
    roomTypeId: 'rt_king',
    guestRef: guest.guestRef,
    piiKeyId: guest.piiKeyId,
    arrivalDate: A,
    departureDate: addCalendarDays(A, 1),
    status: 'inquiry',
  });
  await stub.insertReservationForTest({
    reservationId: checkedOutId,
    roomTypeId: 'rt_king',
    guestRef: guest.guestRef,
    piiKeyId: guest.piiKeyId,
    arrivalDate: addCalendarDays(A, -5),
    departureDate: addCalendarDays(A, -4),
    status: 'checked_out',
    roomId: rm101,
  });
  await stub.insertReservationForTest({
    reservationId: overstayId,
    roomTypeId: 'rt_king',
    guestRef: guest.guestRef,
    piiKeyId: guest.piiKeyId,
    arrivalDate: addCalendarDays(A, -3),
    departureDate: addCalendarDays(A, -1),
    status: 'checked_in',
  });
  return {
    ...hotel,
    rm101,
    rm102,
    rm103,
    occupyingId,
    pendingId,
    inquiryId,
    checkedOutId,
    overstayId,
    guest,
  };
}

describe('front-desk tape / directory / available / summary HTTP [115-118]', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
    await setKillSwitch(env, 'pms.core', false);
  });

  afterEach(async () => {
    await setKillSwitch(env, 'pms.core', false);
  });

  it('4. tape shows occupying block, OOO, HK status, unassigned pending; no names', async () => {
    const actor = 'user_tape_4';
    const { propertyId, A, occupyingId, pendingId, rm101, rm102 } = await seedBoard(actor);
    const res = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${addCalendarDays(A, 1)}`,
      actor,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as TapeBody;
    expect(body.ok).toBe(true);
    expect(typeof body.asOf).toBe('number');
    const room101 = body.rooms.find((r) => r.roomId === rm101);
    expect(room101?.status).toBeTruthy();
    const occ = body.blocks.find((b) => b.reservationId === occupyingId);
    expect(occ).toMatchObject({
      roomId: rm101,
      arrivalDate: A,
      departureDate: addCalendarDays(A, 2),
    });
    expect(body.ooo.some((o) => o.roomId === rm102)).toBe(true);
    const pending = body.blocks.find((b) => b.reservationId === pendingId);
    expect(pending?.roomId).toBeNull();
    for (const row of body.blocks) {
      expect('displayName' in row).toBe(false);
    }
  });

  it('empty property tape is empty arrays not 404', async () => {
    const actor = 'user_tape_empty';
    const { propertyId, A } = await provisionHotel(actor);
    const res = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${A}`,
      actor,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as TapeBody;
    expect(body.rooms).toEqual([]);
    expect(body.blocks).toEqual([]);
    expect(body.ooo).toEqual([]);
  });

  it('5. checked_out / inquiry absent from tape; inquiry in directory today', async () => {
    const actor = 'user_tape_5';
    const { propertyId, A, occupyingId, inquiryId, checkedOutId } = await seedBoard(actor);
    const tape = (await (
      await getJson(
        `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${addCalendarDays(A, 1)}`,
        actor,
      )
    ).json()) as TapeBody;
    const ids = tape.blocks.map((b) => b.reservationId);
    expect(ids).toContain(occupyingId);
    expect(ids).not.toContain(inquiryId);
    expect(ids).not.toContain(checkedOutId);

    const dirRes = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=today&date=${A}`,
      actor,
    );
    expect(dirRes.status).toBe(200);
    const dir = (await dirRes.json()) as DirectoryBody;
    expect(dir.items.some((i) => i.reservationId === inquiryId)).toBe(true);
    for (const row of dir.items) {
      expect('displayName' in row).toBe(false);
    }
  });

  it('6. available-rooms omits occupied and OOO; includes dirty idle', async () => {
    const actor = 'user_tape_6';
    const { propertyId, A, rm101, rm102, rm103 } = await seedBoard(actor);
    const res = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/available-rooms?fromDate=${A}&toDate=${addCalendarDays(A, 2)}`,
      actor,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AvailableBody;
    const ids = body.rooms.map((r) => r.roomId);
    expect(ids).not.toContain(rm101);
    expect(ids).not.toContain(rm102);
    expect(ids).toContain(rm103);
    expect(body.rooms.find((r) => r.roomId === rm103)?.status).toBe('dirty');
  });

  it('7. summary arrivals not capped at 50; overstay and occupiedRooms', async () => {
    const actor = 'user_tape_7';
    const seeded = await seedBoard(actor);
    const { propertyId, A, stub, guest, rm101 } = seeded;
    for (let i = 0; i < 49; i++) {
      await stub.insertReservationForTest({
        reservationId: `res_arr_${crypto.randomUUID()}`,
        roomTypeId: 'rt_king',
        guestRef: guest.guestRef,
        piiKeyId: guest.piiKeyId,
        arrivalDate: A,
        departureDate: addCalendarDays(A, 1),
        status: 'confirmed',
      });
    }
    const res = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/summary?date=${A}`,
      actor,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as SummaryBody;
    expect(body.arrivals).toBe(51);
    expect(body.overstay).toBeGreaterThanOrEqual(1);
    expect(body.occupancy.occupiedRooms).toBe(1);
    expect(body.occupancy.sellableRooms).toBe(2);
    void rm101;
  });

  it('8. directory week/all/status/cursor/errors', async () => {
    const actor = 'user_tape_8';
    const { propertyId, A, stub, guest, occupyingId } = await seedBoard(actor);
    const weekHit = `res_week_${crypto.randomUUID()}`;
    const weekMiss = `res_miss_${crypto.randomUUID()}`;
    await stub.insertReservationForTest({
      reservationId: weekHit,
      roomTypeId: 'rt_king',
      guestRef: guest.guestRef,
      piiKeyId: guest.piiKeyId,
      arrivalDate: addCalendarDays(A, 6),
      departureDate: addCalendarDays(A, 7),
      status: 'confirmed',
    });
    await stub.insertReservationForTest({
      reservationId: weekMiss,
      roomTypeId: 'rt_king',
      guestRef: guest.guestRef,
      piiKeyId: guest.piiKeyId,
      arrivalDate: addCalendarDays(A, 7),
      departureDate: addCalendarDays(A, 8),
      status: 'confirmed',
    });
    const weekRes = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=week&date=${A}`,
      actor,
    );
    expect(weekRes.status).toBe(200);
    const week = (await weekRes.json()) as DirectoryBody;
    const weekIds = week.items.map((i) => i.reservationId);
    expect(weekIds).toContain(weekHit);
    expect(weekIds).not.toContain(weekMiss);

    for (let i = 0; i < 50; i++) {
      await stub.insertReservationForTest({
        reservationId: `res_all_${String(i).padStart(3, '0')}_${crypto.randomUUID()}`,
        roomTypeId: 'rt_king',
        guestRef: guest.guestRef,
        piiKeyId: guest.piiKeyId,
        arrivalDate: addCalendarDays(A, 10),
        departureDate: addCalendarDays(A, 11),
        status: 'confirmed',
      });
    }
    const page1Res = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=all`,
      actor,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as DirectoryBody;
    expect(page1.items).toHaveLength(50);
    expect(page1.nextCursor).toBeTruthy();
    const page2Res = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=all&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      actor,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as DirectoryBody;
    const page1Ids = new Set(page1.items.map((i) => i.reservationId));
    for (const row of page2.items) {
      expect(page1Ids.has(row.reservationId)).toBe(false);
    }

    const ciRes = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=all&status=checked_in`,
      actor,
    );
    expect(ciRes.status).toBe(200);
    const ci = (await ciRes.json()) as DirectoryBody;
    expect(ci.items.length).toBeGreaterThan(0);
    expect(ci.items.every((i) => i.status === 'checked_in')).toBe(true);

    expect(
      (await getJson(`/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory`, actor)).status,
    ).toBe(400);
    expect(
      (
        await (
          await getJson(`/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory`, actor)
        ).json()
      ) as { error: string },
    ).toMatchObject({ error: 'invalid_window' });
    expect(
      (await getJson(`/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=today`, actor))
        .status,
    ).toBe(400);
    const badCursor = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=all&cursor=%%%`,
      actor,
    );
    expect(badCursor.status).toBe(400);
    expect(await badCursor.json()).toMatchObject({ error: 'invalid_cursor' });
    void occupyingId;
  });

  it('9. 91-night range 400; inverted range 400', async () => {
    const actor = 'user_tape_9';
    const { propertyId, A } = await provisionHotel(actor);
    const over = addCalendarDays(A, 90);
    const tape = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${over}`,
      actor,
    );
    expect(tape.status).toBe(400);
    expect(await tape.json()).toEqual({ error: 'date_range_exceeds_max' });
    const avail = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/available-rooms?fromDate=${A}&toDate=${over}`,
      actor,
    );
    expect(avail.status).toBe(400);
    expect(await avail.json()).toEqual({ error: 'date_range_exceeds_max' });
    const inverted = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${addCalendarDays(A, 1)}&toDate=${A}`,
      actor,
    );
    expect(inverted.status).toBe(400);
  });

  it('staff 200; stranger 404; kill-switch 503; DO down FAIL_CLOSED', async () => {
    const owner = 'user_tape_acl';
    const { orgId, propertyId, A, stub } = await seedBoard(owner);
    const org = resolveOrgStub(env.ORG_DO, { orgId }) as DurableObjectStub<OrgDO>;
    const staff = 'user_tape_staff';
    await org.ensureMember(staff, 'staff');
    const staffRes = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${A}`,
      staff,
    );
    expect(staffRes.status).toBe(200);

    const stranger = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${A}`,
      'user_tape_stranger',
    );
    expect(stranger.status).toBe(404);

    await setKillSwitch(env, 'pms.core', true);
    const paths = [
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${A}`,
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/directory?window=today&date=${A}`,
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/available-rooms?fromDate=${A}&toDate=${A}`,
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/summary?date=${A}`,
    ];
    for (const path of paths) {
      expect((await getJson(path, owner)).status, path).toBe(503);
    }
    await setKillSwitch(env, 'pms.core', false);

    await stub.setTransportBlockedForTest(true);
    const blocked = await getJson(
      `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${A}&toDate=${A}`,
      owner,
    );
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({
      error: 'property_unreachable',
      degraded: 'FAIL_CLOSED',
    });
    await stub.setTransportBlockedForTest(false);
  });
});

describe('overstay on the tape and in occupancy (desk date rule)', () => {
  beforeEach(async () => {
    resetPlatformSchemaGate();
    await ensurePlatformSchema(env.PLATFORM_DB);
    await setKillSwitch(env, 'pms.core', false);
  });

  afterEach(async () => {
    await setKillSwitch(env, 'pms.core', false);
  });

  /** Hotel in UTC, so the calendar date is A. Business date is set explicitly per test. */
  async function seedOverstayHotel(actor: string, businessDate?: string) {
    const hotel = await provisionHotel(actor);
    const { propertyId, A, stub, org } = hotel;
    const rooms = { over: `rm_over_${crypto.randomUUID()}`, other: `rm_other_${crypto.randomUUID()}` };
    expect((await postRoom(propertyId, actor, rooms.over, '201')).status).toBe(201);
    expect((await postRoom(propertyId, actor, rooms.other, '202')).status).toBe(201);
    const guest = await createGuest(org, propertyId, `guest_${crypto.randomUUID()}`, 'Late Guest', {
      kind: 'user',
      userId: actor,
    });
    await stub.setBusinessDateForTest(businessDate ?? A);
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
        guestRef: guest.guestRef,
        piiKeyId: guest.piiKeyId,
        arrivalDate: input.arrival,
        departureDate: input.departure,
        status: input.status,
        ...(input.roomId ? { roomId: input.roomId } : {}),
      });
    return { ...hotel, rooms, guest, addStay };
  }

  const tapeOf = async (propertyId: string, actor: string, from: string, to: string) =>
    (await (
      await getJson(
        `/v1/properties/${encodeURIComponent(propertyId)}/front-desk/tape?fromDate=${from}&toDate=${to}`,
        actor,
      )
    ).json()) as TapeBody;

  const summaryOf = async (propertyId: string, actor: string, date: string) =>
    (await (
      await getJson(`/v1/properties/${encodeURIComponent(propertyId)}/front-desk/summary?date=${date}`, actor)
    ).json()) as SummaryBody;

  it('an overstay with a room is on the tape through the desk date, with its booked departure', async () => {
    const actor = 'user_over_tape';
    const { propertyId, A, rooms, addStay } = await seedOverstayHotel(actor);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    const onDeskDate = await tapeOf(propertyId, actor, A, A);
    const block = onDeskDate.blocks.find((b) => b.reservationId === 'res_over');
    expect(block).toMatchObject({ roomId: rooms.over, departureDate: addCalendarDays(A, -1) });
    // After its booked departure but on or before the desk date.
    const past = await tapeOf(propertyId, actor, addCalendarDays(A, -1), addCalendarDays(A, -1));
    expect(past.blocks.map((b) => b.reservationId)).toContain('res_over');
    // Inside the booked stay, as before.
    const booked = await tapeOf(propertyId, actor, addCalendarDays(A, -3), addCalendarDays(A, -2));
    expect(booked.blocks.map((b) => b.reservationId)).toContain('res_over');
    // Never on a future date.
    const future = await tapeOf(propertyId, actor, addCalendarDays(A, 1), addCalendarDays(A, 3));
    expect(future.blocks.map((b) => b.reservationId)).not.toContain('res_over');
  });

  it('summary counts the overstay room on the desk date, once, and not on the next day', async () => {
    const actor = 'user_over_summary';
    const { propertyId, A, rooms, addStay } = await seedOverstayHotel(actor);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    expect((await summaryOf(propertyId, actor, A)).occupancy.occupiedRooms).toBe(1);
    expect((await summaryOf(propertyId, actor, addCalendarDays(A, 1))).occupancy.occupiedRooms).toBe(0);

    // A guest pre-assigned to the same room from the desk date: one room, counted once.
    await addStay({
      id: 'res_next',
      arrival: A,
      departure: addCalendarDays(A, 2),
      status: 'confirmed',
      roomId: rooms.over,
    });
    expect((await summaryOf(propertyId, actor, A)).occupancy.occupiedRooms).toBe(1);

    // An unassigned overstay is not a room.
    await addStay({
      id: 'res_over_unassigned',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -2),
      status: 'checked_in',
    });
    expect((await summaryOf(propertyId, actor, A)).occupancy.occupiedRooms).toBe(1);
  });

  it('between midnight and the night audit the calendar date still shows the overstay', async () => {
    const actor = 'user_over_gap';
    // Business date is a day behind the calendar date A (set below).
    const hotel = await seedOverstayHotel(actor);
    const { propertyId, A, rooms, addStay, stub } = hotel;
    await stub.setBusinessDateForTest(addCalendarDays(A, -1));
    // Departed on the business date itself, and a day before it.
    await addStay({
      id: 'res_due_bd',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    await addStay({
      id: 'res_before_bd',
      arrival: addCalendarDays(A, -4),
      departure: addCalendarDays(A, -2),
      status: 'checked_in',
      roomId: rooms.other,
    });
    const tape = await tapeOf(propertyId, actor, A, A);
    expect(tape.blocks.map((b) => b.reservationId).sort()).toEqual(['res_before_bd', 'res_due_bd']);
    const summary = await summaryOf(propertyId, actor, A);
    expect(summary.overstay).toBe(2);
    expect(summary.occupancy.occupiedRooms).toBe(2);
    expect((await summaryOf(propertyId, actor, addCalendarDays(A, 1))).occupancy.occupiedRooms).toBe(0);
  });

  it('when the business date is ahead of the calendar date the overstay runs through the business date', async () => {
    const actor = 'user_over_ahead';
    const hotel = await seedOverstayHotel(actor);
    const { propertyId, A, rooms, addStay, stub } = hotel;
    const ahead = addCalendarDays(A, 1);
    await stub.setBusinessDateForTest(ahead);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    expect((await tapeOf(propertyId, actor, ahead, ahead)).blocks.map((b) => b.reservationId)).toContain(
      'res_over',
    );
    expect((await summaryOf(propertyId, actor, ahead)).occupancy.occupiedRooms).toBe(1);
    const after = addCalendarDays(ahead, 1);
    expect((await tapeOf(propertyId, actor, after, after)).blocks.map((b) => b.reservationId)).not.toContain(
      'res_over',
    );
    expect((await summaryOf(propertyId, actor, after)).occupancy.occupiedRooms).toBe(0);
  });

  it('with no business date the calendar date is the desk date', async () => {
    const actor = 'user_over_unset';
    const { A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`DELETE FROM property_config WHERE key = '__meta.business_date'`);
    });
    const tape = await stub.readFrontOfficeTape(A, A);
    expect(tape.blocks.map((b) => b.reservationId)).toContain('res_over');
    expect((await stub.readFrontOfficeSummary(A)).occupancy.occupiedRooms).toBe(1);
    expect((await stub.readFrontOfficeSummary(addCalendarDays(A, 1))).occupancy.occupiedRooms).toBe(0);
  });

  it('a blank stored time zone reads as UTC instead of failing the tape and summary', async () => {
    const actor = 'user_over_blank_tz';
    const { A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    // The config schema accepts '', which Intl rejects. Live updates run inside the write's
    // transaction, so a throw here would also fail the booking change.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE property_config SET value_json = '""' WHERE key = 'pms.time.time_zone'`,
      );
    });
    expect(await stub.readStoredTimeZone()).toBe('');
    const tape = await stub.readFrontOfficeTape(A, A);
    expect(tape.blocks.map((b) => b.reservationId)).toContain('res_over');
    expect((await stub.readFrontOfficeSummary(A)).occupancy.occupiedRooms).toBe(1);
  });

  it('only a checked-in stay past its departure is extended', async () => {
    const actor = 'user_over_others';
    const { propertyId, A, rooms, addStay } = await seedOverstayHotel(actor);
    // Due out on the desk date: not counted, as before.
    await addStay({
      id: 'res_due_today',
      arrival: addCalendarDays(A, -2),
      departure: A,
      status: 'checked_in',
      roomId: rooms.over,
    });
    // Confirmed and pending stays past their departure are not extended; neither is a checked-out one.
    await addStay({
      id: 'res_conf_past',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'confirmed',
      roomId: rooms.other,
    });
    await addStay({
      id: 'res_pend_past',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'pending',
      roomId: rooms.other,
    });
    await addStay({
      id: 'res_out_past',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_out',
      roomId: rooms.other,
    });
    const dueTape = await tapeOf(propertyId, actor, A, A);
    const ids = dueTape.blocks.map((b) => b.reservationId);
    // Due out on the first day: drawn as the half-day bar, with its booked departure and room.
    expect(dueTape.blocks.find((b) => b.reservationId === 'res_due_today')).toMatchObject({
      departureDate: A,
      roomId: rooms.over,
    });
    expect(ids).not.toContain('res_conf_past');
    expect(ids).not.toContain('res_pend_past');
    expect(ids).not.toContain('res_out_past');
    expect((await summaryOf(propertyId, actor, A)).occupancy.occupiedRooms).toBe(0);

    // A normal in-house stay is unchanged.
    await addStay({
      id: 'res_normal',
      arrival: addCalendarDays(A, -1),
      departure: addCalendarDays(A, 2),
      status: 'checked_in',
      roomId: rooms.other,
    });
    expect((await summaryOf(propertyId, actor, A)).occupancy.occupiedRooms).toBe(1);
    expect((await summaryOf(propertyId, actor, addCalendarDays(A, 1))).occupancy.occupiedRooms).toBe(1);
    expect((await summaryOf(propertyId, actor, addCalendarDays(A, 2))).occupancy.occupiedRooms).toBe(0);
  });

  it('a checked-in guest due out on the first day is on the tape, a day later is not, and only for checked_in', async () => {
    const actor = 'user_due_first_day';
    const { propertyId, A, rooms, addStay } = await seedOverstayHotel(actor);
    const dueOn = addCalendarDays(A, 3);
    await addStay({
      id: 'res_due_in',
      arrival: addCalendarDays(A, -1),
      departure: dueOn,
      status: 'checked_in',
      roomId: rooms.over,
    });
    await addStay({
      id: 'res_due_unassigned',
      arrival: addCalendarDays(A, -1),
      departure: dueOn,
      status: 'checked_in',
    });
    // Same-day arrival and departure on the first day is not a half-day bar.
    await addStay({
      id: 'res_same_day',
      arrival: dueOn,
      departure: dueOn,
      status: 'checked_in',
      roomId: rooms.other,
    });
    for (const status of ['confirmed', 'pending', 'checked_out']) {
      await addStay({
        id: `res_${status}_due`,
        arrival: addCalendarDays(A, -1),
        departure: dueOn,
        status,
        roomId: rooms.other,
      });
    }
    const first = await tapeOf(propertyId, actor, dueOn, addCalendarDays(dueOn, 2));
    expect(first.blocks.map((b) => b.reservationId).sort()).toEqual(['res_due_in', 'res_due_unassigned']);
    expect(first.blocks.find((b) => b.reservationId === 'res_due_in')).toMatchObject({
      departureDate: dueOn,
      roomId: rooms.over,
    });
    const nextDay = addCalendarDays(dueOn, 1);
    expect((await tapeOf(propertyId, actor, nextDay, addCalendarDays(nextDay, 2))).blocks).toEqual([]);
    // The stay still counts as in house on its nights, and not on the departure night.
    expect((await summaryOf(propertyId, actor, dueOn)).occupancy.occupiedRooms).toBe(0);
  });

  it('availability follows the booked dates and the overstay holds its room in the free-room list', async () => {
    const actor = 'user_over_avail';
    const { propertyId, A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    const before = await stub.listAvailableRooms({
      fromDate: A,
      toDate: addCalendarDays(A, 1),
      roomTypeId: 'rt_king',
    });
    const dayRows = async () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec(`SELECT * FROM availability_day ORDER BY rowid`)
          .toArray(),
      );
    const rowsBefore = await dayRows();
    await tapeOf(propertyId, actor, A, A);
    await summaryOf(propertyId, actor, A);
    expect(await dayRows()).toEqual(rowsBefore);
    const after = await stub.listAvailableRooms({
      fromDate: A,
      toDate: addCalendarDays(A, 1),
      roomTypeId: 'rt_king',
    });
    expect(after.rooms).toEqual(before.rooms);
    expect(before.rooms.map((r) => r.roomId)).not.toContain(rooms.over);
  });

  // --- The free-room list and room assignment use the same held end as the Room Plan. ---

  const actorOf = (actor: string) => ({ kind: 'user' as const, userId: actor });

  const freeRoomIds = async (
    stub: DurableObjectStub<PropertyDO>,
    from: string,
    to: string,
  ): Promise<string[]> =>
    (await stub.listAvailableRooms({ fromDate: from, toDate: to, roomTypeId: 'rt_king' })).rooms
      .map((r) => r.roomId)
      .sort();

  const assignOver = async (
    propertyId: string,
    actor: string,
    reservationId: string,
    roomId: string,
  ) =>
    worker.fetch(
      new Request(
        `http://localhost/v1/properties/${encodeURIComponent(propertyId)}/reservations/${encodeURIComponent(reservationId)}/assign-room`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dev-actor': actor },
          body: JSON.stringify({ roomId, idempotencyKey: `idem-as-${crypto.randomUUID()}` }),
        },
      ),
      env,
    );

  const dayRowsOf = async (stub: DurableObjectStub<PropertyDO>) =>
    runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec(`SELECT * FROM availability_day ORDER BY rowid`).toArray(),
    );

  /** Between midnight and the audit: business date A - 1, two overstays, one in each room. */
  async function seedGapOverstays(actor: string) {
    const hotel = await seedOverstayHotel(actor, undefined);
    const { A, rooms, addStay, stub } = hotel;
    await stub.setBusinessDateForTest(addCalendarDays(A, -1));
    // Booked departure before the business date, and exactly on it.
    await addStay({
      id: 'res_over_before',
      arrival: addCalendarDays(A, -4),
      departure: addCalendarDays(A, -2),
      status: 'checked_in',
      roomId: rooms.over,
    });
    await addStay({
      id: 'res_over_on_bd',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.other,
    });
    return hotel;
  }

  it('between midnight and the audit the free-room list holds both overstay rooms, and they are free from the day after the desk date', async () => {
    const actor = 'user_over_free_gap';
    const { propertyId, A, stub } = await seedGapOverstays(actor);
    const all = 2;
    expect(await freeRoomIds(stub, A, addCalendarDays(A, 1))).toEqual([]);
    // Occupied rooms plus free rooms are all the rooms (no other stays or blocks).
    const occupied = (await summaryOf(propertyId, actor, A)).occupancy.occupiedRooms;
    expect(occupied + (await freeRoomIds(stub, A, addCalendarDays(A, 1))).length).toBe(all);
    // From the day after the desk date nobody holds them.
    const next = addCalendarDays(A, 1);
    expect(await freeRoomIds(stub, next, addCalendarDays(next, 1))).toHaveLength(all);
    expect((await summaryOf(propertyId, actor, next)).occupancy.occupiedRooms).toBe(0);
  });

  it('between midnight and the audit a booking arriving on the calendar date cannot take an overstay room; one arriving the day after can', async () => {
    const actor = 'user_over_assign_gap';
    const { propertyId, A, rooms, guest, addStay } = await seedGapOverstays(actor);
    for (const [idx, roomId] of [rooms.over, rooms.other].entries()) {
      const id = `res_today_${idx}`;
      await addStay({ id, arrival: A, departure: addCalendarDays(A, 1), status: 'confirmed' });
      const refused = await assignOver(propertyId, actor, id, roomId);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ ok: false, error: 'room_already_assigned' });
      const read = await (await resolvePropertyFromRegistry(env, propertyId))!.stub.readReservation(id);
      expect(read.ok && read.reservation.roomId).toBeFalsy();
    }
    const stub = (await resolvePropertyFromRegistry(env, propertyId))!.stub as DurableObjectStub<PropertyDO>;
    for (const [idx, roomId] of [rooms.over, rooms.other].entries()) {
      const id = `res_tomorrow_${idx}`;
      await stub.insertReservationForTest({
        reservationId: id,
        roomTypeId: 'rt_king',
        guestRef: guest.guestRef,
        piiKeyId: guest.piiKeyId,
        arrivalDate: addCalendarDays(A, 1),
        departureDate: addCalendarDays(A, 2),
        status: 'confirmed',
      });
      const ok = await assignOver(propertyId, actor, id, roomId);
      expect(ok.status, await ok.clone().text()).toBe(200);
    }
  });

  it('a guest due out on the desk date keeps the booked departure: the room is listed and can be pre-assigned for tonight', async () => {
    const actor = 'user_over_due_desk';
    const { propertyId, A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    await stub.setBusinessDateForTest(addCalendarDays(A, -1));
    // Desk date is A (the calendar date); the guest is due out on A and has not left.
    await addStay({
      id: 'res_due',
      arrival: addCalendarDays(A, -2),
      departure: A,
      status: 'checked_in',
      roomId: rooms.over,
    });
    expect(await freeRoomIds(stub, A, addCalendarDays(A, 1))).toContain(rooms.over);
    await addStay({ id: 'res_tonight', arrival: A, departure: addCalendarDays(A, 1), status: 'confirmed' });
    const ok = await assignOver(propertyId, actor, 'res_tonight', rooms.over);
    expect(ok.status, await ok.clone().text()).toBe(200);
  });

  it('when the business date is ahead of the calendar date the room is held through the business date and free the day after', async () => {
    const actor = 'user_over_free_ahead';
    const { A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    const ahead = addCalendarDays(A, 1);
    await stub.setBusinessDateForTest(ahead);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    expect(await freeRoomIds(stub, ahead, addCalendarDays(ahead, 1))).toEqual([rooms.other]);
    const after = addCalendarDays(ahead, 1);
    expect(await freeRoomIds(stub, after, addCalendarDays(after, 1))).toContain(rooms.over);
  });

  it('with no business date the calendar date is the desk date for the free-room list', async () => {
    const actor = 'user_over_free_unset';
    const { A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`DELETE FROM property_config WHERE key = '__meta.business_date'`);
    });
    expect(await freeRoomIds(stub, A, addCalendarDays(A, 1))).toEqual([rooms.other]);
    const next = addCalendarDays(A, 1);
    expect(await freeRoomIds(stub, next, addCalendarDays(next, 1))).toContain(rooms.over);
  });

  it('auto-assign at check-in skips an overstay room between midnight and the audit', async () => {
    const actor = 'user_over_auto';
    const { A, rooms, guest, addStay, stub } = await seedOverstayHotel(actor);
    await stub.setBusinessDateForTest(addCalendarDays(A, -1));
    // First room by code: the guest was due out on the business date and has not left.
    await addStay({
      id: 'res_over',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'checked_in',
      roomId: rooms.over,
    });
    const create = {
      reservationId: 'res_arriving',
      roomTypeId: 'rt_king',
      guestRef: guest.guestRef,
      arrivalDate: A,
      departureDate: addCalendarDays(A, 1),
    };
    expect(
      await stub.tryCreateReservation(actorOf(actor), create, await idemFor('c-arriving', create)),
    ).toMatchObject({ ok: true });
    const result = await stub.tryCheckIn(
      actorOf(actor),
      { reservationId: 'res_arriving' },
      await idemFor('ci-arriving', { reservationId: 'res_arriving' }),
    );
    expect(result).toMatchObject({ ok: true });
    const read = await stub.readReservation('res_arriving');
    expect(read.ok && read.reservation.roomId).toBe(rooms.other);
  });

  it('a confirmed or pending stay past its booked departure does not hold its room beyond it', async () => {
    const actor = 'user_over_not_held';
    const { propertyId, A, rooms, addStay, stub } = await seedOverstayHotel(actor);
    await stub.setBusinessDateForTest(addCalendarDays(A, -1));
    await addStay({
      id: 'res_conf_past',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'confirmed',
      roomId: rooms.over,
    });
    await addStay({
      id: 'res_pend_past',
      arrival: addCalendarDays(A, -3),
      departure: addCalendarDays(A, -1),
      status: 'pending',
      roomId: rooms.other,
    });
    expect(await freeRoomIds(stub, A, addCalendarDays(A, 1))).toEqual([rooms.over, rooms.other].sort());
    await addStay({ id: 'res_new', arrival: A, departure: addCalendarDays(A, 1), status: 'confirmed' });
    const ok = await assignOver(propertyId, actor, 'res_new', rooms.over);
    expect(ok.status, await ok.clone().text()).toBe(200);
  });

  it('rooms for sale (availability_day) are unchanged by the free-room read and by a refused assignment', async () => {
    const actor = 'user_over_rows';
    const { propertyId, A, rooms, addStay, stub } = await seedGapOverstays(actor);
    await addStay({ id: 'res_today', arrival: A, departure: addCalendarDays(A, 1), status: 'confirmed' });
    const rowsBefore = await dayRowsOf(stub);
    await freeRoomIds(stub, A, addCalendarDays(A, 1));
    expect(await dayRowsOf(stub)).toEqual(rowsBefore);
    const refused = await assignOver(propertyId, actor, 'res_today', rooms.over);
    expect(refused.status).toBe(422);
    expect(await dayRowsOf(stub)).toEqual(rowsBefore);
  });
});
