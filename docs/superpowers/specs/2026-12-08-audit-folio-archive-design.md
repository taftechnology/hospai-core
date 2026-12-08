# Audit log and folio history archive to R2 (scaling G3b)

**Date:** 2026-12-08
**Status:** Accepted. Retention and the hot window are owner decisions (§2). Not built. The owner answered Q1, Q3, Q5 and Q6 on 2026-12-08 (all as the defaults); Q2 and Q4 use their defaults (§13).
**Audit:** [2026-12-02 scaling audit](../../audit/2026-12-02-scaling-audit.md) G3 ("Needs a spec (G3b): audit log and old folio history are legal and accounting records. Their retention and archival to R2 is a product and compliance decision — how long, in what format, and how purge certificates cover the archive.").
**Sources:** `ARCHITECTURE.md` §4.1 (sizing, "Archival rule (planned)"); [audit log](./2026-08-07-audit-log-design.md) §2.3 (no guest PII in audit JSON), §2.4 ("never silently pruned"; a named owner purges under a stated policy); [event log R2](./2026-08-12-event-log-r2-design.md) (bucket, tenant prefixes, prefix delete, strong list consistency); [purge workflow](./2026-08-12-purge-workflow-design.md) (stores, certificate statuses, VERIFY); [folio money operations](./2026-08-12-folio-money-operations-design.md) (close, explicit reopen, transfers within a stay); [multi-currency folio](./2026-08-13-multi-currency-folio-design.md) (chargeback needs reopen); [city ledger AR](./2026-08-15-city-ledger-ar-design.md) (receivable on COMPANY close, oldest-first allocation); [reports B](./2026-11-20-reports-b-cashier-financial-design.md); [accounting journal](./2026-11-22-accounting-export-a-journal-design.md) (stored per date); [manager report](./2026-11-20-manager-report-design.md) (stored per date); [log retention](./2026-11-22-alerts-paging-log-retention-design.md) (365-day log bucket, separate); [restore drill](./2026-11-25-property-restore-drill-design.md) (PITR, 30 days); `packages/do-runtime/src/retention.ts` and `apps/pms-core/test/retention.spec.ts` (the G3 sweep pattern); `packages/do-runtime/src/property-migrations.ts`; `apps/pms-core/src/cashier-report.ts` (`sumLedgerBefore`), `audit-report.ts`, `manager-report.ts`, `accounting-journal.ts`, `event-log.ts`, `purge-workflow.ts`; `packages/contracts/src/guest-pii-property-columns.ts`.

## 1. Problem

`audit_log` and the folio tables grow for the life of a hotel. G3 swept idempotency and acked outbox rows; these two were left because they are legal and accounting records. The DO SQLite limit is 10 GB. `ARCHITECTURE.md` §4.1 calls the growth "low hundreds of MB/year"; the audit estimated 0.7–2 GB a year before the G3 sweep. Neither number is measured (§9).

Every money row is read today by some report, and several live paths can still touch an old stay. So archival has three jobs: move only rows nothing live needs, keep every report for an open range exactly as it is, and keep the archive under the same deletion and erasure rules as the hot rows.

## 2. Owner decisions (2026-12-08, locked)

| Decision | Value | Why |
|---|---|---|
| Retention | **8 years** | India's Companies Act 2013 s.128(5) keeps books of account for 8 financial years. GST (CGST Act s.36) keeps records for 72 months from the due date of the annual return. 8 years covers both. |
| Hot window | **13 months** in the hotel's PropertyDO | A full year plus a month for year-end reporting. |
| Older rows | Move to an R2 archive | Deleted at 8 years (§7.1), or earlier on org purge (§7.2). |
| Resources | No new Cloudflare resource unless unavoidable | §4.1: the existing event-log bucket holds the archive. **No new bucket is needed.** |

## 3. What is archivable (decision 1)

### 3.1 Two streams

- **Stay stream.** The unit is one reservation: all its folio rows and all its audit rows move together, or none do. A stay is never half archived. Every folio invariant (transfer once, split, tax children, refund pairing, AR delta on reopen) is a rule inside one stay (transfers are windows on the same stay; cross-reservation transfer is rejected). Moving whole stays keeps every one of them checkable on the rows that remain.
- **Loose audit stream.** Audit rows with no `reservation_id` (shifts, config, rates, rooms, night-audit runs). Also audit rows written later for a stay that is already archived.

### 3.2 Tables

| Table | Archived | Deleted from the DO after verify | Notes |
|---|---|---|---|
| `folio_line` | yes | yes | All lines of the stay, tax children included |
| `payment` | yes | yes | |
| `payment_event` | yes, rows with a `payment_id` of the stay | yes | Rows with no `payment_id` stay hot |
| `payment_dispute` | yes | yes | |
| `folio_hold`, `folio_hold_event` | yes | yes | |
| `audit_log` | yes | yes | Stay rows in the stay stream; others in the loose stream |
| `folio_window` | copy | **no** | Stays hot as a stub (2–3 rows per stay). It is the FK parent, the folio screen lists it for an archived stay, and `invoice` and `city_ledger_entry` point at it |
| `reservation` | copy | **no** | Stays hot. Dates, status and `guest_ref` make the archive self-describing |

