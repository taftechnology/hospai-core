# Scaling audit — growth in hotels, orgs, and history

**Date:** 2026-12-02
**HEAD:** `fc9a5d2` (`main`)
**Question:** does the platform hold up as the number of hotels grows, as one org (chain) grows, and as each hotel's own history grows?
**Method:** code reading across `apps/pms-core`, `packages/do-runtime`, `packages/tenant-router`, and the staging deploy logs, checked against Cloudflare's published limits (D1, Durable Objects, Workers). **Nothing was load-tested.** Every "breaks at" figure below is an estimate and is labelled as one. Line numbers are as of `fc9a5d2`; re-read the site before editing.

**Verdict.** One PropertyDO per hotel and one OrgDO per org scales out well: a new customer does not slow down an existing one. It is **not** sustainable as written, for four reasons, in this order:

1. **A hotel's own history grows without bound**, and the night audit and cashier reports read all of it. A busy hotel hits this inside its first year.
2. **Every request makes uncached reads against one shared D1** in WNAM. This costs latency from India on day one and caps platform throughput later.
3. **Every hotel in a chain funnels through one OrgDO.**
4. **Platform-wide jobs run in one invocation or all at the same minute.**

Relationship to other documents:

- [`2026-09-04-full-codebase-audit.md`](2026-09-04-full-codebase-audit.md) stays the Track 0 defect contract. This file does not reopen anything in it.
- `ARCHITECTURE.md` §2 limits (lines ~218–240) and the sizing note (lines ~337–347, "low hundreds of MB/year", archival "planned, not implemented") are **too optimistic**; see G3. Correct that note in the change that lands G3, not before.
- `ARCHITECTURE.md` §4.3 already plans a KV projection of permissions and registry. It exists today only for entitlements and kill switches. P1 and O1 below are where that plan becomes due.

---

## How to work this document

Same ground rules as the 2026-09-04 brief, plus:

1. **One item per change-set, in the order of the table below.** The roadmap queue stays serial.
2. **A failing test first.** Each G item gets a spec that seeds a large history (thousands of folio lines, acked outbox rows, idempotency rows) and fails on `fc9a5d2` — on row counts read, on memory, or on `EXPLAIN QUERY PLAN` showing a `SCAN`. That spec is also how the estimates here get replaced by measured numbers.
3. **Migrations update the pins in the same commit** (`PROPERTY_SCHEMA_HEAD`, `ORG_SCHEMA_HEAD`; AGENTS.md "Catalog and schema pins").
4. **Do not change behaviour while fixing scale.** Reports must return the same figures. The night audit must produce the same postings and exceptions.
5. Items marked **needs a spec** have an open product or security call. Write the spec under `docs/superpowers/specs/` before code.

### Order

| # | Item | When | Needs a spec? |
|---|---|---|---|
| 1 | P0 — platform schema routine on every cold isolate | Before the first real hotel | No |
| 2 | G1 — night audit loads the whole ledger, twice | Before the first real hotel | No |
| 3 | G2 — cashier reports load the whole ledger | Before the first real hotel | No |
| 4 | G4 — missing indexes (one PropertyDO + one OrgDO migration) | Before the first real hotel | No |
| 5 | G3 — no retention on idempotency, outbox, audit log | Before the first real hotel (idempotency + outbox); audit log later | Audit-log part: yes |
| 6 | P1 — uncached registry reads per request | Before Indian hotels or chains go live | **Yes** (suspension latency) |
| 7 | P2 — D1 read replication | With P1 | No |
| 8 | O2 — OrgDO has no location hint | Before chains go live | No |
| 9 | J1 — night audit starts at the same minute everywhere | Before ~100 hotels in one time zone | No |
| 10 | O1 — OrgDO on every request (`assertPermission`) | At hundreds of hotels per org | **Yes** (§4.3 projection) |
| 11 | J2 / J3 — health sweep and erasure fan-out | At hundreds of hotels | No |
| 12 | G3b — archive audit log and old folio history to R2 | Before any hotel nears ~5 GB | **Yes** |

---

## P — shared request path

### P0. `ensurePlatformSchema` runs ~140 sequential D1 statements on every cold isolate

**Status: fixed in `779e8c7`.** The routine first checks `d1_migrations` for `PLATFORM_D1_MIGRATION_HEAD` and returns after that one statement when it is there; `check:ddl` fails when the constant is not the newest file in `migrations/d1-platform`. Staging had all 11 files recorded on 2026-12-02. Characterization spec: `apps/pms-core/test/platform-schema-fast-path.spec.ts` (144 statements before, 1 after). Measured on staging (deploy run 47036553739, 2026-12-03, against run 46769894158 the day before): smoke step 1 `POST /v1/orgs` 11.6 s → 1.4 s, step 2 create property 11.7 s → 3.1 s, step 3 room types 9.6 s → 0.4 s, whole smoke 39 s → 11 s. The remaining 3 s on step 2 is the new PropertyDO running its own migrations, which is expected once per hotel.

