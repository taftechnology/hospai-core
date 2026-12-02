import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { orgStub, provisionedOrg, provisionedPropertyStub } from './fixtures.js';

/** Scaling audit G4 (2026-12-02): hot reads and deletes must be index lookups, not table scans. */
function planDetails(
  sql: SqlStorage,
  query: string,
  ...bindings: unknown[]
): string[] {
  return sql
    .exec(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
    .toArray()
    .map((r) => String((r as { detail: string }).detail));
}

describe('scaling audit G4 indexes', () => {
  it('PropertyDO: housekeeping_assignment by business_date uses housekeeping_assignment_by_date', async () => {
    const { stub } = await provisionedPropertyStub('scale-idx-prop', 'Asia/Kolkata', 'INR');
    const plan = await runInDurableObject(stub, (_i, state) =>
      planDetails(
        state.storage.sql,
        `SELECT room_id, assignee_ref FROM housekeeping_assignment WHERE business_date = ?`,
        '2026-12-02',
      ),
    );
    const text = plan.join(' | ');
    expect(text).toMatch(/USING (COVERING )?INDEX housekeeping_assignment_by_date/);
    expect(text).not.toMatch(/SCAN housekeeping_assignment/);
  });

  it('OrgDO: guest_blind_index delete by guest_id uses guest_blind_index_by_guest', async () => {
    await provisionedOrg('org_scale_idx');
    const stub = orgStub('org_scale_idx');
    const plan = await runInDurableObject(stub, (_i, state) =>
      planDetails(state.storage.sql, `DELETE FROM guest_blind_index WHERE guest_id = ?`, 'g1'),
    );
    expect(plan.join(' | ')).toMatch(/USING (COVERING )?INDEX guest_blind_index_by_guest/);
  });
});