These stay hot and are not archived in Phase 1: `city_ledger_entry` and `city_ledger_account` (live AR, aging and statements read them; one charge per COMPANY close plus payments), `invoice` (one row per window; numbering reads it), `night_audit_run`, `night_audit_report`, `night_audit_check_result`, `night_audit_day_stats`, `night_audit_journal_line`, `night_audit_journal_day` (one small set per day; the Manager Report and the journal read them for any closed date), `provisional_exception`, `form_c_record`, and every non-folio table. §9 measures them; §12 keeps them out of scope.

### 3.3 Age test

All dates are the hotel's business dates.

- `horizonDate` = the first day of the month that is 13 months before the first day of the current business month. On business date 2027-02-10 it is 2026-01-01. On 2027-05-01 it is 2026-04-01, so the whole Indian financial year 2026-27 is still hot. The hot window is always at least 13 full months.
- `horizonMs` = `zonedMidnightMs(horizonDate, timeZone)` (the existing two-pass helper; AGENTS.md §2 wall-clock rule). Instants are compared with it, never with `Date.UTC`.
- A stay is **old** when every one of these is before the horizon: `departure_date`, `checked_out_business_date`, every line's `business_date` and `created_at`, every payment's `updated_at`, every window's `closed_at`, every hold's `placed_at`/`ended_at` and hold event `at`, every dispute's `opened_at`, and every audit row's `at` for the stay.
- A loose audit row is old when `at < horizonMs`.
- The **month** of a stay batch is the month of the stay's latest date above. The month of a loose audit row is the local date of its `at`. A refund three months after departure moves the whole stay to the refund's month, so §7.1 never deletes a row before its own year expires.

### 3.4 Stay eligibility

A stay is sealed only when it is old and all of these hold:

| # | Rule | If it fails |
|---|---|---|
| E1 | Status is `checked_out`, `cancelled`, `no_show` or `inquiry` | Not yet |
| E2 | Every `folio_window` of the stay is `CLOSED` (a stay with no windows passes) | Not yet |
| E3 | For each window: sum of `ledger_amount_minor` of its lines minus its non-payment `city_ledger_entry` amounts is **0** | Skipped, logged `archive.stay_skipped` reason `unbalanced_window` |
| E4 | Each COMPANY window that owes a receivable has its `charge` entry, and that entry's open amount under the oldest-first allocation is **0** | Not yet |
| E5 | No payment is `pending`, `authorized` or `unknown`; none has `balance_at_risk = 1` | Not yet |
| E6 | No `payment_dispute` is `open` | Not yet |
| E7 | No `folio_hold` is `ACTIVE` | Not yet |
| E8 | No unresolved `provisional_exception` for the reservation | Not yet |
| E9 | No line outside the stay names a line of the stay (`split_of`, `tax_of`), and no dispute outside it names its lines | Skipped, logged reason `cross_stay_reference` |

E4 uses the allocation in `buildAgingBucketsSync`. The build extracts it into one helper that returns the open amount per entry, used by both aging and E4. There must not be a second allocator.

So an open folio, a reopenable folio with money still moving, an AR-linked folio with an unpaid receivable, a stay with a live payment hold, and anything with a live exception is never archived. Night-audit state is never archived (§3.2). A skipped stay does not stop the batch: each stay is checked on its own (AGENTS.md §2 hotel-wide loops).

### 3.5 Loose audit rows

A loose audit row is archived when it is old, its `reservation_id` is null or names an archived stay, and it is not the audit trail of an unresolved `provisional_exception` (the exception detail screen and the 50-note cap read those rows live). Rows whose `reservation_id` names a stay that is not archived belong to the stay stream; the loose walk passes over them.

### 3.6 A sealed stay cannot change

New columns on `reservation`: `archive_state` (`NULL`, `'sealed'`, `'archived'`) and `archive_batch_id`. When `archive_state` is set, every write to the stay returns **422 `stay_archived`** (a new code in `commandErrorHttpStatus`, next to `window_closed`). The check sits in:

- `insertFolioLineSync` (backstop for every line write: add item, transfer, split, discount, refund, chargeback, FX adjustment, night audit);
- the shared reopen writer (covers `folio.reopen_window` and `reservations.undo_check_out`);
- payment state changes (`folio.refund`, `folio.record_chargeback`, `folio.void`, capture);
- `invoice.generate` and `invoice.void` (they read the lines);
- reservation commands that change a terminal stay.

