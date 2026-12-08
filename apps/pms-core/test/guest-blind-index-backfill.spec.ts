import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { OrgDO } from '../src/org-do.js';
import { createGuest, idemFor, orgStub, provisionedOrg, TEST_OWNER_ACTOR } from './guest-helpers.js';

/**
 * Scaling audit G4 (part 2): `listGuests` and `searchGuests` used to run `ensureGuestBlindIndex('missing')`
 * on every call, which scanned `guest` and `guest_blind_index` to find guests without index rows. A
 * guest whose profile has nothing to index (no name, e-mail or phone to hash) never gets a row, so it
 * was picked again, decrypted and hashed on every call, and 25 such guests starved a real legacy guest
 * of its backfill. The backfill is now a one-off walk with a persisted cursor in `__meta`.
 */

type Sql = Parameters<Parameters<typeof runInDurableObject>[1]>[1]['storage']['sql'];

const PROPERTY = 'prop_backfill_g4';
/** The `__meta` row the backfill keeps its cursor in (`org-do.ts`). */
const GUEST_BLIND_INDEX_BACKFILL_META_KEY = 'guest_blind_index_backfill';

function meta(sql: Sql): string | null {
  const rows = sql
    .exec(`SELECT value FROM __meta WHERE key = ?`, GUEST_BLIND_INDEX_BACKFILL_META_KEY)
    .toArray() as Array<{ value: string }>;
  return rows[0]?.value ?? null;
}

/** Runs `fn` while counting the rows every statement of the DO reads (as the SQL cursors report) and the statements issued. */
async function measured<T>(
  org: DurableObjectStub<OrgDO>,
  fn: (instance: OrgDO) => Promise<T>,
): Promise<{ result: T; rowsRead: number; statements: string[] }> {
  return runInDurableObject(org, async (instance, state) => {
    const sql = state.storage.sql as unknown as { exec: (q: string, ...b: unknown[]) => { rowsRead?: number } };
    const original = sql.exec.bind(sql);
    const cursors: Array<{ rowsRead?: number }> = [];
    const statements: string[] = [];
    Object.defineProperty(sql, 'exec', {
      configurable: true,
      writable: true,
      value: (q: string, ...b: unknown[]) => {
        statements.push(q);
        const c = original(q, ...b);
        cursors.push(c);
        return c;
      },
    });
    try {
      const result = await fn(instance as OrgDO);
      return { result, rowsRead: cursors.reduce((n, c) => n + Number(c.rowsRead ?? 0), 0), statements };
    } finally {
      delete (sql as { exec?: unknown }).exec;
    }
  });
}

async function newOrg(label: string): Promise<DurableObjectStub<import('../src/org-do.js').OrgDO>> {
  return provisionedOrg(`org-g4b-${label}-${crypto.randomUUID()}`);
}

describe('guest blind-index write paths keep the index (so new guests never need the backfill)', () => {
  it('create writes rows, update replaces them, erase and profile-blob clearing delete them', async () => {
    const org = await newOrg('writes');
    await createGuest(org, PROPERTY, 'g_w1', 'Ada Lovelace');
    expect(await org.countGuestBlindIndexForTest('g_w1')).toBeGreaterThan(0);

    const update = { guestId: 'g_w1', profile: { displayName: 'Grace Hopper', email: 'grace@example.com' } };
    const updated = await org.tryUpdateGuest(TEST_OWNER_ACTOR, PROPERTY, update, await idemFor('upd-g_w1', update));
    expect(updated.ok).toBe(true);
    const found = await org.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'grace@example.com', limit: 25 });
    expect(found.ok && found.items.map((g) => g.guestId)).toEqual(['g_w1']);
    const stale = await org.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Lovelace', limit: 25 });
    expect(stale.ok && stale.items).toEqual([]);

    const erase = { guestId: 'g_w1' };
    const erased = await org.tryEraseGuest(TEST_OWNER_ACTOR, PROPERTY, erase, await idemFor('erase-g_w1', erase));
    expect(erased.ok).toBe(true);
    expect(await org.countGuestBlindIndexForTest('g_w1')).toBe(0);

    await createGuest(org, PROPERTY, 'g_w2', 'Katherine Johnson');
    // BACKGROUND work waits out the quiet window after interactive calls.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect((await org.clearGuestProfileBlobs('g_w2')).ok).toBe(true);
    expect(await org.countGuestBlindIndexForTest('g_w2')).toBe(0);
  });

  it('an org whose guests were all created normally finishes the backfill without writing a row', async () => {
    const org = await newOrg('fresh');
    for (let i = 0; i < 6; i++) await createGuest(org, PROPERTY, `g_f${i}`, `Guest Number ${i}`);
    const before = await runInDurableObject(org, (_i, state) =>
      (state.storage.sql.exec(`SELECT guest_id, kind, hex(index_hash) AS h FROM guest_blind_index ORDER BY guest_id, kind, h`).toArray()),
    );
    expect(await runInDurableObject(org, (_i, state) => meta(state.storage.sql))).toBeNull();

    const listed = await org.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 25 });
    expect(listed.ok && listed.items).toHaveLength(6);

    const after = await runInDurableObject(org, (_i, state) => ({
      meta: meta(state.storage.sql),
      rows: state.storage.sql.exec(`SELECT guest_id, kind, hex(index_hash) AS h FROM guest_blind_index ORDER BY guest_id, kind, h`).toArray(),
    }));
    expect(after.meta).toBe('done');
    expect(after.rows).toEqual(before);
  });
});