**Site:** `apps/pms-core/src/registry.ts:24`. Called from 21 places in `registry.ts` (first at `:87`, inside `assertTenantActive`) and from `ops-platform.ts`, `ops-health-sweep.ts`, `ops-copy.ts`, `ops-restore.ts`, `purge-certificate.ts`, `user-org-index.ts`.

The memo `schemaReady` is per isolate. Each new isolate runs 126 `PLATFORM_ALL_STATEMENTS`, two `PRAGMA table_info` checks, 11 purge statements and one `sqlite_master` read, one `await` at a time. At ~50–75 ms per D1 round trip that is **~7–10 s** before the first request in that isolate is answered. This is what made the staging smoke test slow (every step after a deploy lands on fresh isolates), and real users see it after every deploy and whenever Cloudflare starts a new isolate.

The production and staging workflows already run `wrangler d1 migrations apply … --remote` (`staging-deploy.yml:107`, `production-deploy.yml:215`), so the Worker does not need to create the schema at request time.

**Fix.** Stop running DDL on the request path in deployed environments. Keep one cheap readiness check if wanted (a single `SELECT` against a version row), and keep the full routine only for local/test (`HOSPAI_UNSAFE_LOCAL`) where no migration step runs. If any statement in the routine is not covered by a D1 migration file, add the migration first — the `closing_at` duplicate-column error seen locally shows the two paths already overlap.

**Test.** Count D1 statements issued by the first request on a fresh isolate in a staging-shaped env: today ~140, after the fix ≤ 2.

**Not measured:** per-statement latency on staging was inferred from deploy-log gaps, not instrumented.

### P1. Every request makes 2–3 uncached D1 reads — **needs a spec**

`resolveTenant` → `getProperty` (`registry.ts` ~:125) and `getOrg` (~:138) are uncached `SELECT`s against the single platform D1, which has one copy in WNAM with read replication off. Then `requirePermission` (`auth.ts:115`) calls the OrgDO.

- **Latency (estimate):** from India each D1 read crosses the Pacific; ~0.5–0.8 s added to every request. This affects the first Indian hotel, not only scale.
- **Throughput (estimate):** D1 executes one query at a time per database, ~1,000 queries/s at 1 ms each. At 2–3 reads per request that is roughly 300–1,000 hotels busy at the same moment across the whole platform.
- `/me` writes `user_org` on every call (`user-org-index.ts:28`), adding writes to the same single database.

**Fix direction.** Cache `getProperty` / `getOrg` per isolate with a short TTL, or project them to KV per `ARCHITECTURE.md` §4.3. Make the `user_org` upsert conditional (only when the row is missing or stale).

**Spec decision required.** A cache means a suspended or cancelled tenant keeps working until the TTL expires. The spec must pick the TTL (the existing 60 s permission/entitlement cache is the precedent) and say whether kill-switch and purge bypass the cache. Do not ship a cache that lets purge or org cancel lag.

**Status: live on staging 2026-12-08 (`4244ed2`, CI and smoke green).** Decided in [the 2026-12-08 spec](../superpowers/specs/2026-12-08-registry-cache-read-replicas-design.md) (60 s TTL; reads may use the cache, writes read the org row at `current`; purge and org cancel read the primary). Code: `registry-cache.ts`, the tiers in `registry.ts`, the conditional `/me` write in `user-org-index.ts`. Characterization spec: `apps/pms-core/test/registry-cache.spec.ts`. Statement counts with a warm cache: property GET 2 → 0, property write 2 → 1, org GET 1 → 0, org write 1 → 1; `/me` makes no `user_org` write unless the row is missing or older than 24 h. On staging, every desk screen loaded with all `/v1` calls 200; browser-side `/v1` timings were p50 72 ms, p90 119 ms (no before figure was taken, so this is a baseline, not a gain). The cache miss rate is not measured.

### P2. D1 read replication is off

Staging `hospai-platform-staging` reports replication disabled. Enabling it requires every read to go through the Sessions API (`withSession`), or reads stay on the primary. Do this together with P1: the cache removes most reads, replication makes the remainder local.