Most of these already fail on a closed window. Reopen is the real hole: today any closed window can be reopened at any age. An archived stay is the one closed stay that cannot.

### 3.7 Reports stay equal: the carry-forward

The trial balance opening is the sum of every folio line dated before `from`, less city-ledger receivables before `from` (`buildTrialBalance`). Receivables stay hot, so deleting the lines of a COMPANY window would leave its receivable behind and move the opening.

- `__meta.archive_ledger_total_minor` (the house `__meta` pattern in `property_config`) holds the sum of `ledger_amount_minor` of every archived line. It is written in the same transaction that deletes them.
- `sumLedgerBefore(deps, before)` without `by` adds it. Every accepted `before` is on or after `archivedBefore` (§6.1), and every archived line is dated before that, so it always belongs in the sum.
- The per-window form (`by`) needs nothing: E3 makes each archived window net to zero after its receivables, and windows are read from the lines.
- `__meta.archived_before` is the largest `horizonDate` of any batch that deleted rows. It only moves forward. It is the date readers refuse before (§6.1). A hotel with nothing archived has none and refuses nothing.

## 4. Format and key layout (decision 2)

### 4.1 Bucket

The archive is a new prefix in the existing `EVENT_LOG_R2` bucket (`hospai-event-log`, `hospai-event-log-staging`). Invoices, reports and city-ledger statements already share it under their own prefixes. No new bucket, binding, lifecycle rule or account resource. Location is the bucket's existing Asia-Pacific hint (R2 has no India jurisdiction, as the log spec notes).

### 4.2 Keys

```
archive/property/{propertyId}/{YYYY-MM}/{batchId}/{table}.ndjson.gz
archive/property/{propertyId}/{YYYY-MM}/{batchId}/manifest.json
```

- New helpers in `event-log.ts`: `archivePrefixForProperty(propertyId)`, `archiveMonthPrefix(propertyId, month)`, `archiveObjectKey(propertyId, month, batchId, name)`. The prefix is disjoint from `events/`, `reports/property/`, `invoices/` and `city-ledger-statements/`.
- `propertyId` is the DO's own (`getPropertyIdSync`), never an input.
- `batchId` is a UUID chosen at seal and stored in the batch row. A retry of the same batch writes the same key. A batch sealed again after a point-in-time restore gets a new UUID, so it can never overwrite an object written before the restore (§5.4).
- The month level is what the 8-year expiry deletes (§7.1). Like the event log, the layout is a one-way door.

### 4.3 Objects

- One object per table per batch: gzip (`CompressionStream('gzip')`) of NDJSON, one row per line.
- A row is a JSON object of the table's columns in `PRAGMA table_info` order, minus the excluded columns (§7.3). Integers stay JSON numbers (minor units are well inside 2^53). Rows are ordered by primary key (`folio_line_id`, `payment_id`, `event_id`, `dispute_id`, `hold_id`, `seq`). The same rows always give the same bytes.
- Stay batches also carry `reservation.ndjson.gz` and `folio_window.ndjson.gz` (copies; §3.2). A COMPANY window copy carries `city_ledger_account_id`, resolved from its charge entry, in place of `billed_party`.
- Caps per batch: 50 stays, 5,000 rows, 4 MiB of NDJSON, whichever comes first. One month per batch.
- R2 `put` passes the SHA-256 of the gzip bytes, so R2 rejects a damaged upload. `customMetadata` holds `batchId`, `rows` and the NDJSON SHA-256. Storage class Standard.

### 4.4 Manifest

Written last, after every table object is written. A batch folder without a manifest is incomplete and is overwritten by the retry.

```json
{
  "format": "hospai.archive",
  "formatVersion": 1,
  "propertyId": "…",
  "batchId": "…",
  "kind": "stay",
  "month": "2026-01",
  "horizonDate": "2026-02-01",
  "propertySchemaVersion": 61,
  "ledgerCurrency": "INR",
  "createdAt": 0,
  "reservationIds": ["…"],
  "ledgerTotalMinor": 0,
  "excludedColumns": ["folio_window.billed_party"],
  "redactedJsonKeys": ["billedParty"],
  "tables": [
    { "table": "folio_line", "key": "folio_line_id", "columns": ["…"], "rows": 0,
      "ndjsonSha256": "…", "ndjsonBytes": 0, "gzipBytes": 0, "r2Key": "…" }
  ]
}
```

`key` names the column a reader deduplicates on (§5.3). `kind` is `stay` or `audit`.

## 5. Order of operations and idempotency (decision 3)

### 5.1 Schedule: the G3 pattern, not a new scheduler