describe('the backfill is one-off', () => {
  it('legacy guests without index rows become searchable, then list and search read no guest or index rows', async () => {
    const org = await newOrg('legacy');
    const names = ['Ada Lovelace', 'Grace Hopper', 'Alan Turing'];
    for (let i = 0; i < names.length; i++) await createGuest(org, PROPERTY, `g_l${i}`, names[i]!);
    await org.execSqlForTest(`DELETE FROM guest_blind_index`);
    expect(await org.countGuestBlindIndexForTest('g_l0')).toBe(0);

    const first = await measured(org, (o) => o.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 25 }));
    expect(first.statements.some((s) => /NOT EXISTS \(SELECT 1 FROM guest_blind_index/.test(s))).toBe(true);
    for (let i = 0; i < names.length; i++) expect(await org.countGuestBlindIndexForTest(`g_l${i}`)).toBeGreaterThan(0);
    for (const q of ['Lovelace', 'hopper', 'Alan Turing']) {
      const hit = await org.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q, limit: 25 });
      expect(hit.ok && hit.items.length, q).toBe(1);
    }
    expect(await runInDurableObject(org, (_i, state) => meta(state.storage.sql))).toBe('done');

    // Done: a list and a search run no backfill statement: no `__meta` read, no walk of `guest`.
    const list = await measured(org, (o) => o.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 25 }));
    expect(list.statements.filter((s) => /guest_blind_index/.test(s))).toEqual([]);
    expect(list.statements.some((s) => /NOT EXISTS/.test(s))).toBe(false);
    expect(list.statements.some((s) => /FROM __meta WHERE key = \?/.test(s))).toBe(false);
    const search = await measured(org, (o) => o.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Hopper', limit: 25 }));
    // The query's own hash lookups: one per hash of a name search (the full name, then its token).
    expect(search.statements.filter((s) => /guest_blind_index/.test(s))).toHaveLength(2);
    expect(search.statements.some((s) => /NOT EXISTS/.test(s))).toBe(false);
  });

  it('a vault that cannot open does not move the cursor or finish the backfill; the next call does', async () => {
    const org = await newOrg('vault');
    await createGuest(org, PROPERTY, 'g_v0', 'Katherine Johnson');
    await org.execSqlForTest(`DELETE FROM guest_blind_index`);

    await runInDurableObject(org, async (instance, state) => {
      const o = instance as unknown as {
        vaultPromise: Promise<unknown> | null;
        backfillGuestBlindIndex: () => Promise<void>;
      };
      const broken = Promise.reject(new Error('HOSPAI_ORG_MASTER_KEY unusable'));
      broken.catch(() => undefined);
      o.vaultPromise = broken;
      await o.backfillGuestBlindIndex();
      expect(meta(state.storage.sql)).toBeNull();
      o.vaultPromise = null;
    });
    expect(await org.countGuestBlindIndexForTest('g_v0')).toBe(0);

    const hit = await org.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Johnson', limit: 25 });
    expect(hit.ok && hit.items.length).toBe(1);
    expect(await runInDurableObject(org, (_i, state) => meta(state.storage.sql))).toBe('done');
  });

  it('after the backfill, list and search read the same rows however many guests there are', async () => {
    const small = await newOrg('size-small');
    const large = await newOrg('size-large');
    await createGuest(small, PROPERTY, 'g_s0', 'Ada Lovelace');
    await createGuest(large, PROPERTY, 'g_x0', 'Ada Lovelace');
    // Many more guests in one org, seeded as rows (no profile needed: they are not in the first page).
    await runInDurableObject(large, async (_i, state) => {
      const sql = state.storage.sql;
      const key = (sql.exec(`SELECT pii_key_id FROM guest WHERE guest_id = 'g_x0'`).toArray()[0] as { pii_key_id: string }).pii_key_id;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO guest (guest_id, pii_key_id, profile_cipher, profile_iv, created_at, updated_at)
         SELECT 'g_bulk_' || i, ?, x'00', x'00', 1, 1 FROM n`,
        key,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO guest_blind_index (guest_id, kind, index_hash) SELECT 'g_bulk_' || i, 'name', randomblob(32) FROM n`,
      );
    });
    // Finish the backfill on both (the bulk guests already have rows, so the walk only examines them).
    for (let i = 0; i < 20; i++) {
      await small.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 });
      await large.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 });
    }
    expect(await runInDurableObject(small, (_i, s) => meta(s.storage.sql))).toBe('done');
    expect(await runInDurableObject(large, (_i, s) => meta(s.storage.sql))).toBe('done');

    const a = await measured(small, (o) => o.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 }));
    const b = await measured(large, (o) => o.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 }));
    // The large org has 3,001 guests, but only one is linked to this property: the reads do not grow.
    expect(b.rowsRead).toBe(a.rowsRead);
    expect(b.rowsRead).toBeLessThan(40);
    const sa = await measured(small, (o) => o.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Lovelace', limit: 25 }));
    const sb = await measured(large, (o) => o.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Lovelace', limit: 25 }));
    // The hash lookup may read one more index entry than it returns: SQLite steps past the match
    // unless it is the last entry in the index, and the hashes are random per org key. That edge
    // is seen with one guest as often as with 3,001, so allow it; growth with guests would not fit.
    expect(Math.abs(sb.rowsRead - sa.rowsRead)).toBeLessThanOrEqual(1);
    expect(sb.rowsRead).toBeLessThan(40);
  });

  it('a guest with nothing to index is passed once, not decrypted on every call, and does not starve a legacy guest', async () => {
    const org = await newOrg('empty');
    // 30 guests whose profile has nothing to hash (a blank name, no e-mail, no phone), then one real
    // legacy guest whose rows are missing. The old scan took the first 25 rows without an index row,
    // so the legacy guest was never reached.
    for (let i = 0; i < 30; i++) {
      const input = { guestId: `g_e${i}`, profile: { displayName: ' ' } };
      const created = await org.tryCreateGuest(TEST_OWNER_ACTOR, PROPERTY, input, await idemFor(`blank-${i}`, input));
      expect(created.ok, JSON.stringify(created)).toBe(true);
      expect(await org.countGuestBlindIndexForTest(`g_e${i}`)).toBe(0);
    }
    await createGuest(org, PROPERTY, 'g_e_real', 'Ada Lovelace');
    await org.execSqlForTest(`DELETE FROM guest_blind_index WHERE guest_id = 'g_e_real'`);

    // 30 + 1 guests, 25 decrypted per call: the first call stops at the cap, the second finishes.
    await org.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 });
    expect(await runInDurableObject(org, (_i, s) => meta(s.storage.sql))).not.toBe('done');
    await org.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 });
    expect(await runInDurableObject(org, (_i, s) => meta(s.storage.sql))).toBe('done');
    expect(await org.countGuestBlindIndexForTest('g_e_real')).toBeGreaterThan(0);
    const hit = await org.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Lovelace', limit: 25 });
    expect(hit.ok && hit.items.map((g) => g.guestId)).toEqual(['g_e_real']);

    // From here no call decrypts anything: the blank-profile guests are not "missing" any more.
    const again = await measured(org, (o) => o.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 1 }));
    expect(again.statements.filter((s) => /FROM guest g\s+WHERE g\.rowid/.test(s))).toEqual([]);
  });

  it('a guest created or updated after the backfill never needs it, and an unreadable profile does not stop the walk', async () => {
    const org = await newOrg('after');
    await createGuest(org, PROPERTY, 'g_a0', 'Ada Lovelace');
    await org.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 25 });
    expect(await runInDurableObject(org, (_i, s) => meta(s.storage.sql))).toBe('done');

    await createGuest(org, PROPERTY, 'g_a1', 'Grace Hopper');
    expect(await org.countGuestBlindIndexForTest('g_a1')).toBeGreaterThan(0);
    const hit = await org.searchGuests(TEST_OWNER_ACTOR, PROPERTY, { q: 'Hopper', limit: 25 });
    expect(hit.ok && hit.items.map((g) => g.guestId)).toEqual(['g_a1']);

    // An unreadable legacy guest (key shredded, not erased) is passed; the guest behind it is indexed.
    const org2 = await newOrg('unreadable');
    const bad = await createGuest(org2, PROPERTY, 'g_u0', 'Unreadable Person');
    await createGuest(org2, PROPERTY, 'g_u1', 'Alan Turing');
    await org2.execSqlForTest(`DELETE FROM guest_blind_index`);
    expect(await org2.testShredGuestKey(bad.piiKeyId)).toBe(true);
    await org2.listGuests(TEST_OWNER_ACTOR, PROPERTY, { limit: 25 });
    expect(await runInDurableObject(org2, (_i, s) => meta(s.storage.sql))).toBe('done');
    expect(await org2.countGuestBlindIndexForTest('g_u0')).toBe(0);
    expect(await org2.countGuestBlindIndexForTest('g_u1')).toBeGreaterThan(0);
  });
});