**Status: live on staging 2026-12-08; replication on for `hospai-platform-staging` only (`read_replication.mode = auto`).** The `current` tier and cache misses read through `withSession('first-unconstrained')` (`platformReadSession` in `registry.ts`), falling back to the plain binding where the runtime has no sessions. The code works whether replication is on or off. Production replication is still off and needs the owner's approval. Replica lag, measured 2026-12-08 with the owner's go-ahead: write probes (a check-in of a reservation that does not exist, so nothing changes) every 250 ms against the staging demo org while `org_staging` was set to `suspended` on the primary. The first probe sent after the primary `UPDATE` returned (+49 ms) already got `403 tenant_suspended`; the last probe before it (−270 ms) got the normal `404`. So a status change reached the write path within the ~1.2 s the `UPDATE` round trip took, below what this probe can resolve; one sample, from one location, and it does not show whether that read was served by a replica or the primary. The org was set back to `active` about 5 s later and writes passed again. No change to the `first-unconstrained` choice is needed on this evidence.

---

## G — per-hotel growth (PropertyDO)

### G1. Night audit loads every folio line ever posted, twice, outside the try/catch

**Status: fixed (fixes 1–3) in the commit that adds this line.** SNAPSHOT_REPORTS loads one ledger with `loadLedgerForDates(businessDate, businessDate)` (`cashier-report.ts`): the date's lines plus the lines they point to through `tax_of` / `split_of`, and only the payments those lines name. It passes both to `prepareJournal`, and builds the date formatter once. Measured in `test/night-audit-ledger-scale.spec.ts`: with 3,000 old lines the step used to materialise 6,012 folio_line rows; it now materialises 8, and the stored journal equals the one built from the full ledger. `test/ledger-for-dates.spec.ts` checks the day ledger against the full one (three time zones, tax children, reversals, 3-hop refunds). Still open: the candidate query scans `folio_line` in SQLite until G4's `business_date` index lands, and the snapshot still runs before the try/catch (a halt-policy change needs its own spec rewrite).

**Sites:**

- `apps/pms-core/src/property-do.ts:5382` — the audit snapshot calls `loadLedger` (all lines).
- `apps/pms-core/src/property-do.ts:5501` → `prepareJournal(businessDate)` (`:5511`) → `buildJournalSnapshot` (`accounting-journal.ts:76`), which calls `loadLedger` again (`:77`) because the ledger from `:5382` is not passed in, then `loadPayments`.
- `apps/pms-core/src/cashier-report.ts:121` — `loadLedger` is `SELECT … FROM folio_line fl … ORDER BY fl.rowid` with **no `WHERE`** (`:128–130`).

The snapshot at `:5382` runs before the try/catch that starts at `:5513`, so a failure there is not caught per row (AGENTS.md §2 "Hotel-wide loops").

**Estimate:** a Worker isolate has 128 MB. Holding every line plus derived maps twice runs out somewhere around **80,000–100,000 folio lines** — roughly 3–9 months for a 200-room hotel, depending on how many lines each stay posts. When it fails, the audit stops and **the business date cannot roll**. CPU time may fail first.

**Fix.**