- A new `archive` entry in the existing `alarm_schedule` / `AlarmScheduler`, created by `ensureArchiveScheduleIfAbsent()` exactly like `ensureRetentionScheduleIfAbsent()`.
- It reuses the G3 constants: daily (`RETENTION_SWEEP_INTERVAL_MS`). It re-arms after `RETENTION_BACKLOG_DELAY_MS` (60 s) only if the run made progress, so a batch that cannot move cannot loop every minute.
- Candidate walks use G3's bounded windows: 500 rows per window, at most 20 windows per run, stopping at the first window with nothing old.
- It runs in the background lane: if `lanes.admitBackground()` refuses, it does nothing and re-arms at 60 s. The front desk always wins.
- It does nothing on an unprovisioned DO (no `propertyId`, which includes a wiped one) and does nothing without `EVENT_LOG_R2` (logged once a day). **No hot row is ever deleted without a verified object.**
- The night-audit step named `ARCHIVE` is unchanged: it still writes the report manifest. The audit-log spec §2.4 named that step as the future owner of audit purge; this spec moves the ownership to the `archive` alarm, so night audit never waits on R2 and never halts for archival. `NIGHT_AUDIT_STEPS` does not change.

### 5.2 Batch states

`sealed → written → verified → deleted`, then `expired` after 8 years. At most one batch per stream is in flight. A run first moves the in-flight batch on, and seals a new one only when none is in flight.

1. **Seal** (one `transactionSync`, no `await`). Pick the stays (or loose rows), check §3.4 per stay, and write: `reservation.archive_state = 'sealed'` and `archive_batch_id`; the batch row (UUID, kind, month, `horizonDate`, per-table row counts, `audit_max_seq` for stay batches); for a loose batch, one `archive_batch_key` row per audit `seq`. From here the rows cannot change (§3.6). Audit rows are append-only, and a stay batch takes only rows with `seq ≤ audit_max_seq`.
2. **Write** (async). Read the batch's rows (sync), serialize, gzip, `put` each table object, then the manifest. Then mark `written` with each object's SHA-256 (sync).
3. **Verify** (async, same run). `get` every object and the manifest back, gunzip, hash, count rows, and compare with the batch row. If they match, mark `verified` (sync). If not, the batch stays `written`, `verify_failures` goes up, `archive.verify_failed` is logged, and the next run writes and verifies again.
4. **Delete** (the next run, at least 60 s later). `head` every object and the manifest, and check size and the stored SHA-256. Then one `transactionSync`:
   - delete rows child-first, one statement per table (`payment_dispute`, `payment_event`, `folio_line`, `payment`, `folio_hold_event`, `folio_hold`, `audit_log`). FKs are checked at the end of each statement, so tax children and parents go in the same statement;
   - check each table's deleted count against the manifest, and throw on a mismatch (the transaction rolls back; `archive.delete_mismatch` is logged);
   - set `archive_state = 'archived'`, add the batch's line total to `__meta.archive_ledger_total_minor`, raise `__meta.archived_before`, mark the batch `deleted`, and drop its `archive_batch_key` rows.

The `archive_batch` row stays forever: it is the hot index of what went where (about 500 small rows a year). The archiver writes no `audit_log` row. It is not a command, and the batch row is its record.

### 5.3 Crash at each point

| Crash after | State on the next run | Result |
|---|---|---|
| Seal | `sealed`, no or partial objects | Rewrites the same keys with the same bytes |
| A table `put`, before the manifest | `sealed`, folder without manifest | Same as above |
| Manifest, before `written` | `sealed`, full folder | Rewrites identical bytes, then verifies |
| `verified`, before delete | `verified` | Delete step `head`s and deletes |
| Inside the delete transaction | Rolled back to `verified` | Delete runs again |
| Object missing or changed at delete | `head` fails | Back to `sealed`; rewrite and verify; rows stay |

Rows are never lost: they leave the DO only in the same transaction that records a verified object. Within one batch they cannot be duplicated, because a key in an in-flight batch is never selected again and a deleted row cannot be selected. If a row ever appears in two objects (a bug, or §5.4), readers deduplicate on the manifest's `key`.

### 5.4 Point-in-time restore

The restore drill rewinds one PropertyDO up to 30 days.

- Rewound to before a deletion: the rows come back hot while their object still exists. The archiver archives them again under a **new** batch UUID. That is a duplicate across two objects, which readers deduplicate on `key`, and no object is overwritten.
- Rewound to between seal and delete: the batch carries on.
- Rewound past an expiry (§7.1): the batch rows read `deleted` again, and the next expiry pass deletes an already-empty prefix.

The drill's runbook adds one line: "R2 archive objects are not rewound".

### 5.5 Schema v61 (`accounting_archive`)

