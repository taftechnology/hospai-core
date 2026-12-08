# Registry cache, read replicas and the permission cache (scaling P1, P2, O1)

**Date:** 2026-12-08
**Status:** Accepted defaults below. P1 + P2 (Part A) are built now; O1 (Part B) is decided here and built at its own slot in the scaling order.
**Audit:** [2026-12-02 scaling audit](../../audit/2026-12-02-scaling-audit.md) P1 ("needs a spec"), P2 ("with P1"), O1 ("same security trade-off as P1 … decide both in one spec").
**Sources:** `ARCHITECTURE.md` §4.3 (KV projection plan), §6.3 (entitlement snapshot), §6.4 (kill switch); [ops platform](./2026-11-22-ops-platform-design.md) §7 (suspension: read-only, not blacked out); [purge workflow](./2026-08-12-purge-workflow-design.md); [audit phase C](./2026-08-15-audit-phase-c-security-design.md) (`PermissionDoCache`, re-auth interval); Cloudflare D1 read replication and Sessions API (`withSession`).

## 1. Problem

Every `/v1` org or property request reads the platform D1 two or three times before it reaches a Durable Object:

| Read | Where | Statements |
|---|---|---|
| `getProperty` | `resolveTenant` (property routes) | 1 |
| `getOrg` | `resolveTenant` (org routes) or `assertTenantActive` (property routes) | 1 |
| `OrgDO.assertPermission` | `requirePermission` | 1 DO call |
| `user_org` upsert | `GET /v1/properties/:id/me` | 1 write |

Platform D1 has one copy (WNAM) with read replication off. From India each read crosses the Pacific, and every request in the platform shares one primary. The OrgDO call does the same for every hotel in a chain (O1).

## 2. The rule (one rule for status and for roles)

> **A read may act on tenant status and role that is up to 60 seconds old. A write always checks current state.**

- *Read* means the route's read intent as R7.1 §7 already defines it: `GET`/`HEAD`, or a route with `readIntent: true`. *Write* is everything else.
- 60 seconds is the existing precedent: `PermissionDoCache.MAX_AGE_MS` and `EntitlementDoCache.MAX_AGE_MS` (AGENTS.md: "60s permission / entitlement cache — Phase 1 until KV projection").
- Why reads may lag: someone who could read a hotel's screens a minute ago learns nothing new in the next 60 seconds. A suspended org already keeps its reads (R7.1 §7), so suspension changes nothing for reads anyway. What must not lag is a **change** made after a suspension, a cancellation or a revocation, and writes never use the cache.

### 2.1 What this means for each lifecycle event

| Event | Reads (GET, `readIntent`) | Writes |
|---|---|---|
| `ops.suspend_org` | Unchanged: suspended orgs keep reads | Refused from the next write (`tenant_suspended`), within replica lag (§4) |
| `ops.reinstate_org` | Unchanged | Allowed from the next write |
| Org cancel `close` (`closing`) | Up to 60 s more on isolates that cached `active`, then 404 | Refused from the next write |
| Org cancel `reopen` | Up to 60 s of 404 on isolates that cached `closing`. A miss reads again, so this only happens on an isolate that cached the closed row | Allowed from the next write |
| Org purge (`purging`, `purged`) | Cannot be reached: purge needs the org `closing` for 30 days (`ORG_PURGE_RETENTION_MS`), much longer than the TTL | Refused (org gate) |
| Member removed / role lowered (O1, Part B) | Up to 60 s more on that isolate | OrgDO checked on every write |
| Kill switch (`kill:*`) | Not affected. The kill switch is KV with its own `cacheTtl: 30` (§6.4) and is read before the tenant gate | Same |

**Purge and org cancel do not lag.** The purge workflow's `close-traffic` gate reads the primary (§3.3). Org cancel and purge are writes. A write on a `closing` org is refused at once. After the 30-day wait, no isolate can still hold an `active` row.

## 3. Part A — P1: registry reads in three tiers

### 3.1 Tiers

