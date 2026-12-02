-- OrgDO guest_blind_index guest_id index (scaling audit G4) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

CREATE INDEX guest_blind_index_by_guest
  ON guest_blind_index (guest_id);