- `ALTER TABLE reservation ADD COLUMN archive_state TEXT CHECK (archive_state IS NULL OR archive_state IN ('sealed','archived'))`, `ADD COLUMN archive_batch_id TEXT`.
- `CREATE INDEX reservation_archive_candidate ON reservation (departure_date) WHERE archive_state IS NULL`. The candidate walk seeks it; archived stays drop out of the index, so the walk never re-reads history.
- `archive_batch` (`batch_id TEXT PRIMARY KEY`, `kind`, `month`, `horizon_date`, `status`, `audit_max_seq`, `row_counts_json`, `sha256_json`, `ledger_total_minor`, `verify_failures`, `sealed_at`, `written_at`, `verified_at`, `deleted_at`, `expired_at`), with a status-forward trigger like `org_status_transition`.
- `archive_batch_key` (`batch_id`, `seq`, primary key both).
- Migration file `migrations/do-property/0061_accounting_archive.sql`; `PROPERTY_SCHEMA_HEAD` 60 → 61; both new tables join `PROPERTY_PURGE_INVENTORY_TABLES` and `countPropertyInventoryRows`.

## 6. Readers (decision 4)

### 6.1 The rule: out of range, with a clear message

Phase 1 has **no in-product reader of the archive**. A read that would need archived rows is refused with the date it starts at. Nothing on screen offers archived data that pms-core cannot serve (AGENTS.md §4). Ranges on or after `archivedBefore` are complete (§3.7), so the hot store alone answers them exactly.

- Report runs (the report runner, one check): when a definition reads archived tables and `from` (or `date`) is before `archivedBefore`, or its `reservationId` names an archived stay, return `422 { ok: false, error: 'limit_exceeded', limit: 'archived', archivedBefore }`. This is the existing `limit_exceeded` shape (like `limit: 'span'`), not a new code. Definitions get a `readsArchive` flag: every `cashier_financial` and `night_audit` report, and the front-office reports that read payments or lines. A test lists them.
- `get_audit_log`: `fromAt` before the `archivedBefore` instant gets the same 422. Without `fromAt` it returns hot rows as today, and the body gains `archivedBefore` so the screen can say "Entries before 1 January 2026 are in the archive."
- Folio read of an archived stay: 200 with the windows (hot stubs), no lines, and `archived: { month, archivedAt }`. The SPA shows an `EmptyState`: "This folio was archived on {date}. Its records are kept for 8 years." Write controls are disabled with that reason.
- SPA: the report form shows an `Alert` built by `classifiedUserMessage` ("Records before {date} are archived and cannot be reported here"). No date-picker change.

### 6.2 Every reader of the archived tables

| Reader | Range it asks | After archival |
|---|---|---|
| `cashier-report.ts` (summary, audit, corrections, deposits, detailed folio, open-folio register, tax, trial balances) | `from`/`to` up to 31 days; a date; a reservation | Refused before `archivedBefore`; equal on or after it (carry-forward, §3.7) |
| `audit-report.ts` (night-audit group) | A closed date; `audit_log` rows of `night_audit.run`; `folio_line` of that date | Refused before `archivedBefore` |
| `manager-report.ts` `readDayExtras` | Counts `reservations.cancel` audit rows for the day being closed | Runs at night audit on today's rows only; unaffected. The report itself reads `night_audit_day_stats` (hot) |
| `accounting-journal.ts` | Stored journal rows per date; `folio_window` join for advances of open stays | Unaffected (stored rows; open stays are never archived) |
| `front-office-report.ts` | `folio_window` existence for COMPANY | Unaffected (`folio_window` stays hot) |
| `get_audit_log` | `actor`, `shiftId`, `reservationId`, `fromAt`/`toAt`, newest 100–500 | §6.1 |
| Exception detail and note cap (`provisional_exception` audit rows) | One exception | Unresolved exceptions are never archived (§3.5); a resolved one shows its row with "history archived" |
| `readStayCheckInInstantSync` (Form C fallback) | One in-house stay | Live stays are never archived |
| City ledger list, aging, statements | `city_ledger_entry` | Unaffected (hot) |
| Night-audit checks (`open_folio_*`, deposits, Form C) | Open folios and live stays | Unaffected |
| Copilot read tools, guest stay history | A reservation | Show the stay with "folio archived", no balance |

The build greps every `FROM`/`JOIN` on the archived tables (today: 65 `folio_line`, 16 `payment`, 5 `audit_log` sites in `property-do.ts`, plus the report modules) and classifies each one as date-bounded (refuse), stay-bounded (archived marker) or live-only (unaffected). The classification goes in the plan.

### 6.3 Getting archived records in Phase 1

For a tax inspection or an audit, the platform operator fetches the month's objects with `wrangler r2 object get` and checks them against the manifest with a small local script (`scripts/archive-read.mjs`: verify SHA-256, gunzip, write CSV per table). This is a runbook, not a product route. The first hotel crosses 13 months no earlier than late 2027, so self-serve export can wait (§13 Q4).

## 7. Deletion and erasure (decision 5)

### 7.1 Eight years