| Tier | Used by | Source |
|---|---|---|
| `cached` | The gate for read-intent requests: `resolveTenant`, `resolvePropertyContext`, `assertTenantActive`, `resolvePropertyFromRegistry` when the request is a read | Per-isolate memory, at most 60 s old; on a miss, the nearest replica (`current`) |
| `current` | The gate for write-intent requests. Also queue consumers (`event-consumers.ts`), command replay (`pending-commands-consumer.ts`), and the org row for a write when the property row came from the cache | The nearest D1 replica through a Sessions API session (`first-unconstrained`). Never memory |
| `primary` | Everything else, **unchanged**: provisioning (`provision.ts`, first-writer-wins), every status writer, the purge workflow, `ops-platform.ts`, `ops-restore.ts`, `ops-copy.ts`, `ops-health-sweep.ts`, org cancel and purge handlers | The plain `env.PLATFORM_DB` binding, as today |

The default stays `primary`. `getProperty(env, id)` and `getOrg(env, id)` keep their signatures and behaviour, so every one of the ~33 existing call sites stays correct without being audited. The gate opts in explicitly: `getProperty(env, id, { tier: 'cached' | 'current' })`, and the same for `getOrg`. `assertTenantActive` gains `tier?: 'cached' | 'current'` (default `primary`). `resolvePropertyContext` passes `cached` for read intent and `current` for write intent. `dispatchV1` does the same for org-scope routes.

**Property row on writes.** Today a write's gate takes the property row and the org row from `resolveTenant`. A write may take the **property** row from the cache, but it must read the **org** row at `current`. A property's own status only changes inside the org purge (`trySetPropertyStatus` in `purge-workflow.ts`), and the org gate already refuses that org. The other cached fields (`orgId`, `timeZone`, `jurisdiction`) never change; `jurisdiction` is guarded by a trigger. `name` can change, and a stale name for 60 seconds only affects display.

So the steady state per request is:

| Request | D1 statements (cache warm) | Before |
|---|---|---|
| Property GET | 0 | 2 |
| Property write | 1 (org row, nearest replica) | 2 (primary) |
| Org GET | 0 | 1 |
| Org write | 1 (nearest replica) | 1 (primary) |

### 3.2 The cache

New module `apps/pms-core/src/registry-cache.ts`:

- It is a module-level map, one per isolate, with keys `property:<id>` and `org:<id>`. Each value is the row plus `cachedAt`.
- `REGISTRY_CACHE_TTL_MS = 60_000`. An entry `≥ TTL` old is a miss, never "stale but usable".
- **Only rows that exist are cached.** A miss is never stored. A property created a moment ago must resolve on the next request, which provisioning, the smoke test and the demo seed all depend on.
- **Size cap** `REGISTRY_CACHE_MAX_ENTRIES = 2_000`. A `Map` in insertion order holds it. A hit re-inserts the entry, and an insert over the cap evicts the oldest entry. Memory stays bounded however many hotels one isolate sees.
- **Concurrent misses share one read.** In-flight promises are kept per key, so a burst of requests for one hotel on a cold isolate makes a single read. A rejected promise is not kept.
- The clock can be injected (`now?: () => number`) for tests.
- `invalidateRegistry({ orgId?, propertyId? })` deletes entries in this isolate only.
- `resetRegistryCacheForTest()` is guarded by the same unsafe-local guard as the other test helpers.

**Local invalidation.** Every writer of a cached field calls `invalidateRegistry` after its write commits. That covers `closeOrgForPurge`, `reopenOrg`, `setOrgStatus` (ops suspend and reinstate), `trySetOrgStatus`, `trySetPropertyStatus`, `updatePropertyName` and provisioning. Invalidation only reaches the isolate that wrote, so it is a courtesy, not the guarantee. The guarantee is §2: writes never use the cache, and reads are bounded by the TTL. The tests in §6 pin the cross-isolate case by changing rows with SQL that does not invalidate.

