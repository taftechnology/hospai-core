-- PropertyDO scaling indexes (scaling audit G4, part 2) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

CREATE INDEX IF NOT EXISTS outbox_unacked_idx ON outbox (seq) WHERE acked = 0;

CREATE INDEX IF NOT EXISTS folio_line_business_date_idx
  ON folio_line (business_date) WHERE business_date IS NOT NULL;

CREATE INDEX IF NOT EXISTS folio_line_undated_idx
  ON folio_line (created_at) WHERE business_date IS NULL;

CREATE INDEX IF NOT EXISTS folio_line_reservation_idx ON folio_line (reservation_id);

CREATE INDEX IF NOT EXISTS reservation_checked_out_idx
  ON reservation (checked_out_business_date) WHERE checked_out_business_date IS NOT NULL;

CREATE INDEX IF NOT EXISTS reservation_live_arrival_idx
  ON reservation (arrival_date) WHERE status IN ('pending', 'confirmed', 'checked_in');

CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log (entity_id);

CREATE INDEX IF NOT EXISTS payment_shift_idx ON payment (shift_id) WHERE shift_id IS NOT NULL;
