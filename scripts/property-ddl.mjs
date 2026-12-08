#!/usr/bin/env node
/**
 * Generate or check DDL SQL files against @hospai/do-runtime sources.
 *
 *   node scripts/property-ddl.mjs --write
 *   node scripts/property-ddl.mjs --check
 *   node scripts/property-ddl.mjs --self-test
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const modPath = join(root, 'packages/do-runtime/dist/index.js');

export function compareDdl(generated, committed) {
  if (committed == null) return { ok: false, reason: 'missing' };
  if (committed !== generated) return { ok: false, reason: 'drift' };
  return { ok: true };
}

/** The recorded head must be the lexicographically last *.sql name in the migrations folder. */
export function checkMigrationHead(head, fileNames) {
  const sorted = fileNames.filter((n) => n.endsWith('.sql')).sort();
  const newest = sorted[sorted.length - 1];
  if (newest === undefined) return { ok: false, reason: 'no_migrations' };
  if (head !== newest) return { ok: false, reason: 'head_mismatch', newest };
  return { ok: true };
}

function selfTest() {
  let failed = false;
  const gen = '-- header\nCREATE TABLE t (id INTEGER);\n';
  if (!compareDdl(gen, gen).ok) {
    console.error('self-test D1 matching pair should pass');
    failed = true;
  }
  const d2 = compareDdl(gen, gen + '-- drifted\n');
  if (d2.ok || d2.reason !== 'drift') {
    console.error('self-test D2 drift should fail', d2);
    failed = true;
  }
  const d3 = compareDdl(gen, null);
  if (d3.ok || d3.reason !== 'missing') {
    console.error('self-test D3 missing should fail', d3);
    failed = true;
  }
  const names = ['0001_a.sql', '0002_b.sql'];
  if (!checkMigrationHead('0002_b.sql', names).ok) {
    console.error('self-test D4 matching head should pass');
    failed = true;
  }
  const d5 = checkMigrationHead('0001_a.sql', names);
  if (d5.ok || d5.reason !== 'head_mismatch') {
    console.error('self-test D5 mismatched head should fail', d5);
    failed = true;
  }
  if (failed) process.exit(1);
  console.log('check:ddl --self-test OK');
}