**Why not the KV projection (`ARCHITECTURE.md` §4.3) now.** KV is also eventually consistent, with propagation of up to about 60 s. So KV would give the same staleness bound as per-isolate memory. It would also cost a network read on every cold colo, plus a projection writer and a version key that registry rows do not have. Memory gives the same bound at no network cost. §4.3 is amended (§7) to say that the registry uses this cache in Phase 1. The KV projection becomes the next step only if staging measurements show the miss rate keeps D1 on the hot path after P2.

### 3.3 The `user_org` write on `/me`

`handleGetPropertyMe` currently upserts `user_org` on every call. This changes as follows:

1. A per-isolate memo maps `userId:orgId` to the time of the last confirmed write. It uses the same size cap and eviction as §3.2. If the memo is under `USER_ORG_REFRESH_MS = 24 h` old, there is no D1 statement.
2. Otherwise one `current` read: `SELECT updated_at FROM user_org WHERE user_id = ? AND org_id = ?`. The upsert runs only if the row is missing or `updated_at` is older than 24 h. Then record the memo.
3. It stays best effort. On failure it logs `user_org.index_write_failed` and never fails `/me`, as today.

`updated_at` only orders `listUserOrgs` (most recently used first, capped at 20), so refreshing it once a day keeps that order meaningful. The other `indexUserOrg` callers stay unconditional: membership grants, provisioning and ops. They are rare and must create the row.

## 4. Part A — P2: D1 read replication through the Sessions API

- **Code.** A helper `platformReadSession(env)` returns `env.PLATFORM_DB.withSession('first-unconstrained')` when the binding has `withSession`, and otherwise the plain binding. The fallback covers local and test runtimes without sessions. The `current` tier and cache misses read through it. The `primary` tier does not change. Each gate evaluation opens one session, and the session is not kept past the request.
- **No bookmarks across requests.** The only path that reads its own write is lifecycle code, and that stays on `primary`. The first-party client never needs read-your-writes on the registry: a provisioned hotel is returned in the provisioning response body.
- **Freshness of `current`.** "Current" means the nearest replica. A status change reaches writes within replication lag. Cloudflare does not publish a bound for that lag. After replication is turned on, staging measures it with suspend, then write, timed against the primary, and the result is recorded in the audit. If the measured lag is ever unacceptable, the fix is to move write-intent org reads to `first-primary`, which is a one-line change, at the cost of the cross-Pacific read on writes only.
- **Turning it on is a Cloudflare setting, not a code change.** The code works whether replication is on or off: with replication off, sessions read the primary. Turning replication on for `hospai-platform-staging`, and later for production, needs the owner's approval each time. It is done with the D1 database settings API or the dashboard. It is not part of the deploy workflow.

## 5. Part B — O1: the permission check (decided now, built at slot 10)

- **Reads:** `requirePermission` consults a per-isolate role cache before calling `OrgDO.assertPermission`. The cache keys on `orgId:userId:propertyId|org`, has a 60 s TTL, holds **only allowed results** (a role, not a denial, so a new grant works at once), and uses the same size cap and eviction as §3.2. The cached value is the role. `ROLE_GRANTS` is applied to it each time, so one entry serves every permission. `scope_mismatch` is checked before the cache and is never cached.
- **Writes:** call `OrgDO.assertPermission` every time, as today. Revoking a member stops their writes at once. Inside PropertyDO, `gatePermission` keeps its `PermissionDoCache` unchanged.
- **Effect:** read traffic, the bulk of desk traffic (board, tape, lists, polling), stops reaching the OrgDO. Write traffic and guest decrypts still go there.
- **Not built now.** The scaling order puts O1 at slot 10 ("at hundreds of hotels per org"). The audit's rule is one item per change-set, and this spec fixes what that change will do, so it needs no new decision. ARCHITECTURE §4.3's KV projection of permissions stays the long-term plan if a chain outgrows this.

## 6. Tests (fail first where marked)

All tests live in `apps/pms-core/test/registry-cache.spec.ts` unless named, and use `test/date-helpers.ts` for dates.