- A month is deleted on the first archive run after **8 years from the end of the Indian financial year that contains it** (1 April to 31 March; constant `ARCHIVE_FY_START_MONTH = 4`). This is independent of the Manager Report's display setting: a presentation key must not drive legal deletion.
- Example: 2026-05 and 2027-02 are both in FY 2026-27, which ends 2027-03-31. Both are deleted after 2035-03-31.
- Check against the law. Companies Act s.128(5): in FY 2034-35 the 8 preceding years run from 2026-27, so FY 2026-27 must exist until 2035-03-31. GST s.36: the FY 2026-27 annual return is due 2027-12-31, plus 72 months is 2033-12-31. The later date wins: 2035-03-31.
- How: once a day the archive run lists `archive/property/{id}/` with `delimiter: '/'`. For each expired month prefix it calls `deleteEventLogPrefix`, then `assertEventLogPrefixEmpty`, then marks that month's batch rows `expired`. It never touches hot rows and never lists another property's prefix.
- No R2 lifecycle rule. A lifecycle rule counts from upload: the first run on a hotel with years of history would upload old rows late and keep them too long, and a bucket-wide rule would also hit event-log objects.
- Hot rows of a stay that never became eligible (an open folio) are not expired here. Night-audit checks already flag them.

### 7.2 Org purge

- `allPurgeR2Prefixes` adds `archivePrefixForProperty(propertyId)` for every hotel. The existing `purge-r2` step deletes it, and VERIFY lists it with the other prefixes (any key left → HALT `verify_r2_residue`).
- The certificate names the archive as its own store, **`r2_accounting_archive`**, added to `PURGE_STORE_NAMES` and `initialStores`: `skipped, no_r2_binding` without the binding, else `pending`. The org step counts the archive prefix's deletions separately from the event log: `reached, deleted: n`, or `skipped, none` when n = 0 (the `r2_guest_documents` pattern). `check:purge` and `purge-certificate-stores.spec.ts` gain the entry.
- Purge wipes the PropertyDO first, which deletes its alarms, and the archiver does nothing without a `propertyId`. A `put` already in flight could still land after `purge-r2`. VERIFY then halts with `verify_r2_residue`, and a re-run deletes it. False halt over false certify, as the event-log spec says.
- Purge ends retention early. That is the owner's decision (§2), and it is why this spec does not use an R2 bucket lock (§12).

### 7.3 Guest erasure: the archive holds references only

- The archive never contains a column listed in `PROPERTY_GUEST_PII_COLUMNS` (today `billed_party`). The serializer takes `PRAGMA table_info` minus that list, and the manifest records what it dropped.
- JSON keys that carry those columns are removed from `audit_log.before_json`/`after_json` and from `folio_hold_event` JSON. Today that is `billedParty`, which `folio.open_window` copies into `after_json` (`property-do.ts`, the `appendAuditLogSync` call in `tryOpenFolioWindow`). A map `ARCHIVE_REDACTED_JSON_KEYS` is keyed by column. A test fails if any `PROPERTY_GUEST_PII_COLUMNS` entry has no map entry, so a new PII column cannot reach the archive by omission.
- Everything else in the archived rows is a reference by contract: `guest_ref`, reservation and payment ids, amounts (audit-log spec §2.3). So the archive is covered by the same key shredding as the event log. After erasure the references resolve to nothing.
- The guest certificate gets `r2_accounting_archive: retained, reason: pii_by_reference_accounting_archive` (no `deleted`), next to the existing `r2: retained`.
- Found while writing this spec (existing gap, not caused by it): guest erasure clears `folio_window.billed_party` but not the `billedParty` copy in hot `audit_log.after_json`. The COMPANY window id also embeds a slug of the billed party (`{reservationId}:COMPANY:{slug}`), in the hot store, the event log and invoices alike. The archive strips the JSON copy. The slug inside ids is the same in every store and is §13 Q6.

## 8. Tests to write first (decision 6)

Characterization first: capture today's outputs, then archive, then compare. Dates come from `test/date-helpers.ts`. No `it.only` or `it.skip`, and no `check:*` gate is relaxed.