describe('the backfill is org-internal: reads stay property-scoped', () => {
  it('a guest of another property of the same org is indexed by the backfill but never listed or found', async () => {
    const org = await newOrg('twoprops');
    await createGuest(org, 'prop_a_g4', 'g_pa', 'Ada Lovelace');
    await createGuest(org, 'prop_b_g4', 'g_pb', 'Ada Byron');
    await org.execSqlForTest(`DELETE FROM guest_blind_index`);

    const listedA = await org.listGuests(TEST_OWNER_ACTOR, 'prop_a_g4', { limit: 25 });
    expect(listedA.ok && listedA.items.map((g) => g.guestId)).toEqual(['g_pa']);
    // The walk is org-wide, so hotel B's guest got its rows too ...
    expect(await org.countGuestBlindIndexForTest('g_pb')).toBeGreaterThan(0);
    // ... but hotel A cannot list or search it, and hotel B sees only its own.
    const foundA = await org.searchGuests(TEST_OWNER_ACTOR, 'prop_a_g4', { q: 'Ada', limit: 25 });
    expect(foundA.ok && foundA.items.map((g) => g.guestId)).toEqual(['g_pa']);
    const foundB = await org.searchGuests(TEST_OWNER_ACTOR, 'prop_b_g4', { q: 'Ada', limit: 25 });
    expect(foundB.ok && foundB.items.map((g) => g.guestId)).toEqual(['g_pb']);
    const listedB = await org.listGuests(TEST_OWNER_ACTOR, 'prop_b_g4', { limit: 25 });
    expect(listedB.ok && listedB.items.map((g) => g.guestId)).toEqual(['g_pb']);
  });

  it('the new walk query seeks by rowid and probes guest_blind_index_by_guest', async () => {
    const org = orgStub('org_g4b_plan');
    await provisionedOrg('org_g4b_plan');
    const plan = await runInDurableObject(org, (_i, state) =>
      state.storage.sql
        .exec(
          `EXPLAIN QUERY PLAN SELECT g.rowid AS rid, g.guest_id AS guest_id,
                (g.erased_at IS NULL AND NOT EXISTS (SELECT 1 FROM guest_blind_index bi WHERE bi.guest_id = g.guest_id)) AS missing
           FROM guest g WHERE g.rowid > ? ORDER BY g.rowid LIMIT ?`,
          0,
          500,
        )
        .toArray()
        .map((r) => String((r as { detail: string }).detail))
        .join(' | '),
    );
    expect(plan).toMatch(/SEARCH g USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    expect(plan).toMatch(/USING (COVERING )?INDEX guest_blind_index_by_guest/);
  });
});
