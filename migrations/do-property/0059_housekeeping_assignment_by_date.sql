-- PropertyDO housekeeping_assignment date index (scaling audit G4) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

CREATE INDEX housekeeping_assignment_by_date
  ON housekeeping_assignment (business_date, assignee_ref);