1. **Fail first: reports stay equal.** Reuse the `cashier-report-bounded` fixtures (274 outputs × Kolkata, Los Angeles, UTC) with the history moved more than 13 months back. Archive. Every report for a range on or after `archivedBefore` is deep-equal to the capture. Without the carry-forward, the trial balance opening differs by the archived COMPANY receivables. Extend `ledger-sum-before.spec.ts`: `sumLedgerBefore` with the carry-forward equals the full-ledger sum taken before archival.
2. **Eligibility.** One test per rule E1–E9 (§3.4): the stay stays hot and unsealed. Include a COMPANY window with a non-zero receivable that is partly paid (AGENTS.md §5 city ledger rule), then paid in full, which seals it.
3. **Sealed stays refuse writes.** Reopen, undo checkout, refund, chargeback, void, invoice generate and void, add item, each on a sealed and on an archived stay: 422 `stay_archived`, no line, no audit row, no outbox row.
4. **Crash matrix.** A test helper `setArchiveFailureForTest(stage)` (unsafe-local only) fails after seal, after a table put, after the manifest, after verify, and inside the delete transaction. After recovery runs: hot rows plus archived rows, deduplicated on `key`, equal the original set; no row is in two batches; no hot row was deleted while its object was missing.
5. **Tamper and loss.** Replace an object with other bytes, or delete it, between verify and delete: the rows stay, the batch returns to `sealed`, and the next runs rewrite and delete.
6. **Determinism.** Two writes of the same sealed batch produce byte-identical objects.
7. **PII.** Archived objects contain no `billed_party` column and no `billedParty` key. The ratchet test on `PROPERTY_GUEST_PII_COLUMNS` passes.
8. **Org purge.** The archive prefix is deleted and verified. The certificate shows `r2_accounting_archive: reached` with the count. A leftover key halts with `verify_r2_residue`. **Guest erasure:** the certificate shows `retained` with the reason.
9. **Expiry.** Month 2026-05 survives business date 2035-03-31 and is gone on 2035-04-01; its batch rows read `expired`; hot rows are untouched. Two properties in the same org: expiring hotel A never lists or deletes hotel B's prefix.
10. **Readers.** A report from before `archivedBefore` → 422 `limit_exceeded`, `limit: 'archived'`. The same for `get_audit_log` with `fromAt`. A folio read of an archived stay returns the marker. A property with nothing archived refuses nothing.
11. **Schedule.** Re-arm after 60 s only on progress, else daily. A lane refusal re-arms without work. Without R2 it never deletes. An unprovisioned DO does nothing.
12. **Query plans** (like `retention.sqlite.test.ts`). The candidate walk is `SEARCH … USING INDEX reservation_archive_candidate`; the loose walk seeks by `seq`; stay rows are read through `folio_line_reservation_idx`, `payment_reservation_idx` and `audit_log_reservation_idx`. No `SCAN` of `folio_line` or `audit_log`.
13. **Restore** (the `PitrPort` fake). After a rewind to before a deletion, the rows are archived under a new batch id and no existing key is overwritten.

## 9. Measurement (replaces the §4.1 estimate)

A G-test, `apps/pms-core/test/archive-sizing.spec.ts`:

- A synthetic 200-room hotel at the §4.1 profile (about 30,000 reservations a year), driven through the real commands: book, check in, night-audit room charges with GST tax children, payments in all three tenders, checkout, about 10% COMPANY windows with receivables, cancellations and no-shows.
- Run three months. After each month record `ctx.storage.sql.databaseSize`, and per table the row count and `SUM(length(...))` of its columns. Check that growth is linear across the three points and extrapolate to 12 months.
- Then run the archiver over a 14-month history (the first month made old with `addCalendarDays`) and record rows per batch, CPU time per batch, NDJSON and gzip bytes, and the database size after deletion: the hot steady state at 13 months.
- The implementing commit replaces the §4.1 "Sizing" paragraph and the "Archival rule (planned)" paragraph with these numbers and a pointer to this spec. It also writes the numbers into the audit's G3 status.

## 10. Documents and pins in the implementing commit

- `PROPERTY_SCHEMA_HEAD` **60 → 61** (`packages/do-runtime` migrate tests).
- `COMMAND_CATALOG` (163), `V1_HTTP_ROUTE_AUDIT` (262), `AUDIT_WRITER_COMMAND_IDS` (117), `ORG_SCHEMA_HEAD` (16), `NIGHT_AUDIT_STEPS` and `NIGHT_AUDIT_CHECK_IDS`: **unchanged**. No command, no route, no OrgDO change.
- `PURGE_STORE_NAMES` + `r2_accounting_archive`. `commandErrorHttpStatus` + `stay_archived` → 422. Still 17 `check:*` scripts.
- `AGENTS.md` pins table: schema head 61.
- `ARCHITECTURE.md` §4.1 (§9 above).
- [Audit log](./2026-08-07-audit-log-design.md) §2.4 and §5 item 2: a pointer that the archive owner is this spec's `archive` alarm, not the night-audit `ARCHIVE` step. [Purge workflow](./2026-08-12-purge-workflow-design.md) §1.1 store table and [event log](./2026-08-12-event-log-r2-design.md) §5.6: the new prefix and store. Bidirectional pointers, as the purge spec asks.
- `docs/audit/2026-12-02-scaling-audit.md` G3: status with the measured numbers.
- `readOpsHealth` gains `archive: { lastDeletedAt, inFlightSince, skippedStays, verifyFailures }` (counts and timestamps only). Paging on it is not in Phase 1: a stuck archive only means rows stay hot.

## 11. Feature checklist (AGENTS.md §6)