1. **Fail first: D1 statement count.** A spy wraps `PLATFORM_DB.prepare` and `withSession`. Two property GETs in a row: the second issues **0** registry statements, where today it issues 2. A write after them issues exactly **1** statement, the org row.
2. **Write sees a status change that skipped invalidation.** Warm the cache with GETs, then set `org.status = 'suspended'` with direct SQL (no invalidation, standing in for another isolate). A GET still returns 200, a check-in returns 403 `tenant_suspended`, and `org cancel` still succeeds.
3. **Closing is enforced on writes at once and on reads within TTL.** Warm the cache, then set `closing` with direct SQL. A write returns 404, a GET returns 200 at `now`, and a GET at `now + 60_000` (injected clock) returns 404.
4. **Local invalidation.** `closeOrgForPurge` through the HTTP route, then a GET in the same isolate returns 404 with no clock advance.
5. **No negative caching.** GET an unknown property and get 404. Provision it, and the next GET returns 200.
6. **Purge reads the primary.** Warm the cache with `active`, then set `closing` with direct SQL and stamp `purge_not_before` in the past. The purge `close-traffic` gate passes. It would halt if it read the cached `active`.
7. **Size cap and shared misses.** 2,001 distinct inserts leave `size ≤ 2,000` and evict the oldest. Ten concurrent cold reads of one key issue one statement. A rejected read is not kept: the next call reads again.
8. **Sessions fallback.** With a binding that has `withSession`, `current` reads go through a `first-unconstrained` session. Without it, they go through the plain binding. `primary` call sites never open a session (spy).
9. **`/me` write is conditional.** Two `/me` calls make one `user_org` write. With the memo cleared and a fresh row in place, `/me` makes no write. With the clock 25 h on, `/me` writes once. A D1 failure still returns 200.
10. **Existing suites stay green unchanged**, in particular the R7.1 suspended-gate specs, the purge workflow specs, `cross-org-provision`, `post-orgs-provision-collision`, and the smoke script.

No test calls `it.only` or `it.skip`, and no `check:*` gate is relaxed.

## 7. Documents changed in the same commit as Part A

- `ARCHITECTURE.md` §4.3: the "projected to KV" bullet gains one sentence. It says that in Phase 1 the registry is a per-isolate cache under this spec's read and write rule, read through D1 replicas. KV projection follows only if a measured miss rate needs it.
- `docs/audit/2026-12-02-scaling-audit.md`: a P1 and P2 status note, with the measured statement counts and, once replication is on, the measured replica lag. O1 gets "decided in this spec; built at slot 10".
- `AGENTS.md`: no pin changes. There is no command, route, migration or catalog change.

## 8. Feature checklist (AGENTS.md §6)

- [x] Tenant: the URL tenant is unchanged; cached rows are keyed by the global id, and the `property.orgId !== urlOrgId` check runs on the cached row exactly as on a fresh one.
- [x] Authz: route permissions unchanged; Part B caches roles for reads only; kill switch untouched (§2.1).
- [x] Catalog / routes / audit list: unchanged.
- [x] Idempotency: unchanged.
- [x] Arrays and JSON parsing: none added.
- [x] `resolvePropertyContext(..., ctx.tenantProperty)`: still called on every property route; it now passes the tier.
- [x] Money / inventory: not touched.
- [x] Errors: existing codes only (`not_found`, `tenant_suspended`).
- [x] SPA: no change.
- [x] Tests: §6, fail-first on statement count and on the cross-isolate write gate.
- [x] Pins: none move.
- [x] Settings: none added.
- [x] Existing specs searched: R7.1 suspension semantics kept; purge retention relied on, not changed; no second design for the kill switch or entitlements.

## 9. Not in scope

- Turning on replication in production: that needs the owner's approval (§4).
- O2 (OrgDO location hint), J1 (night-audit spread), and the `/me/tenants` and Copilot fan-out (J4).
- Caching `loadSnapshot` further. Entitlements already use version-keyed KV (§6.3).