1. Load only the lines the audit needs: the business date's lines, plus each tax child's parent (the rule that a tax child takes its parent's date is why the whole ledger is loaded today — fetch that by `tax_of` join, not by full scan).
2. Pass the ledger already loaded into `prepareJournal` / `buildJournalSnapshot` (`input.ledger` exists for this).
3. Build `Intl.DateTimeFormat` once per call, not per line, in `dateOfInstant` / `closedAtBusinessDateSync`.
4. Same postings, same figures: the existing night-audit and journal specs must pass unchanged.

### G2. Cashier reports load the whole ledger, payments and audit log

Every cashier report — including the single-reservation folio view — calls `loadLedger` and `loadPayments` (`cashier-report.ts:247`) with no date filter, and some also read the audit log. A PropertyDO handles one request at a time, so while a large report loads, the front desk for that hotel waits.

**Fix.** Filter by the report's date range or reservation in SQL. Keep the "tax child sits on the parent's date" rule by joining on `tax_of`, as in G1.

**Status: fixed in the commit that adds this line.** Each cashier report now reads only its range, date or reservation (`cashier-report.ts`):

- Range reports use `loadLedgerForDates`; the detailed folio uses `loadLedgerForReservation`; payments, shifts and stays are fetched by id.
- Opening and as-of balances (trial balance, guest trial balance, open-folio register) come from `sumLedgerBefore`: SQL sums every line whose date is certain, and only no-business-date lines within two days of the boundary come back to be dated in JS.
- Cashier audit and corrections read audit rows in the padded instant window, or whose entity is a line in range or its payment. For those payments they load every capture, refund line and refund audit row, so the n-th-refund pairing is unchanged.

Measured in `test/cashier-report-scale.spec.ts` (3,000 old lines, 1,000 old payments and audit rows, 500 old city-ledger entries; a recent four-day range): rows materialised fell from 6,597–8,985 per report to 17–87. `test/cashier-report-bounded.spec.ts` pins 274 outputs per time zone (Kolkata, Los Angeles, UTC), captured from the old full-ledger code; `test/ledger-sum-before.spec.ts` checks `sumLedgerBefore` against the full ledger. Still open: `folio_line` and `audit_log` are still scanned inside SQLite (no `business_date`, `reservation_id`, `payment_id`, `command_id` or `entity_id` index yet) — that is G4.

### G3. No retention on idempotency, outbox, or audit log

There is no `DELETE FROM idempotency`, `DELETE FROM outbox`, or `DELETE FROM audit_log` anywhere outside tests.

**Estimate:** a 200-room hotel accumulates roughly **0.7–2 GB a year**, most of it idempotency rows (one per write, with the stored response), acked outbox rows and audit log. The DO SQLite limit is **10 GB**, so roughly 5–10 years for a mid-size hotel, sooner for large ones. The `ARCHITECTURE.md` estimate of "low hundreds of MB/year" should be corrected with measured numbers from the G-tests.

**Fix (no spec needed):**

- Idempotency: delete rows older than 7 days, in small batches, on the existing alarm. (Confirm no route promises a longer replay window; if one does, use that window.)
- Outbox: delete acked rows older than a short window (e.g. 7 days), in batches.

**G3 status (2026-12-03): idempotency and outbox part done; G3b (audit log, folio history) still open.** `sweepRetentionSync` (`packages/do-runtime/src/retention.ts`) deletes `idempotency` rows older than 7 days and `outbox` rows that are acked and older than 7 days. It runs from a new `retention` alarm schedule in both PropertyDO and OrgDO (first run a minute after the schedule is created, then daily; a run that hits its cap, 20 windows of 500 rows per table, re-arms 60 s later, but only if it deleted something, so a stuck queue's unacked rows cannot cause a minute-by-minute loop). No migration and no index: each window is the next 500 rows by `outbox.seq` or by `rowid`, so old rows at the front are the only rows read. `EXPLAIN QUERY PLAN` shows `SEARCH ... USING INTEGER PRIMARY KEY (rowid>?)`, never a `SCAN` (`packages/do-runtime/src/retention.sqlite.test.ts`). Measured in a DO with 40,000 young rows behind the old ones (`apps/pms-core/test/retention.spec.ts`): a run with nothing old reads 2,004 rows, a run that deletes 1,000 old idempotency rows reads 6,000–7,000. Unacked outbox rows are never deleted at any age; the `outbox.seq` counter survives an empty table (AUTOINCREMENT). `DEDUPE_TTL_SEC` (30 days) is pinned at or above the 7-day idempotency window by a spec. System idempotency keys checked: `capture-due:<paymentId>` and the `auth_hold_lapse` void are guarded by payment status and the `<paymentId>:capture` line primary key; night-audit `folio-line:<id>` keys by the folio line primary key, the closed business date and `night_audit_run`; consumer keys by the 30-day KV seen key; operator keys by `operator_action` in the platform D1; `copy:<copyId>:...` replays use deterministic target ids and absolute values. None needs an idempotency row older than 7 days. Still open: `audit_log` and folio history (G3b, needs a spec), and `ARCHITECTURE.md` §4.1 sizing should be replaced with measured numbers once a G-test measures a full year.

**Needs a spec (G3b):** audit log and old folio history are legal and accounting records. Their retention and archival to R2 is a product and compliance decision — how long, in what format, and how purge certificates cover the archive. **G3b: spec written 2026-12-08** — [audit log and folio history archive](../superpowers/specs/2026-12-08-audit-folio-archive-design.md).

### G4. Missing indexes — queries that scan the whole history

Existing indexes were checked against the migrations at `fc9a5d2`. The fix must confirm each with `EXPLAIN QUERY PLAN` before and after.

| Table (DO) | Query | Missing index | How often |
|---|---|---|---|
| `outbox` (Property) | `WHERE acked = 0 ORDER BY seq` (`packages/do-runtime/src/outbox.ts:136`, `:184`, `:188`) | `(acked, seq)` — there is no index on `outbox` at all | Every 30 s, every hotel |
| `folio_line` (Property) | `WHERE business_date = ?` (`property-do.ts:5388` and reports) | `(business_date)` | Night audit, reports |
| `reservation` (Property) | `checked_out_business_date = ?` | `(checked_out_business_date)` | Departures, reports |
| `reservation` (Property) | `arrival_date <= ? AND departure_date > ?` (Room Plan, room picker, Dashboard) | The single-column `reservation_arrival_idx` matches every past stay for `<=`; needs a composite or status-filtered shape chosen from the query plan | Every desk screen load |
| `audit_log` (Property) | lookups by `command_id` | `(command_id)` | Audit views |
| `housekeeping_assignment` (Property) | `WHERE business_date = ?` (`read-assignments.ts`, `read-priorities.ts`), date range + `GROUP BY assignee_ref` (`read-workload.ts`) | `(business_date, assignee_ref)` — only index is UNIQUE `(room_id, business_date)` | Housekeeping board, workload |
| `payment` (Property) | `WHERE shift_id = ?` | `(shift_id)` | Shift close, cashier |
| `guest_blind_index` (Org) | `DELETE … WHERE guest_id = ?` (`org-do.ts:574`, `:586`), `COUNT(*) … WHERE guest_id = ?` (`:858`) | `(guest_id)` — PK is `(kind, index_hash, guest_id)` | Every guest save and erase |

**Researched 2026-12-02** (SQLite 3.44 `EXPLAIN QUERY PLAN` on the real DDL, then timed on seeded data: a 200-room hotel with 3 years of assignments, an org with 100,000 guests × 6 blind-index rows):

| Query | Before | With index |
|---|---|---|
| Housekeeping by date / week workload | `SCAN`, ~7 ms | `SEARCH … housekeeping_assignment_by_date (business_date, assignee_ref)`, ~0.1 ms |
| Blind-index delete / count by guest | `SCAN`, ~18 ms | `SEARCH … guest_blind_index_by_guest (guest_id)`, < 0.1 ms |
| `ensureGuestBlindIndex('missing')` | `SCAN guest` + full `SCAN guest_blind_index`, ~168 ms | still a scan (covering index), ~57 ms — needs the code change below, not an index |
| Guest list (`ORDER BY g.created_at`) | drives from `guest_property_by_property`, temp B-tree sort of that property's guests | an index on `guest (created_at, guest_id)` is **not used** by the planner — do not add it |

Those two indexes are the first G4 change (PropertyDO v59, OrgDO v16). The other rows of the table above remain open. The existing `guest_blind_index_lookup (kind, index_hash)` duplicates the PK prefix; leave it unless a later change measures the write cost.

Also in OrgDO: `ensureGuestBlindIndex('missing')` (`org-do.ts:662`, called at `:3392` and `:3470`) scans every guest on **every** guest list and search to find rows without a blind index. Make it a one-off backfill (or track a high-water mark) instead of a per-request scan.

**Estimate:** the desk screens stay acceptable for about 2–3 years of history; the outbox scan costs CPU on every hotel from early on; guest list/search slows noticeably at ~50,000 guests per org and takes seconds at ~500,000.

**Pins:** one PropertyDO migration and one OrgDO migration; bump `PROPERTY_SCHEMA_HEAD` (58) and `ORG_SCHEMA_HEAD` (15) and the AGENTS.md pin table in the same commit.

**G4 status (2026-12-07): the rest of G4 is done.** Part A is one PropertyDO migration, v60 `scaling_indexes` (`PROPERTY_SCHEMA_HEAD` 60, `ORG_SCHEMA_HEAD` stays 16). Part B is a code change in OrgDO with no migration.

**Part A — PropertyDO v60.** Method: SQLite 3.44 (`node:sqlite`) on the real DDL (every `migrations/do-property` file), seeded like a 200-room hotel with three years of history: 60,000 reservations, 383,000 folio lines (a third with no business date, the tax children), 48,000 payments, 320,000 audit rows, 3,300 shifts, 30,000 acked and 25 unacked outbox rows. No `ANALYZE` (a DO does not run one), so the planner works from heuristics, as in production. Every real query was found by grep, `EXPLAIN QUERY PLAN` was read before and after, and each was timed (mean of repeated runs on a loaded laptop, so read the ratios, not the decimals). Eight indexes were kept; the specs prove each plan in a real PropertyDO (`apps/pms-core/test/scaling-indexes-v60.spec.ts`, failing on `HEAD` for all ten tests).

| Index (kept) | Real call sites | Before | After |
|---|---|---|---|
| `outbox_unacked_idx (seq) WHERE acked = 0` | `outbox.ts` `drainOutbox`, `outboxBacklogSnapshot` (count, `MIN(created_at)`), `ackOutboxThrough`; `property-do.ts` unacked reads | `SCAN outbox` (walks the acked prefix, 30,000 rows here, up to a week of events after G3) 1.1–1.6 ms; ack 1.7–2.2 ms | `SCAN … USING (COVERING) INDEX outbox_unacked_idx` 0.004–0.04 ms; ack 0.2 ms |
| `folio_line_business_date_idx (business_date) WHERE business_date IS NOT NULL` | night audit revenue rows and tender rows, auto-transfer candidates, unattributed cash (`property-do.ts`), manager-report source mix, and branch 1 of every report ledger load | `SCAN folio_line` 17–24 ms each | `SEARCH … (business_date=?)` 0.08–0.5 ms |
| `folio_line_undated_idx (created_at) WHERE business_date IS NULL` | branch 2 of `loadLedgerForDates` (night audit SNAPSHOT_REPORTS, every cashier report), through `readPaymentSideAudit` too | with the one above: `loadLedgerForDates` 1 day 76 ms, 4 days 82 ms (`SCAN fl`) | `MULTI-INDEX OR` over both indexes and `folio_line_tax_of_idx`: 4.5 ms and 7.5 ms |
| `folio_line_reservation_idx (reservation_id)` | `loadLedgerForReservation` (Detailed folio), balance at hold capture, split/transfer guards (`property-do.ts`) | `SCAN folio_line` 18–21 ms | `SEARCH … (reservation_id=?)` 0.004 ms |
| `reservation_checked_out_idx (checked_out_business_date) WHERE … IS NOT NULL` | manager-report and audit-report departures, night audit `departed_with_balance`, open-folio hold sweep | `SCAN reservation` 3.5–5 ms | `SEARCH … (checked_out_business_date=?)` 0.005–0.09 ms |
| `reservation_live_arrival_idx (arrival_date) WHERE status IN ('pending','confirmed','checked_in')` | Room Plan blocks (`STAY_IN_WINDOW_SQL`, `property-do.ts`) | `SEARCH … reservation_arrival_idx (arrival_date<?)`, every past stay, 38–42 ms | `SEARCH … reservation_live_arrival_idx` 0.37 ms |
| `audit_log_entity_idx (entity_id)` | `readPaymentSideAudit`, `folio.refund` rows by payment, provisional-exception history and note count, night audit run row (`cashier-report.ts`, `property-do.ts`, `audit-report.ts`) | `SCAN audit_log` 15–20 ms; exception history walked `audit_log_at_idx` 160–230 ms; payment-side events 103–115 ms | `SEARCH … (entity_id=?)` 0.004–0.03 ms; payment-side events 2.7–3.4 ms (the rest is the ledger load) |
| `payment_shift_idx (shift_id) WHERE shift_id IS NOT NULL` | shift close and shift strip: attributed cash count, expected cash, tender totals (`property-do.ts`) | `SCAN payment` 2.4 ms; the two joins 28–38 ms | `SEARCH … (shift_id=?)` 0.005–0.009 ms |

Why these shapes. The two `folio_line` date indexes are partial and complementary: together they hold each line once, so they cost one index entry per line, not two. A single full `(business_date)` index (and `(business_date, created_at)`) was measured and rejected: it fixed the `business_date = ?` reads but made `loadLedgerForDates` slower (76 to 110–130 ms) and `sumLedgerBefore` 2.7–4x slower, because the planner then used the `IS NULL` branch across about 130,000 tax children. The `outbox` index is partial on `acked = 0` rather than `(acked, seq)`: both turn the drain into a seek, but the partial one is empty of acked rows, so G3's retention delete of acked rows writes no index entry (a full index pays a delete per row; measured write cost of both is within noise of an unindexed table on 100,000 rows). `folio_line` inserts with all three new indexes ran 0 to 30% slower in bulk on `node:sqlite` (noise-level on repeats), one extra index entry per line for the pair plus one for `reservation_id`.

One query changed with the indexes. `bandLinesBefore` (`cashier-report.ts`, inside `sumLedgerBefore`) selected `fl LEFT JOIN p … WHERE fl.business_date IS NULL AND ((p IS NULL AND fl.created_at …) OR (p IS NOT NULL AND p.created_at …))`. The OR across the join cannot seek, so with `folio_line_undated_idx` present the planner scanned that index (all 130,000 undated lines, one table lookup each) and got 3x slower (76 to 214–325 ms). It is now two selects joined by `UNION ALL`: lines with no parent row, by their own instant, and tax children of an undated parent, by the parent's; each seeks `folio_line_undated_idx (created_at>? AND created_at<?)`. Same rows (identical row count, amounts and instants on the seeded data, and `ledger-sum-before.spec.ts` still equals the full ledger in three time zones): 76 ms before, 1.7 ms after. `sumLedgerBefore`'s certain-sum itself (a total of all lines before a date) is inherently O(history) and stays a scan (about 90 ms here); it needs a stored running balance, not an index.

Dropped, with the reason:

- `(departure_date, arrival_date)` on `reservation`, the audit table's suggestion: the planner already bounds `arrival_date <= ? AND departure_date > ?` with the existing `reservation_departure_idx (departure_date)` (v18): dashboard counts, night audit room charges and the manager source mix run in 4 ms. The composite only adds the arrival filter inside the index, 4 ms to 0.3 ms, for a second index that would make `reservation_departure_idx` redundant. The Room Plan is the query that scanned, and it cannot use `departure_date` at all because its held-end is a `CASE`, hence the status-filtered index above.
- `(status, arrival_date)` on `reservation`: fixes `no_show`, `confirmed` and `pending` counts and the night audit arrival checks (35 to 0.05 ms), but turns the manager source mix, the in-house report and the audit report's in-house persons (4 to 8 ms) into `MULTI-INDEX OR` plans over every `checked_out` stay: 4 to 35 ms. Left as is: those night-audit queries run once a day at about 35 ms for three years of history. If they matter later, add one partial index per literal (`WHERE status = 'confirmed'` and so on), not a status-leading one.
- `(command_id)` or `(command_id, at)` on `audit_log`: no query looks up a command without `at`, `entity_id` or `reservation_id` as well, and the `at` range already bounds the report reads (0.7 ms). `entity_id` was the missing column.
- Full `(acked, seq)` on `outbox`: works, but see the partial index above.
- Not changed: `res.occupied_rooms` in the dashboard summary still picks `reservation_room_idx (room_id>?)` over the new live index (30 ms); the planner prefers it without statistics. A rewrite of that query is a later change.

**Part B — OrgDO blind-index backfill (no migration).** `ensureGuestBlindIndex('missing')` is replaced by `backfillGuestBlindIndex()` (`org-do.ts`). Write-path audit (the only statements that touch `guest` are in `org-do.ts`): create writes the rows in the same transaction as the insert; update replaces them; erase and `clearGuestProfileBlobs` delete them; `upsertGuestPropertyAssociation` does not change the profile; there is no merge, import or copy-setup path into `guest`. So a guest written after the index existed never needs the backfill, and `guest-blind-index-backfill.spec.ts` shows list on such an org leaves every index row byte-identical. The backfill is for guests created before migration 0007 only. It keeps its state in `__meta` (`guest_blind_index_backfill`: the `guest.rowid` examined so far, then `done`; moves only forward), examines at most 500 guests and decrypts at most 25 per request (what the old scan did per call), and stores `done` when the walk reaches the end of the table. A memoised flag then makes list and search issue no backfill statement at all (checked by recording the statements and the rows the DO reads: a 3,001-guest org reads the same rows as a 1-guest org). Two defects of the old scan go with it: a guest whose profile has nothing to hash (blank name, no e-mail, no phone) was re-read, decrypted and hashed on every call, and 25 of them filled the `LIMIT 25` window so a real legacy guest behind them was never indexed (confirmed on `HEAD`: 4 list calls, 0 rows for the real guest); the walk now passes them once. A guest whose profile cannot be decrypted (shredded key, not erased) is passed once too and has no rows until its next update. If the vault itself cannot open (a missing or wrong platform secret), the walk stops without moving the cursor and retries on a later request, so a configuration fault cannot mark every legacy guest as passed and store `done`. Search results are unchanged: legacy guests become searchable as the walk reaches them, as before. Reads stay property-scoped; the walk is org-wide and writes only hashes (a two-property test shows hotel A's list and search never return hotel B's guest). Measured once, before the change, on 100,000 guests: the per-request scan cost about 168 ms (audit research above); after `done` it is zero rows.

---

## O — org (chain) growth

### O1. Every request in a chain goes through one OrgDO — **needs a spec**

`requirePermission` (`auth.ts:115–129`) calls `OrgDO.assertPermission` on every request, for every hotel in the org. The same OrgDO also serves guest decrypts, guest search, and identity checks at check-in. A DO handles roughly 1,000 simple requests per second (soft limit).

**Estimate:** with G4 fixed, the practical ceiling is several hundred hotels in one org before the OrgDO becomes the bottleneck at peak.

**Fix direction:** the §4.3 KV projection of permissions (or a short Worker-side cache, same TTL decision as P1). This is the same security trade-off as P1: a revoked user keeps access until the TTL expires. Decide both in one spec.

**Status: built 2026-12-08 per spec §5; deployed to staging with this change.** `requirePermission` keeps a per-isolate role cache (`role-cache.ts`: key `orgId:userId:propertyId|org`, 60 s TTL, 2,000 entries, allowed results only) that read-intent requests use after the scope check, applying `ROLE_GRANTS` to the cached role; writes always call `OrgDO.assertPermission`, and the membership handlers invalidate this isolate's entries. Characterization spec: `apps/pms-core/test/role-cache.spec.ts`.

### O2. OrgDO and OrgEntitlementDO get no location hint

`packages/tenant-router/src/index.ts:156` passes a `locationHint` only when the caller supplies one, and no caller does; `resolveOrgEntitlementStub` (`:162`) never passes one. A DO is placed near its first caller, permanently. An org created from outside India (e.g. by an operator or a smoke test) can have its OrgDO far from its hotels for its whole life.

**Fix:** pass `locationHintFromTimeZone` (`:68`) from the org's or first property's time zone when creating the stub, for both org namespaces. No migration needed; existing DOs keep their placement.

**Status: built 2026-12-08; deployed to staging with this change.** `resolveOrgEntitlementStub` takes `{ locationHint }`. Property provisioning (`POST /v1/orgs/:orgId/properties` and ops `addProperty`, both through `provisionProperty`) passes `locationHintFromTimeZone(property timeZone)` to the OrgDO and OrgEntitlementDO stubs; a hint on an existing object is a no-op. `ops.create_org` takes an optional `timeZone`, used only as the placement hint for the first OrgDO touch (not stored, part of the idempotency fingerprint, invalid zone is `invalid_request` / `invalid_timezone`); the web-admin create-customer form sends it, default `Asia/Kolkata`. Self-serve `POST /v1/orgs` is unchanged: the caller is at the hotel, so default placement near the first caller is right. Existing DOs keep their placement.

---

## J — platform-wide jobs

### J1. Night audit starts at 02:00 local for every hotel, with no spread

All hotels in one time zone start their audit in the same minute (India is one time zone). With G1 fixed the work per hotel is small, but the burst still lands on D1 (P1) and on OrgDOs at once.

**Fix:** a stable per-property offset of a few minutes (e.g. hash of `propertyId` → 0–15 min), computed with the two-pass zoned time helper (AGENTS.md §2, `zonedMidnightMs`). Add DST cases.

**Status: built 2026-12-08; deployed to staging with this change.** `nightAuditSpreadMs(propertyId)` (FNV-1a 32-bit, `% 15`) gives each property a stable 0 to 14 minute offset, added to the base occurrence that `zonedWallClockMs` computes (two-pass; a DST gap still resolves to the next real instant, then the spread is added). Every scheduled-occurrence call site in `PropertyDO` passes it (provisioning, config reschedule, post-run reschedule, alarm bump). Catch-up runs ("behind, so fire now") are not delayed. The configured `pms.night_audit.audit_time` is now the earliest start; the audit begins within 15 minutes after it. The business-date rule is still decided on the base occurrence.

### J2. Health sweep checks every hotel in one cron invocation

`ops-health-sweep.ts` iterates every property inside one scheduled run. **Estimate:** runs out of time somewhere in the low thousands of hotels. **Fix:** fan out through a Queue or Workflow in batches.

**Status: built 2026-12-08; deployed to staging with this change.** New Workflow `hospai-ops-health` (`-staging` in staging), class `OpsHealthWorkflow`, binding `OPS_HEALTH_WORKFLOW`. Steps: `read-page-<n>` (one keyset page of 100 hotels: firings, names, unreadable ids, count, `nextAfter`) and a final `reconcile` (existing alert state machine, delivery, one D1 batch, heartbeat). The cron creates one instance per 5-minute slot (`ops-health-<slot start, compact UTC>`, so a duplicate fire is a no-op) and skips a slot while the previous instance is still active, so two reconciles never overlap. Where the binding is absent (local, tests) `runOpsHealthSweep` runs the same two functions inline.

### J3. Guest erasure and org purge visit hotels one at a time

Sequential per-property calls. Fine for small chains; slow for large ones. **Fix:** bounded parallel fan-out (Workflow steps), keeping purge certificates per property.

**Status: built 2026-12-08; deployed to staging with this change.** Inside the existing `PurgeWorkflow` steps (no step renamed or split), the per-hotel loops now run through one shared `mapPool` (`apps/pms-core/src/map-pool.ts`, also used by the health sweep) at `PURGE_PROPERTY_CONCURRENCY = 8`: `close-traffic` (tenant gate and `purging` flip), `purge-property-do-page-N`, `purge-r2`, `verify`, `certify` (`purged` flip), guest `property-do-guest-pii` and `org-do-guest-documents`. Results and certificate subjects stay in input order, and a failing hotel still fails the step after in-flight siblings settle.

### J4. Smaller items (no action until measured)

- Every PropertyDO wakes every 30 s for the outbox. Cost grows linearly with hotels; acceptable until G4's outbox index lands, then re-measure.
- Copilot and `/me/tenants` fan out to every property the user can see. Cap or paginate when a user has more than a few dozen properties.

---

## What was verified versus estimated

**Verified in code at `fc9a5d2`:** P0 routine and callers; G1 double load and the missing `WHERE`; the snapshot outside the try/catch; no retention deletes; the missing indexes in the G4 table (against the migration sources); no location hint on org stubs; `user_org` write on `/me`.

**Estimated, not measured:** all "breaks at" figures (80–100k folio lines; 0.7–2 GB/year; 300–1,000 concurrent hotels on D1; 0.5–0.8 s per request from India; several hundred hotels per OrgDO; guest search slowdown thresholds). The seeded G-tests in item order above are the way to replace them with measured numbers.