if (process.argv.includes('--self-test')) {
  selfTest();
} else if (process.argv.includes('--write') || process.argv.includes('--check')) {
  const args = new Set(process.argv.slice(2));
  const mode = args.has('--write') ? 'write' : 'check';

  let FREEZE_GATE_SQL;
  let ROOM_TYPE_SQL;
  let ALARM_SCHEDULE_SQL;
  let RESERVATION_SQL;
  let RESERVATION_V5_SQL;
  let RATE_DAY_SQL;
  let RESERVATION_V7_SQL;
  let RESERVATION_V8_SQL;
  let PROVISIONAL_EXCEPTION_V9_SQL;
  let FOLIO_WINDOW_RESERVATION_INDEX_SQL;
  let ROOM_AND_HOUSEKEEPING_V11_SQL;
  let RATE_PLAN_V12_SQL;
  let PAYMENT_V13_SQL;
  let CHARGE_CODE_V14_SQL;
  let TAX_POSTING_V15_SQL;
  let CASHIERING_V16_SQL;
  let AUDIT_LOG_V17_SQL;
  let FRONT_DESK_READS_V18_SQL;
  let NIGHT_AUDIT_E2E_V19_SQL;
  let RESERVATION_LIFECYCLE_V20_SQL;
  let FOLIO_MONEY_OPS_V21_SQL;
  let ROOM_OOO_V22_SQL;
  let PROTOTYPE_HOLES_V23_SQL;
  let MULTI_CURRENCY_FOLIO_V24_SQL;
  let EXCEPTION_QUEUE_WORKBENCH_V25_SQL;
  let CARD_DISPLAY_TOKEN_V26_SQL;
  let VIRTUAL_ROOM_TYPES_V27_SQL;
  let FOLIO_ROUTING_RULE_V28_SQL;
  let ROOM_ARCHIVE_V29_SQL;
  let DERIVED_RATE_PLANS_V30_SQL;
  let PROMO_CODES_V31_SQL;
  let INVOICE_GENERATION_V32_SQL;
  let CITY_LEDGER_AR_V33_SQL;
  let PROVISIONAL_EXCEPTION_ACTOR_V34_SQL;
  let PRODUCTS_V35_SQL;
  let RESERVATION_SEGMENTS_V36_SQL;
  let HOUSEKEEPING_PRIORITY_V37_SQL;
  let HOUSEKEEPING_INVENTORY_V38_SQL;
  let MAINTENANCE_V39_SQL;
  let RECURRING_CHARGES_V41_SQL;
  let TAX_ENGINE_V42_SQL;
  let RATE_PLAN_INCLUSIONS_V43_SQL;
  let EVENT_CONSUMER_EXCEPTION_V44_SQL;
  let ID_DOCUMENT_ON_FILE_V45_SQL;
  let BUYER_GST_V46_SQL;
  let RATE_OVERRIDE_V47_SQL;
  let UPI_TENDER_V48_SQL;
  let PACKAGES_SCHEDULES_V49_SQL;
  let FOLIO_HOLD_V50_SQL;
  let FOLIO_HOLD_EVENT_REACTIVATED_V51_SQL;
  let HOUSEKEEPING_TASKS_STATUS_HISTORY_V52_SQL;
  let HOUSEKEEPING_DEPTH_A_V53_SQL;
  let HOUSEKEEPING_DEPTH_B_V54_SQL;
  let HOUSEKEEPING_DEPTH_C_V55_SQL;
  let MANAGER_REPORT_V56_SQL;
  let FORM_C_V57_SQL;
  let ACCOUNTING_JOURNAL_V58_SQL;
  let HOUSEKEEPING_ASSIGNMENT_DATE_INDEX_V59_SQL;
  let SCALING_INDEXES_V60_SQL;
  let ORG_SPINE_SQL;
  let ORG_GUEST_PII_SQL;
  let ORG_ALARM_SCHEDULE_SQL;
  let ORG_PROPERTY_MEMBER_SQL;
  let ORG_MEMBER_AUDIT_COLUMNS_SQL;
  let ORG_ROSTER_SQL;
  let ORG_GUEST_BLIND_INDEX_SQL;
  let ORG_PROPERTY_PII_ASSOCIATION_SQL;
  let ORG_DATA_KEY_VERSION_SQL;
  let ORG_OPERATIONAL_CONFIG_SQL;
  let ORG_ROSTER_OPS_V11_SQL;
  let ORG_GUEST_DOCUMENTS_V12_SQL;
  let ORG_INVOICE_BUYER_SNAPSHOT_V13_SQL;
  let ORG_FORM_C_V14_SQL;
  let ORG_HEAD_OFFICE_V15_SQL;
  let GUEST_BLIND_INDEX_BY_GUEST_V16_SQL;
  let PLATFORM_REGISTRY_SQL;
  let PLATFORM_ENTITLEMENT_SQL;
  let PLATFORM_SUBSCRIPTION_INVARIANT_SQL;
  let PLATFORM_PURGE_SQL;
  let PLATFORM_PENDING_COMMAND_OPEN_SQL;
  let PLATFORM_ENTITLEMENT_CATALOG_SQL;
  let PLATFORM_OPS_ALERT_SQL;
  let PLATFORM_USER_ORG_SQL;
  let PLATFORM_OPERATOR_SQL;
  let PLATFORM_OPS_COPY_SQL;
  let PLATFORM_PROPERTY_RESTORE_SQL;
  let PLATFORM_D1_MIGRATION_HEAD;
  try {
    ({
      FREEZE_GATE_SQL,
      ROOM_TYPE_SQL,
      ALARM_SCHEDULE_SQL,
      RESERVATION_SQL,
      RESERVATION_V5_SQL,
      RATE_DAY_SQL,
      RESERVATION_V7_SQL,
      RESERVATION_V8_SQL,
      PROVISIONAL_EXCEPTION_V9_SQL,
      FOLIO_WINDOW_RESERVATION_INDEX_SQL,
      ROOM_AND_HOUSEKEEPING_V11_SQL,
      RATE_PLAN_V12_SQL,
      PAYMENT_V13_SQL,
      CHARGE_CODE_V14_SQL,
      TAX_POSTING_V15_SQL,
      CASHIERING_V16_SQL,
      AUDIT_LOG_V17_SQL,
      FRONT_DESK_READS_V18_SQL,
      NIGHT_AUDIT_E2E_V19_SQL,
      RESERVATION_LIFECYCLE_V20_SQL,
      FOLIO_MONEY_OPS_V21_SQL,
      ROOM_OOO_V22_SQL,
      PROTOTYPE_HOLES_V23_SQL,
      MULTI_CURRENCY_FOLIO_V24_SQL,
      EXCEPTION_QUEUE_WORKBENCH_V25_SQL,
      CARD_DISPLAY_TOKEN_V26_SQL,
      VIRTUAL_ROOM_TYPES_V27_SQL,
      FOLIO_ROUTING_RULE_V28_SQL,
      ROOM_ARCHIVE_V29_SQL,
      DERIVED_RATE_PLANS_V30_SQL,
      PROMO_CODES_V31_SQL,
      INVOICE_GENERATION_V32_SQL,
      CITY_LEDGER_AR_V33_SQL,
      PROVISIONAL_EXCEPTION_ACTOR_V34_SQL,
      PRODUCTS_V35_SQL,
      RESERVATION_SEGMENTS_V36_SQL,
      HOUSEKEEPING_PRIORITY_V37_SQL,
      HOUSEKEEPING_INVENTORY_V38_SQL,
      MAINTENANCE_V39_SQL,
      RECURRING_CHARGES_V41_SQL,
      TAX_ENGINE_V42_SQL,
      RATE_PLAN_INCLUSIONS_V43_SQL,
      EVENT_CONSUMER_EXCEPTION_V44_SQL,
      ID_DOCUMENT_ON_FILE_V45_SQL,
      BUYER_GST_V46_SQL,
      RATE_OVERRIDE_V47_SQL,
      UPI_TENDER_V48_SQL,
      PACKAGES_SCHEDULES_V49_SQL,
      FOLIO_HOLD_V50_SQL,
      FOLIO_HOLD_EVENT_REACTIVATED_V51_SQL,
      HOUSEKEEPING_TASKS_STATUS_HISTORY_V52_SQL,
      HOUSEKEEPING_DEPTH_A_V53_SQL,
      HOUSEKEEPING_DEPTH_B_V54_SQL,
      HOUSEKEEPING_DEPTH_C_V55_SQL,
      MANAGER_REPORT_V56_SQL,
      FORM_C_V57_SQL,
      ACCOUNTING_JOURNAL_V58_SQL,
      HOUSEKEEPING_ASSIGNMENT_DATE_INDEX_V59_SQL,
      SCALING_INDEXES_V60_SQL,
      ORG_SPINE_SQL,
      ORG_GUEST_PII_SQL,
      ORG_ALARM_SCHEDULE_SQL,
      ORG_PROPERTY_MEMBER_SQL,
      ORG_MEMBER_AUDIT_COLUMNS_SQL,
      ORG_ROSTER_SQL,
      ORG_GUEST_BLIND_INDEX_SQL,
      ORG_PROPERTY_PII_ASSOCIATION_SQL,
      ORG_DATA_KEY_VERSION_SQL,
      ORG_OPERATIONAL_CONFIG_SQL,
      ORG_ROSTER_OPS_V11_SQL,
      ORG_GUEST_DOCUMENTS_V12_SQL,
      ORG_INVOICE_BUYER_SNAPSHOT_V13_SQL,
      ORG_FORM_C_V14_SQL,
      ORG_HEAD_OFFICE_V15_SQL,
      GUEST_BLIND_INDEX_BY_GUEST_V16_SQL,
      PLATFORM_REGISTRY_SQL,
      PLATFORM_ENTITLEMENT_SQL,
      PLATFORM_SUBSCRIPTION_INVARIANT_SQL,
      PLATFORM_PURGE_SQL,
      PLATFORM_PENDING_COMMAND_OPEN_SQL,
      PLATFORM_ENTITLEMENT_CATALOG_SQL,
      PLATFORM_OPS_ALERT_SQL,
      PLATFORM_USER_ORG_SQL,
      PLATFORM_OPERATOR_SQL,
      PLATFORM_OPS_COPY_SQL,
      PLATFORM_PROPERTY_RESTORE_SQL,
      PLATFORM_D1_MIGRATION_HEAD,
    } = await import(modPath));
  } catch (e) {
    console.error(
      'Failed to load @hospai/do-runtime dist. Run `pnpm --filter @hospai/do-runtime build` first.',
    );
    console.error(e);
    process.exit(1);
  }


const doPropertyTargets = [
  {
    path: join(root, 'migrations/do-property/0001_freeze_gate.sql'),
    header: `-- Phase 0 schema-freeze gate (§14) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: FREEZE_GATE_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0002_room_type.sql'),
    header: `-- PropertyDO room_type catalog — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ROOM_TYPE_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0003_alarm_schedule.sql'),
    header: `-- PropertyDO alarm_schedule — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ALARM_SCHEDULE_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0004_reservation.sql'),
    header: `-- PropertyDO reservation — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RESERVATION_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0005_reservation_status.sql'),
    header: `-- PropertyDO reservation status (cancelled) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RESERVATION_V5_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0006_rate_day.sql'),
    header: `-- PropertyDO materialized rate_day — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RATE_DAY_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0007_reservation_guest_ref.sql'),
    header: `-- PropertyDO reservation guest_ref + pii_key_id — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RESERVATION_V7_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0008_reservation_status_machine.sql'),
    header: `-- PropertyDO reservation status machine — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RESERVATION_V8_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0009_provisional_exception.sql'),
    header: `-- PropertyDO provisional_exception — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: PROVISIONAL_EXCEPTION_V9_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0010_folio_window_reservation_idx.sql'),
    header: `-- PropertyDO folio_window reservation index — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: FOLIO_WINDOW_RESERVATION_INDEX_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0011_room_and_housekeeping.sql'),
    header: `-- PropertyDO room + reservation.room_id + housekeeping_assignment — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE room BEFORE reservation rebuild (outbound FK).

`,
    sql: ROOM_AND_HOUSEKEEPING_V11_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0012_rate_plan.sql'),
    header: `-- PropertyDO rate_plan + BAR seed — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RATE_PLAN_V12_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0013_payment.sql'),
    header: `-- PropertyDO payment + folio_line.payment_id — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE payment before ALTER folio_line (FK target).

`,
    sql: PAYMENT_V13_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0014_charge_code.sql'),
    header: `-- PropertyDO charge_code + folio_line.charge_code FK — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: seed → distinct-backfill → rebuild folio_line → indexes after rename.

`,
    sql: CHARGE_CODE_V14_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0015_tax_posting.sql'),
    header: `-- PropertyDO tax_rule + charge_code.tax_group + folio_line tax columns — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: tax_rule table → charge_code.tax_group → seed TAX output → folio_line columns → indexes.

`,
    sql: TAX_POSTING_V15_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0016_cashiering.sql'),
    header: `-- PropertyDO shift + payment tender_type/shift_id — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE shift → open-per-cashier index → tender_type DEFAULT CARD → shift_id FK.

`,
    sql: CASHIERING_V16_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0017_audit_log.sql'),
    header: `-- PropertyDO audit_log — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Never silently prune audit_log; ARCHIVE owns future purge under a stated retention policy.

`,
    sql: AUDIT_LOG_V17_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0018_front_desk_reads.sql'),
    header: `-- PropertyDO front-desk list indexes — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Additive indexes only: departure_date + partial in-house (checked_in).

`,
    sql: FRONT_DESK_READS_V18_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0019_night_audit_e2e.sql'),
    header: `-- PropertyDO night-audit e2e — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: provisional_exception resolved_at/resolved_by → night_audit_report index.

`,
    sql: NIGHT_AUDIT_E2E_V19_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0020_reservation_lifecycle.sql'),
    header: `-- PropertyDO reservation lifecycle — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: rate_plan ALTERs → CANCEL/NO_SHOW seed → reservation rebuild + indexes.

`,
    sql: RESERVATION_LIFECYCLE_V20_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0021_folio_money_ops.sql'),
    header: `-- PropertyDO folio money ops — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: create *_v21 (children reference new parents) → copy → drop old child-first → rename → indexes → no_post → reservation_rate_night → seeds.
-- FK-safe: never drops a referenced parent; PRAGMA foreign_keys is not honored across DO sql.exec calls.

`,
    sql: FOLIO_MONEY_OPS_V21_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0022_room_ooo.sql'),
    header: `-- PropertyDO room OOO ranges — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE room_ooo → index → label-era backfill INSERT → blocked increment.

`,
    sql: ROOM_OOO_V22_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0023_prototype_holes.sql'),
    header: `-- PropertyDO prototype holes — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: ALTER reservation ADD dnd_flag.

`,
    sql: PROTOTYPE_HOLES_V23_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0024_multi_currency_folio.sql'),
    header: `-- PropertyDO multi-currency folio — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: create payment_v24 + folio_line_v24 (child FK → payment_v24) → copy (folio_line byte-identical) → drop child-first → rename → indexes → new tables → seeds.
-- FK-safe: never drops a referenced parent; PRAGMA foreign_keys is not honored across DO sql.exec calls. folio_line copy is not a backfill.

`,
    sql: MULTI_CURRENCY_FOLIO_V24_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0025_exception_queue_workbench.sql'),
    header: `-- PropertyDO exception-queue workbench — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: ALTER provisional_exception ADD assigned_to, assigned_at, assigned_by, open_retry_key.

`,
    sql: EXCEPTION_QUEUE_WORKBENCH_V25_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0026_card_display_token.sql'),
    header: `-- PropertyDO card display token — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: ALTER payment ADD card_last4, card_brand.

`,
    sql: CARD_DISPLAY_TOKEN_V26_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0027_virtual_room_types.sql'),
    header: `-- PropertyDO virtual room types — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: room_type.kind, room_type_constituent, reservation.allocated_room_type_id backfill.

`,
    sql: VIRTUAL_ROOM_TYPES_V27_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0028_folio_routing_rule.sql'),
    header: `-- PropertyDO folio routing rules — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE folio_routing_rule → partial unique index on active charge_code.

`,
    sql: FOLIO_ROUTING_RULE_V28_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0029_room_archive.sql'),
    header: `-- PropertyDO room archive — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: ADD archived_at → DROP room_code_uidx → CREATE partial unique index on live codes.

`,
    sql: ROOM_ARCHIVE_V29_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0030_derived_rate_plans.sql'),
    header: `-- PropertyDO derived rate plans — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: ADD parent_rate_plan_id → ADD derive_bps CHECK → partial index on active parent.

`,
    sql: DERIVED_RATE_PLANS_V30_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0031_promo_codes.sql'),
    header: `-- PropertyDO promo codes — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE promo → partial unique index → reservation.promo_id.

`,
    sql: PROMO_CODES_V31_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0032_invoice_generation.sql'),
    header: `-- PropertyDO invoice generation — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE invoice → partial unique active window → reservation index.

`,
    sql: INVOICE_GENERATION_V32_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0033_city_ledger_ar.sql'),
    header: `-- PropertyDO city ledger / AR — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl
-- ORDER: CREATE city_ledger_account → city_ledger_entry → indexes → billed_party triggers.

`,
    sql: CITY_LEDGER_AR_V33_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0034_provisional_exception_actor.sql'),
    header: `-- PropertyDO provisional exception actor — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: PROVISIONAL_EXCEPTION_ACTOR_V34_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0035_products.sql'),
    header: `-- PropertyDO products catalog — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: PRODUCTS_V35_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0036_reservation_segments.sql'),
    header: `-- PropertyDO reservation source and market segment — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RESERVATION_SEGMENTS_V36_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0037_housekeeping_priority.sql'),
    header: `-- PropertyDO housekeeping priority — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_PRIORITY_V37_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0038_housekeeping_inventory.sql'),
    header: `-- PropertyDO housekeeping inventory — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_INVENTORY_V38_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0039_maintenance.sql'),
    header: `-- PropertyDO maintenance — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: MAINTENANCE_V39_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0041_recurring_charges.sql'),
    header: `-- PropertyDO recurring charges — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RECURRING_CHARGES_V41_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0042_tax_engine.sql'),
    header: `-- PropertyDO configurable tax engine — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: TAX_ENGINE_V42_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0043_rate_plan_inclusions.sql'),
    header: `-- PropertyDO rate-plan inclusions — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RATE_PLAN_INCLUSIONS_V43_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0044_event_consumer_exception.sql'),
    header: `-- PropertyDO event-consumer exceptions — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: EVENT_CONSUMER_EXCEPTION_V44_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0045_id_document_on_file.sql'),
    header: `-- PropertyDO reservation id_document_on_file — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ID_DOCUMENT_ON_FILE_V45_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0046_buyer_gst.sql'),
    header: `-- PropertyDO buyer GST columns — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: BUYER_GST_V46_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0047_rate_override.sql'),
    header: `-- PropertyDO reservation_rate_night.is_override — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: RATE_OVERRIDE_V47_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0048_upi_tender.sql'),
    header: `-- PropertyDO UPI tender — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: UPI_TENDER_V48_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0049_packages_schedules.sql'),
    header: `-- PropertyDO packages + schedule patterns — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: PACKAGES_SCHEDULES_V49_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0050_folio_hold.sql'),
    header: `-- PropertyDO open folio (bill on hold) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: FOLIO_HOLD_V50_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0051_folio_hold_event_reactivated.sql'),
    header: `-- PropertyDO folio_hold_event reactivated kind — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: FOLIO_HOLD_EVENT_REACTIVATED_V51_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0052_housekeeping_tasks_status_history.sql'),
    header: `-- PropertyDO housekeeping tasks, room status history, OOO block details — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_TASKS_STATUS_HISTORY_V52_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0053_housekeeping_depth_a.sql'),
    header: `-- PropertyDO housekeeping requests, lost and found, cases — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_DEPTH_A_V53_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0054_housekeeping_depth_b.sql'),
    header: `-- PropertyDO housekeeping inspections, cleaning stages, guest-count audit — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_DEPTH_B_V54_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0055_housekeeping_depth_c.sql'),
    header: `-- PropertyDO linen movements, minibar pickups, amenities — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_DEPTH_C_V55_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0056_manager_report.sql'),
    header: `-- PropertyDO night-audit day statistics (Manager Report) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: MANAGER_REPORT_V56_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0057_form_c.sql'),
    header: `-- PropertyDO Form C tracker (R6.2) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: FORM_C_V57_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0058_accounting_journal.sql'),
    header: `-- PropertyDO accounting journal snapshots (R4.12 Part A) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ACCOUNTING_JOURNAL_V58_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0059_housekeeping_assignment_by_date.sql'),
    header: `-- PropertyDO housekeeping_assignment date index (scaling audit G4) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: HOUSEKEEPING_ASSIGNMENT_DATE_INDEX_V59_SQL,
  },
  {
    path: join(root, 'migrations/do-property/0060_scaling_indexes.sql'),
    header: `-- PropertyDO scaling indexes (scaling audit G4, part 2) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/property-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: SCALING_INDEXES_V60_SQL,
  },
];

const targets = [
  ...doPropertyTargets,
  {
    path: join(root, 'migrations/do-org/0001_org_spine.sql'),
    header: `-- OrgDO spine — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_SPINE_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0002_guest_pii.sql'),
    header: `-- OrgDO guest PII + crypto-shredding keys — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_GUEST_PII_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0003_alarm_schedule.sql'),
    header: `-- OrgDO alarm_schedule — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_ALARM_SCHEDULE_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0004_property_member.sql'),
    header: `-- OrgDO property_member — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_PROPERTY_MEMBER_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0005_member_audit_columns.sql'),
    header: `-- OrgDO member/property_member audit columns — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_MEMBER_AUDIT_COLUMNS_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0006_roster.sql'),
    header: `-- OrgDO staff roster + kinds + freeze triggers — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_ROSTER_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0007_guest_blind_index.sql'),
    header: `-- OrgDO guest blind-index hashes — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_GUEST_BLIND_INDEX_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0008_property_pii_association.sql'),
    header: `-- OrgDO guest/roster property PII association — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_PROPERTY_PII_ASSOCIATION_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0009_data_key_key_version.sql'),
    header: `-- OrgDO data_key.key_version for HKDF wrap versioning — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_DATA_KEY_VERSION_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0010_operational_config.sql'),
    header: `-- OrgDO property-scoped OPERATIONAL config (R1.6) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_OPERATIONAL_CONFIG_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0011_roster_ops.sql'),
    header: `-- OrgDO roster kind rebuild + per-property ops (R1.9c) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_ROSTER_OPS_V11_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0012_guest_documents.sql'),
    header: `-- OrgDO guest documents, access log and consent (R4.15) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_GUEST_DOCUMENTS_V12_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0013_invoice_buyer_snapshot.sql'),
    header: `-- OrgDO invoice buyer snapshots (R4.22) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_INVOICE_BUYER_SNAPSHOT_V13_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0014_form_c.sql'),
    header: `-- OrgDO Form C persons (R6.2) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_FORM_C_V14_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0015_head_office_row.sql'),
    header: `-- OrgDO head-office projection (R7.4) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: ORG_HEAD_OFFICE_V15_SQL,
  },
  {
    path: join(root, 'migrations/do-org/0016_guest_blind_index_by_guest.sql'),
    header: `-- OrgDO guest_blind_index guest_id index (scaling audit G4) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/org-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: GUEST_BLIND_INDEX_BY_GUEST_V16_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0001_tenant_registry.sql'),
    header: `-- Platform D1 tenant registry (§4.5) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Jurisdiction is immutable after insert (trigger enforced).

`,
    sql: PLATFORM_REGISTRY_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0002_entitlements.sql'),
    header: `-- Platform D1 entitlement plane (§6.1) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: PLATFORM_ENTITLEMENT_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0003_subscription_invariants.sql'),
    header: `-- Platform D1 subscription invariants (§6.3) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- entitlement_version is monotonic per org; rows are never deleted.

`,
    sql: PLATFORM_SUBSCRIPTION_INVARIANT_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0004_purge.sql'),
    header: `-- Platform D1 purge / tenant lifecycle (§4.8) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl

`,
    sql: PLATFORM_PURGE_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0005_pending_command_open.sql'),
    header: `-- Platform D1 pending-command census for night-audit PRE_CHECK — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Not admission dedupe. INSERT OR IGNORE on (property_id, idempotency_key).

`,
    sql: PLATFORM_PENDING_COMMAND_OPEN_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0006_entitlement_catalog.sql'),
    header: `-- Platform D1 entitlement catalog (§6.7) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Updates the Phase 0 unit caps (20/100) to 40/400. Idempotent on re-apply.

`,
    sql: PLATFORM_ENTITLEMENT_CATALOG_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0007_ops_alert.sql'),
    header: `-- Platform D1 ops alert state (R7.2) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Counts and ages only; no guest data, no error text.

`,
    sql: PLATFORM_OPS_ALERT_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0008_user_org.sql'),
    header: `-- Platform D1 user to org discovery index (R4.4) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Clerk user ids and org ids only. Never used to authorize; every org is re-checked in its OrgDO.

`,
    sql: PLATFORM_USER_ORG_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0009_operator.sql'),
    header: `-- Platform D1 operator registry and append-only operator log (R7.1) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- Operator rows are retained; operator_action is append-only. Also adds org status suspended.

`,
    sql: PLATFORM_OPERATOR_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0010_ops_copy_run.sql'),
    header: `-- Platform D1 copy-setup run state (R7.5) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- One row per accepted ops.copy_setup: per-kind counts, skipped items and the source-to-target id map.

`,
    sql: PLATFORM_OPS_COPY_SQL,
  },
  {
    path: join(root, 'migrations/d1-platform/0011_property_restore.sql'),
    header: `-- Platform D1 restore drill ledger (spec 2026-11-25) — generated from @hospai/do-runtime
-- DO NOT EDIT BY HAND. Edit packages/do-runtime/src/platform-migrations.ts
-- Regenerate: pnpm generate:ddl
-- One row per ops.restore_property and its undo: bookmarks, fence values and a forward-only status.

`,
    sql: PLATFORM_PROPERTY_RESTORE_SQL,
  },
];

let failed = false;
for (const t of targets) {
  const expected = t.header + t.sql;
  if (mode === 'write') {
    mkdirSync(dirname(t.path), { recursive: true });
    writeFileSync(t.path, expected);
    console.log(`Wrote ${t.path}`);
  } else {
    let onDisk = null;
    try {
      onDisk = readFileSync(t.path, 'utf8');
    } catch {
      onDisk = null;
    }
    const result = compareDdl(expected, onDisk);
    if (!result.ok) {
      if (result.reason === 'missing') console.error(`Missing ${t.path}`);
      else console.error(`DDL drift: ${t.path}`);
      failed = true;
    } else {
      console.log(`OK ${t.path}`);
    }
  }
}

if (mode === 'check') {
  const head = checkMigrationHead(
    PLATFORM_D1_MIGRATION_HEAD,
    readdirSync(join(root, 'migrations/d1-platform')),
  );
  if (!head.ok) {
    console.error(
      `PLATFORM_D1_MIGRATION_HEAD (${PLATFORM_D1_MIGRATION_HEAD}) is not the newest file in migrations/d1-platform (${head.newest ?? 'none'}): ${head.reason}`,
    );
    failed = true;
  } else {
    console.log(`OK PLATFORM_D1_MIGRATION_HEAD ${PLATFORM_D1_MIGRATION_HEAD}`);
  }
}

if (mode === 'check' && failed) {
  console.error('Run: pnpm generate:ddl');
  process.exit(1);
}
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.error('Usage: node scripts/property-ddl.mjs --write | --check | --self-test');
  process.exit(2);
}