- [x] Tenant: no route. The R2 key uses the DO's own `propertyId`; expiry lists only that property's prefix (test 9).
- [x] Authz: no route, so no permission or entitlement. It runs as a legal-duty background alarm like G3 retention. The kill switch does not apply (it gates routes and org lifecycle, not storage housekeeping). Org purge still deletes the archive.
- [x] Catalog / routes / audit list: unchanged. The archiver is an alarm, not a command, so there is no lane to declare; it uses `admitBackground()`.
- [x] Idempotency: no HTTP key. The batch UUID is the key for R2 writes; the same batch always writes the same bytes to the same key (§5.3).
- [x] Arrays capped: batch caps in §4.3. No HTTP input.
- [x] `resolvePropertyContext`: unchanged on the report, folio and audit-log routes that gain the refusal.
- [x] Money: integers only. The carry-forward is a sum of `ledger_amount_minor`; no ratio, no `allocate` needed. City-ledger invariants: receivables stay hot; E3 and E4 keep a window with an open receivable hot; reopen of an archived stay is refused instead of skipping its AR delta.
- [x] Inventory: not touched. `availability_day` is not archived.
- [x] Errors: existing `limit_exceeded` with `limit: 'archived'`; one new code `stay_archived` → 422 in the one table; `{ ok: false, error }`.
- [x] SPA: no new query key. Report and folio screens show `Alert` / `EmptyState` with `classifiedUserMessage`; write controls disabled with a reason.
- [x] Tests: §8, fail-first on report equality. OrgDO PII is not listed here, so no two-property PII case applies; expiry has a two-property case anyway.
- [x] Pins: §10.
- [x] Settings: none. Retention is an owner decision, not a hotel setting.
- [x] Existing specs searched: the event-log prefix and purge patterns are reused; no second scheduler (G3 alarm pattern); no second allocator (aging); night-audit `ARCHIVE` unchanged.

## 12. Not in scope (decision 7)

- Iceberg, R2 Data Catalog, R2 SQL or any warehouse; cross-property or org-wide search of the archive; the head-office view over archived months.
- Any in-product read, export or rehydration ("un-archive") of an archived stay.
- Archiving `reservation`, `availability_day`, `rate_day`, `reservation_rate_night`, housekeeping and room-status history, night-audit snapshots, `city_ledger_entry`, `invoice`, `form_c_record`, `provisional_exception`, or anything in OrgDO. §9 measures them first; a later spec only if they matter.
- An R2 bucket lock (WORM). It would block the early deletion on org purge that §2 requires.
- A retention table per jurisdiction. Phase 1 applies the Indian rule to every hotel (§13 Q2).
- Fixing the hot-store `billedParty` copy in `audit_log` (§7.3): a separate change (§13 Q6).
- R2 Infrequent Access storage. The volume is small; revisit when the archive passes 1 TB.
- Any change to the night-audit `ARCHIVE` step, the event log, or the 365-day log bucket.

## 13. Owner questions

Answered 2026-12-08: Q1, Q3, Q5 and Q6, each as its default below. Q2 and Q4 were not asked; the build uses their defaults until the owner says otherwise.

- **Q1. What do the 8 years count from?** **Decided: default.** Default: 8 years after the end of the Indian financial year the row belongs to (§7.1). Both laws count from a year end, so this is the shortest rule that satisfies both. Alternative: 8 years after the row's month. That is simpler, but it deletes up to 11 months too early under the Companies Act.
- **Q2. Hotels outside India.** Default: the same FY-end-plus-8-years rule for every hotel until a second country's rule is decided. It keeps records at least as long as most regimes (Canada's CRA asks for 6 years). The cost is keeping some data longer than a non-Indian hotel needs.
- **Q3. Money events on an archived stay.** **Decided: default.** Card chargebacks can arrive up to about 540 days after payment. GST credit notes can be issued until 30 November after the financial year ends, which for an April stay is about 19 months. With a 13-month hot window both can reach an archived stay. Default: refuse with `stay_archived` and record the correction in the current period outside the archived folio. Alternative: keep a stay hot until the later of 13 months and the GST credit-note deadline of its invoice's year, which makes the hot window up to about 20 months for some stays.
- **Q4. Self-serve access to archived months.** Default: operator runbook only (§6.3) until a hotel has asked for it. No hotel crosses 13 months before late 2027.
- **Q5. Hand-over before org purge.** **Decided: default.** Purge deletes the archive before 8 years. Default: on request during the 30-day closing window, the operator hands the hotel its archive objects with the manifest and the read script. The hotel then holds its own legal copy. A product export is later.
- **Q6. Billed-party names in ids and in the hot audit log** (found while writing, §7.3). **Decided: default.** Default: a separate small fix that writes the city-ledger account id instead of `billedParty` in new audit rows and clears existing copies during guest erasure. Keep the slug in COMPANY window ids as a company identifier, not a person's name. The data-protection advisor confirms that last point.
