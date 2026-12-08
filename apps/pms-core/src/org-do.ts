import { DurableObject } from 'cloudflare:workers';
import {
  EMPTY_KINDS,
  FORBIDDEN,
  DEFAULT_GUEST_SETTINGS,
  GUEST_ALREADY_ERASED,
  GUEST_DUPLICATE,
  GUEST_EMAIL_REQUIRED,
  GUEST_EXISTS,
  GUEST_NOT_FOUND,
  GUEST_PHONE_REQUIRED,
  GUEST_SETTINGS_KEY,
  GuestSettingsSchema,
  parseStoredGuestSettings,
  IDEM_KEY_REUSED,
  INVALID_KINDS,
  LIMIT_EXCEEDED,
  ROSTER_KINDS_MAX,
  ENTITLEMENT_REQUIRED,
  ENTITLEMENT_UNAVAILABLE,
  ROLE_GRANTS,
  STAFF_EXITED,
  STAFF_NOT_ASSIGNABLE,
  STAFF_NOT_FOUND,
  NOT_FOUND,
  ORG_ID_UNSET,
  NOT_MEMBER,
  SCOPE_MISMATCH,
  BULK_NOT_ADMITTED,
  INTERNAL_ERROR,
  PROPERTY_REF_NOT_FOUND,
  DECRYPT_UNRESOLVED,
  KEY_SHRED_FAILED,
  CONFIG_KEY_NOT_WRITABLE,
  CONFIG_CODE_REMOVED,
  VALIDATION_ERROR,
  getConfigEntry,
  NamedList,
  isCommandError,
  isOrgScopedPermission,
  isPropertyScopedPermission,
  type ActorContext,
  type CommandError,
  type EventSource,
  type GuestSettings,
  type HeadOfficeRow,
  type HeadOfficeRowRead,
  fingerprintPayload,
  type GuestDocumentKind,
  type GuestPreferences,
  type ConsentPurpose,
  type ConsentSource,
  type ConsentStatus,
  type IdempotencyKey,
  type OrgRole,
  type OrgScopedPermission,
  type Permission,
  type PropertyScopedPermission,
  guestCrmExceedsCaps,
  normalizeGuestCrmFields,
  parseGuestPreferences,
  parseProfileGstBuyer,
  canonicalGstBuyerJson,
  gstBuyerFieldsSha256,
  canonicalFormCJson,
  formCDisplayName,
  formCFieldsSha256,
  type FormCPersonFields,
  type FormCSummary,
  type GstBuyerFields,
  GUEST_DOCUMENT_KINDS,
  ConsentWriteSchema,
  ROSTER_KINDS,
  ROSTER_OPS_SKILLS_MAX,
  normalizeRosterOpsSkills,
  rosterOpsFieldsValid,
  rosterOpsSkillsExceedCaps,
  isRosterShift,
  type RosterKind,
  type RosterOps,
  type RosterSetOpsPayload,
} from '@hospai/contracts';
import {
  ORG_MIGRATIONS,
  appendOutbox,
  ackOutboxThrough as ackOutboxThroughSql,
  AlarmScheduler,
  drainOutbox,
  migrateSql,
  LaneGuard,
  type LaneGuardOptions,
  outboxBacklogSnapshot,
  runIdempotent,
  scopeIdempotencyKey,
  IdempotencyKeyReused,
  toQueueBatchEntry,
  OUTBOX_BACKLOG_DELAY_MS,
  OUTBOX_SWEEP_INTERVAL_MS,
  RETENTION_BACKLOG_DELAY_MS,
  nextRetentionRunAt,
  sweepRetentionSync,
  type OutboxRow,
} from '@hospai/do-runtime';
import {
  blindIndexHash,
  blindIndexRows,
  deriveOrgBlindIndexKeyHex,
  deriveOrgLegalRetentionKeyHex,
  deriveOrgWrapKeyHex,
  importMasterKeyHex,
  normalizeBlindIndexValue,
  PiiVault,
  type BlindIndexKind,
  type GuestProfile,
  type StaffProfile,
  type StaffProfileCreate,
} from '@hospai/crypto-shredding';
import { assertEntitled, EntitlementDoCache } from '@hospai/entitlement-client';
import type { PmsEnv } from './env.js';
import { runOutboxAlarmStep, type OutboxAlarmContext } from './outbox-observability.js';
import { SqlKeyStore } from './org-key-store.js';
import { ORG_DO_TRANSPORT_BLOCKED_MESSAGE } from './org-do-transport.js';
import {
  addGuestDocument,
  attachGuestDocumentScan,
  deleteGuestDocumentRows,
  identityGate,
  listGuestDocumentPurgeKeys,
  listGuestDocuments,
  readGuestConsent,
  readGuestDocument,
  readGuestDocumentScan,
  removeGuestDocument,
  updateGuestConsent,
  countDocumentAccess,
  type GuestDocCommandHost,
} from './guest-document-commands.js';

type GuestProfileDirectory = Omit<GuestProfile, 'notes'>;

function guestProfileForDirectory(profile: GuestProfile): GuestProfileDirectory {
  const { notes: _notes, ...rest } = profile;
  return rest;
}

type MembershipError =
  | 'not_member'
  | 'forbidden'
  | 'already_member'
  | 'role_escalation'
  | 'last_owner'
  | 'invalid_role';

type MembershipMutationError = MembershipError | typeof INTERNAL_ERROR;

const ROLE_RANK: Record<OrgRole, number> = { owner: 3, admin: 2, staff: 1 };

function isOrgRole(role: string): role is OrgRole {
  return role === 'owner' || role === 'admin' || role === 'staff';
}

function wouldLeaveZeroOwners(
  sql: DurableObjectState['storage']['sql'],
  targetUserId: string,
): boolean {
  const rows = sql
    .exec(
      `SELECT COUNT(*) AS c FROM member WHERE role = 'owner' AND user_id != ?`,
      targetUserId,
    )
    .toArray() as Array<{ c: number }>;
  return Number(rows[0]?.c ?? 0) === 0;
}

type RankMembershipError = Exclude<MembershipError, 'already_member' | 'not_member'>;

/** Org writes: strictly-below, plus symmetric owner↔owner peer ops. Self-raise forbidden. */
function assertOrgRankAllowed(
  callerRole: OrgRole,
  requestedOrInvolved: OrgRole,
  currentRole: OrgRole | null,
  ctx: { actorUserId: string; targetUserId: string; removing?: boolean },
): RankMembershipError | null {
  if (
    ctx.actorUserId === ctx.targetUserId &&
    currentRole &&
    !ctx.removing &&
    ROLE_RANK[requestedOrInvolved] > ROLE_RANK[currentRole]
  ) {
    return 'role_escalation';
  }
  const rolesToCheck: OrgRole[] = [requestedOrInvolved];
  if (currentRole && currentRole !== requestedOrInvolved) rolesToCheck.push(currentRole);
  for (const role of rolesToCheck) {
    if (callerRole === 'owner' && role === 'owner') continue;
    if (ROLE_RANK[role] >= ROLE_RANK[callerRole]) return 'role_escalation';
  }
  return null;
}

/** Property writes: strictly-below only (no peer-owner). Roles admin|staff validated by caller. */
function assertPropertyRankAllowed(
  callerRole: OrgRole,
  requestedOrInvolved: OrgRole,
  currentRole: OrgRole | null,
  ctx: { actorUserId: string; targetUserId: string; removing?: boolean },
): RankMembershipError | null {
  if (
    ctx.actorUserId === ctx.targetUserId &&
    currentRole &&
    !ctx.removing &&
    ROLE_RANK[requestedOrInvolved] > ROLE_RANK[currentRole]
  ) {
    return 'role_escalation';
  }
  const rolesToCheck: OrgRole[] = [requestedOrInvolved];
  if (currentRole && currentRole !== requestedOrInvolved) rolesToCheck.push(currentRole);
  for (const role of rolesToCheck) {
    if (ROLE_RANK[role] >= ROLE_RANK[callerRole]) return 'role_escalation';
  }
  return null;
}

class GuestExistsError extends Error {
  constructor() {
    super('Guest already exists');
    this.name = 'GuestExistsError';
  }
}

class GuestDuplicateError extends Error {
  readonly match: 'email' | 'phone';
  readonly guestRef: string;

  constructor(match: 'email' | 'phone', guestRef: string) {
    super(GUEST_DUPLICATE);
    this.name = 'GuestDuplicateError';
    this.match = match;
    this.guestRef = guestRef;
  }
}

class GuestErasedError extends Error {
  constructor() {
    super('Guest already erased');
    this.name = 'GuestErasedError';
  }
}

class GuestNotFoundError extends Error {
  constructor() {
    super('Guest not found');
    this.name = 'GuestNotFoundError';
  }
}

class StaffNotFoundError extends Error {
  constructor() {
    super('Staff not found');
    this.name = 'StaffNotFoundError';
  }
}

class StaffExitedError extends Error {
  constructor() {
    super('Staff exited');
    this.name = 'StaffExitedError';
  }
}

const PHASE1_ROSTER_KINDS: readonly RosterKind[] = ROSTER_KINDS;

function rosterKindsError(kinds: string[]): typeof EMPTY_KINDS | typeof INVALID_KINDS | null {
  if (kinds.length === 0) return EMPTY_KINDS;
  if (kinds.some((k) => !(PHASE1_ROSTER_KINDS as readonly string[]).includes(k))) return INVALID_KINDS;
  return null;
}

function parseRosterOps(shift: string | null, maxRooms: number | null, opsSkills: string | null): RosterOps {
  let skills: string[] = [];
  if (opsSkills) {
    try {
      const parsed = JSON.parse(opsSkills) as unknown;
      if (Array.isArray(parsed) && parsed.every((skill) => typeof skill === 'string')) {
        skills = parsed;
      }
    } catch {
      skills = [];
    }
  }
  return {
    shift: isRosterShift(shift) ? shift : null,
    maxRooms: typeof maxRooms === 'number' ? maxRooms : null,
    skills,
  };
}

function profileHasCompensation(profile: Partial<StaffProfileCreate> | undefined): boolean {
  if (!profile) return false;
  return (
    profile.hourlyRateMinor !== undefined ||
    profile.hourlyRateCurrency !== undefined ||
    profile.rating !== undefined ||
    profile.skills !== undefined
  );
}

/** DO SQL returns BLOB columns as ArrayBuffer — normalize before byte-length checks. */
function blobToBytes(buf: unknown): Uint8Array {
  if (buf == null) return new Uint8Array(0);
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(0);
}

type RosterRow = {
  staff_id: string;
  pii_key_id: string;
  profile_cipher: Uint8Array;
  profile_iv: Uint8Array;
  status: 'active' | 'inactive';
  exited_at: number | null;
};

type RosterWriteOk = { ok: true; staffId: string; piiKeyId: string };
type RosterGateError =
  | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
  | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
  | { ok: false; error: typeof ORG_ID_UNSET }
  | NonNullable<ReturnType<typeof mapOrgCommandError>>;

function mapOrgCommandError(e: unknown): { ok: false; error: CommandError } | null {
  if (!(e instanceof Error)) return null;
  const msg = e.message;

  if (msg === 'key_shred_failed') {
    return { ok: false, error: KEY_SHRED_FAILED };
  }
  if (msg === 'org_id_unset') {
    return { ok: false, error: ORG_ID_UNSET };
  }

  if (isCommandError(msg)) {
    return { ok: false, error: msg };
  }

  return null;
}

/**
 * Pre-probe for the hybrid idempotency contract (see `runIdempotent` in `@hospai/do-runtime`).
 * `runIdempotent` itself checks-and-inserts atomically inside `transactionSync`, and the
 * `INSERT INTO data_key` for create/update happens inside that same `execute` callback, so
 * `runIdempotent` alone already prevents a replay from minting a second `data_key` — this
 * pre-probe is not what makes that correct. What this buys us is avoiding the vault `await`s
 * (key mint / seal, which run before `runIdempotent` is even called) on a replay: without it, a
 * replayed create/update would still burn crypto CPU on work whose result gets discarded once
 * `runIdempotent`'s in-transaction check finds the prior row. `runIdempotent` remains the sole
 * source of truth for not-inserting-twice; this is a latency/CPU optimization, not a substitute.
 */
function readIdempotentReplay<T>(
  sql: DurableObjectState['storage']['sql'],
  idem: IdempotencyKey,
  actor: ActorContext,
): T | null {
  const storageKey = scopeIdempotencyKey(actor, idem.key);
  const prior = sql
    .exec(`SELECT request_fingerprint, response FROM idempotency WHERE key = ?`, storageKey)
    .toArray() as Array<{ request_fingerprint: string; response: string }>;
  if (prior.length === 0) return null;
  if (prior[0]!.request_fingerprint !== idem.fingerprint) {
    throw new IdempotencyKeyReused(idem.key);
  }
  return JSON.parse(prior[0]!.response) as T;
}

const SEARCH_PHONE_RE = /^[+]?[\d\s().-]{7,}$/;

const OPERATIONAL_CONFIG_ALLOWLIST = ['pms.property.sources', 'pms.property.market_segments'] as const;

/** Org-wide operational_config rows. Never returned by listOperationalConfig. */
const ORG_CONFIG_ROW = '*';

/**
 * `__meta` row holding the one-off blind-index backfill (scaling audit G4, part 2): `'done'`, or the
 * `guest.rowid` the backfill has examined up to. Absent means it has not started.
 */
const GUEST_BLIND_INDEX_BACKFILL_META_KEY = 'guest_blind_index_backfill';
const BLIND_INDEX_BACKFILL_DONE = 'done';
/** Guests examined per request while the backfill runs; the cursor moves on whether or not they were readable. */
const BLIND_INDEX_BACKFILL_WINDOW = 500;
/** Guests decrypted and hashed per request while the backfill runs (what the old per-request scan did). */
const BLIND_INDEX_BACKFILL_PROCESS_CAP = 25;

/** Fixed inventory for purge VERIFY — the DO SQLite authorizer rejects dynamic table identifiers (SQLITE_AUTH); same pattern as PropertyDO. */
const ORG_PURGE_INVENTORY_TABLES = [
  'alarm_schedule',
  'data_key',
  'form_c_access',
  'form_c_person',
  'guest',
  'guest_blind_index',
  'guest_consent',
  'guest_document',
  'guest_document_access',
  'guest_property',
  'head_office_row',
  'invoice_buyer_snapshot',
  'idempotency',
  'member',
  'operational_config',
  'operational_config_audit',
  'outbox',
  'property_member',
  'property_ref',
  'roster',
  'roster_kind',
  'roster_property',
] as const;

/** Literal SQL only — each FROM target is a string constant for the DO authorizer. */
function countOrgInventoryRows(sql: DurableObjectState['storage']['sql']): number {
  const row = sql
    .exec(
      `SELECT
      (SELECT COUNT(*) FROM alarm_schedule) +
      (SELECT COUNT(*) FROM data_key) +
      (SELECT COUNT(*) FROM form_c_access) +
      (SELECT COUNT(*) FROM form_c_person) +
      (SELECT COUNT(*) FROM guest) +
      (SELECT COUNT(*) FROM guest_blind_index) +
      (SELECT COUNT(*) FROM guest_consent) +
      (SELECT COUNT(*) FROM guest_document) +
      (SELECT COUNT(*) FROM guest_document_access) +
      (SELECT COUNT(*) FROM guest_property) +
      (SELECT COUNT(*) FROM head_office_row) +
      (SELECT COUNT(*) FROM invoice_buyer_snapshot) +
      (SELECT COUNT(*) FROM idempotency) +
      (SELECT COUNT(*) FROM member) +
      (SELECT COUNT(*) FROM operational_config) +
      (SELECT COUNT(*) FROM operational_config_audit) +
      (SELECT COUNT(*) FROM outbox) +
      (SELECT COUNT(*) FROM property_member) +
      (SELECT COUNT(*) FROM property_ref) +
      (SELECT COUNT(*) FROM roster) +
      (SELECT COUNT(*) FROM roster_kind) +
      (SELECT COUNT(*) FROM roster_property) AS n`,
    )
    .toArray() as Array<{ n: number }>;
  return Number(row[0]?.n ?? 0);
}

function operationalConfigKeyWritable(key: string): boolean {
  if (!(OPERATIONAL_CONFIG_ALLOWLIST as readonly string[]).includes(key)) return false;
  const entry = getConfigEntry(key);
  if (!entry || entry.class !== 'OPERATIONAL' || entry.scope !== 'property') return false;
  return true;
}

function parseNamedListOrThrow(value: unknown) {
  const parsed = NamedList.safeParse(value);
  if (parsed.success) return parsed.data;
  const limitExceeded = parsed.error.issues.some(
    (i) => i.code === 'too_big' && (i.type === 'array' || i.path.length === 0),
  );
  throw new Error(limitExceeded ? LIMIT_EXCEEDED : VALIDATION_ERROR);
}

export class OrgDO extends DurableObject<PmsEnv> {
  private vaultPromise: Promise<PiiVault> | null = null;
  private blindIndexKeyPromise: Promise<CryptoKey> | null = null;
  /** Memo of the `done` meta row: once true, list and search never look at it again. */
  private guestBlindIndexBackfillDone = false;
  private legalKeyPromise: Promise<CryptoKey> | null = null;
  private readonly entitlementCache = new EntitlementDoCache();
  private readonly scheduler: AlarmScheduler;
  private lanes = new LaneGuard();
  private transportBlockedForTest = false;
  private denyGuestReadForTest = false;
  private guestReadRpcCountForTest = 0;

  constructor(ctx: DurableObjectState, env: PmsEnv) {
    super(ctx, env);
    this.scheduler = new AlarmScheduler(ctx.storage.sql, ctx.storage);
    // DO constructor: blockConcurrencyWhile bootstraps schema before first request.
    void ctx.blockConcurrencyWhile(async () => {
      migrateSql(ctx.storage.sql, [...ORG_MIGRATIONS]);
      ctx.storage.sql.exec(`PRAGMA foreign_keys = ON`);
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS __meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      );
      // Never-dark: a dropped storage alarm with schedule rows still present is re-armed on wake.
      await this.scheduler.ensureArmed();
    });
  }

  private async vault(): Promise<PiiVault> {
    const orgId = this.getOrgIdSync();
    if (!orgId) throw new Error('org_id unset');
    if (!this.vaultPromise) {
      const hex = this.env.HOSPAI_ORG_MASTER_KEY;
      if (!hex) throw new Error('HOSPAI_ORG_MASTER_KEY unset');
      this.vaultPromise = (async () => {
        const legacyPlatformWrap = await importMasterKeyHex(hex);
        const orgWrap = await deriveOrgWrapKeyHex(hex, orgId);
        return new PiiVault(
          { legacyPlatformWrap, orgWrap },
          new SqlKeyStore(this.ctx.storage.sql),
        );
      })();
    }
    return this.vaultPromise;
  }

  private async blindIndexKey(): Promise<CryptoKey> {
    const orgId = this.getOrgIdSync();
    if (!orgId) throw new Error('org_id unset');
    if (!this.blindIndexKeyPromise) {
      const hex = this.env.HOSPAI_ORG_MASTER_KEY;
      if (!hex) throw new Error('HOSPAI_ORG_MASTER_KEY unset');
      this.blindIndexKeyPromise = deriveOrgBlindIndexKeyHex(hex, orgId);
    }
    return this.blindIndexKeyPromise;
  }

  private async legalRetentionKey(): Promise<CryptoKey> {
    const orgId = this.getOrgIdSync();
    if (!orgId) throw new Error('org_id_unset');
    if (!this.legalKeyPromise) {
      const hex = this.env.HOSPAI_ORG_MASTER_KEY;
      if (!hex) throw new Error('HOSPAI_ORG_MASTER_KEY unset');
      this.legalKeyPromise = deriveOrgLegalRetentionKeyHex(hex, orgId);
    }
    return this.legalKeyPromise;
  }

  private readGuestSettingsSync(): GuestSettings {
    return this.readGuestSettingsRowSync().value;
  }

  /** Stored org guest rules plus their version (0 = never saved, defaults apply). */
  private readGuestSettingsRowSync(): { value: GuestSettings; version: number } {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT value_json, version FROM operational_config WHERE property_id = ? AND key = ?`,
        ORG_CONFIG_ROW,
        GUEST_SETTINGS_KEY,
      )
      .toArray() as Array<{ value_json: string; version: number }>;
    const row = rows[0];
    if (!row) return { value: { ...DEFAULT_GUEST_SETTINGS }, version: 0 };
    try {
      return { value: parseStoredGuestSettings(JSON.parse(row.value_json) as unknown), version: row.version };
    } catch {
      return { value: { ...DEFAULT_GUEST_SETTINGS }, version: row.version };
    }
  }

  /** Live guest at this property with the same blind-index hash. Excludes `excludeGuestId`. */
  private findPropertyGuestByBlindIndexSync(
    propertyId: string,
    kind: 'email' | 'phone',
    hash: Uint8Array,
    excludeGuestId: string,
  ): string | null {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT g.guest_id AS guest_id
         FROM guest_blind_index bi
         INNER JOIN guest g ON g.guest_id = bi.guest_id AND g.erased_at IS NULL
         INNER JOIN guest_property gp ON gp.guest_id = g.guest_id AND gp.property_id = ?
         WHERE bi.kind = ? AND bi.index_hash = ? AND bi.guest_id != ?
         LIMIT 1`,
        propertyId,
        kind,
        hash,
        excludeGuestId,
      )
      .toArray() as Array<{ guest_id: string }>;
    return rows[0]?.guest_id ?? null;
  }

  private replaceGuestBlindIndexSync(
    guestId: string,
    rows: Array<{ kind: BlindIndexKind; hash: Uint8Array }>,
  ): void {
    this.ctx.storage.sql.exec(`DELETE FROM guest_blind_index WHERE guest_id = ?`, guestId);
    for (const row of rows) {
      this.ctx.storage.sql.exec(
        `INSERT INTO guest_blind_index (guest_id, kind, index_hash) VALUES (?, ?, ?)`,
        guestId,
        row.kind,
        row.hash,
      );
    }
  }

  private deleteGuestBlindIndexSync(guestId: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM guest_blind_index WHERE guest_id = ?`, guestId);
  }

  private upsertGuestPropertySync(guestId: string, propertyId: string, now: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO guest_property (guest_id, property_id, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT (guest_id, property_id) DO NOTHING`,
      guestId,
      propertyId,
      now,
    );
  }

  private upsertRosterPropertySync(staffId: string, propertyId: string, now: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO roster_property (staff_id, property_id, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT (staff_id, property_id) DO NOTHING`,
      staffId,
      propertyId,
      now,
    );
  }

  private isGuestLinkedToPropertySync(guestId: string, propertyId: string): boolean {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT 1 AS one FROM guest_property WHERE guest_id = ? AND property_id = ? LIMIT 1`,
        guestId,
        propertyId,
      )
      .toArray();
    return rows.length > 0;
  }

  private isStaffLinkedToPropertySync(staffId: string, propertyId: string): boolean {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT 1 AS one FROM roster_property WHERE staff_id = ? AND property_id = ? LIMIT 1`,
        staffId,
        propertyId,
      )
      .toArray();
    return rows.length > 0;
  }

  private async hashesForSearchQuery(
    q: string,
  ): Promise<Array<{ kind: BlindIndexKind; hash: Uint8Array }>> {
    const key = await this.blindIndexKey();
    if (q.includes('@')) {
      const email = normalizeBlindIndexValue('email', q);
      if (!email) return [];
      return [{ kind: 'email', hash: await blindIndexHash(key, 'email', email) }];
    }
    if (SEARCH_PHONE_RE.test(q)) {
      const phone = normalizeBlindIndexValue('phone', q);
      if (!phone) return [];
      return [{ kind: 'phone', hash: await blindIndexHash(key, 'phone', phone) }];
    }
    const rows: Array<{ kind: BlindIndexKind; hash: Uint8Array }> = [];
    const name = normalizeBlindIndexValue('name', q);
    if (name) {
      rows.push({ kind: 'name', hash: await blindIndexHash(key, 'name', name) });
      const seen = new Set<string>();
      for (const token of name.split(' ')) {
        const normalized = normalizeBlindIndexValue('name_token', token);
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        rows.push({ kind: 'name_token', hash: await blindIndexHash(key, 'name_token', normalized) });
      }
    }
    return rows;
  }

  /**
   * One-off backfill of blind-index rows for guests created before the index existed. Every write
   * path keeps the index itself (create and update replace the rows, erase and `clearGuestProfileBlobs`
   * delete them), so a guest created now never needs this. The backfill walks `guest` by rowid from a
   * persisted cursor, decrypting at most `BLIND_INDEX_BACKFILL_PROCESS_CAP` unindexed guests and
   * examining at most `BLIND_INDEX_BACKFILL_WINDOW` per request, and stores `done` when it reaches the
   * end of the table. After that, list and search read one memoised flag and nothing else. A guest the
   * walk has passed is not looked at again: one whose profile has nothing to index stays without rows,
   * and one whose profile cannot be decrypted has nothing to index until its next update.
   */
  private async backfillGuestBlindIndex(): Promise<void> {
    if (this.guestBlindIndexBackfillDone) return;
    const metaRows = this.ctx.storage.sql
      .exec(`SELECT value FROM __meta WHERE key = ?`, GUEST_BLIND_INDEX_BACKFILL_META_KEY)
      .toArray() as Array<{ value: string }>;
    const stored = metaRows[0]?.value;
    if (stored === BLIND_INDEX_BACKFILL_DONE) {
      this.guestBlindIndexBackfillDone = true;
      return;
    }
    const cursor = stored === undefined ? 0 : Number(stored);

    const window = this.ctx.storage.sql
      .exec(
        `SELECT g.rowid AS rid, g.guest_id AS guest_id,
                (g.erased_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM guest_blind_index bi WHERE bi.guest_id = g.guest_id)) AS missing
           FROM guest g
          WHERE g.rowid > ?
          ORDER BY g.rowid
          LIMIT ?`,
        Number.isFinite(cursor) ? cursor : 0,
        BLIND_INDEX_BACKFILL_WINDOW,
      )
      .toArray() as Array<{ rid: number; guest_id: string; missing: number }>;

    let next: string = BLIND_INDEX_BACKFILL_DONE;
    let processed = 0;
    let key: CryptoKey | null = null;
    for (let i = 0; i < window.length; i++) {
      const row = window[i]!;
      if (Number(row.missing) === 1) {
        if (key === null) {
          // A vault that cannot open (missing or wrong platform secret) would make every guest look
          // undecryptable; the walk would then pass them all and store `done`, leaving legacy guests
          // unsearchable for good. Stop without moving the cursor and try again on a later request.
          // Only a guest whose own key is gone (shredded) is passed below.
          try {
            await this.vault();
          } catch {
            return;
          }
          key = await this.blindIndexKey();
        }
        const entry = await this.readGuestEntry(row.guest_id);
        if (entry.ok && !entry.erased) {
          const hashes = await blindIndexRows(key, entry.profile);
          this.ctx.storage.transactionSync(() => {
            this.replaceGuestBlindIndexSync(row.guest_id, hashes);
          });
        }
        processed += 1;
      }
      const reachedCap = processed >= BLIND_INDEX_BACKFILL_PROCESS_CAP;
      if (reachedCap || i === window.length - 1) {
        // A full window or a full batch may leave guests behind; a short window ended the table.
        if (reachedCap || window.length === BLIND_INDEX_BACKFILL_WINDOW) next = String(Number(row.rid));
        break;
      }
    }

    // Only ever forward: a concurrent request may have gone further, or finished.
    this.ctx.storage.sql.exec(
      `INSERT INTO __meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
        WHERE __meta.value != ?
          AND (excluded.value = ? OR CAST(excluded.value AS INTEGER) > CAST(__meta.value AS INTEGER))`,
      GUEST_BLIND_INDEX_BACKFILL_META_KEY,
      next,
      BLIND_INDEX_BACKFILL_DONE,
      BLIND_INDEX_BACKFILL_DONE,
    );
    if (next === BLIND_INDEX_BACKFILL_DONE) this.guestBlindIndexBackfillDone = true;
  }

  private getOrgIdSync(): string | null {
    const rows = this.ctx.storage.sql.exec(`SELECT value FROM __meta WHERE key = 'org_id'`).toArray() as Array<{
      value: string;
    }>;
    return rows[0]?.value ?? null;
  }

  async ensureMetaOrgId(orgId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO __meta (key, value) VALUES ('org_id', ?) ON CONFLICT(key) DO NOTHING`,
      orgId,
    );
    await this.ensureOutboxScheduleIfAbsent();
    await this.ensureRetentionScheduleIfAbsent();
  }

  async getSchemaVersion(): Promise<number> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT COALESCE(MAX(version), 0) AS v FROM schema_version`)
      .toArray() as Array<{ v: number }>;
    return Number(rows[0]?.v ?? 0);
  }

  /** First-write outbox sweep schedule — idempotent. */
  async ensureOutboxScheduleIfAbsent(): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT 1 AS one FROM alarm_schedule WHERE name = 'outbox' LIMIT 1`)
      .toArray() as Array<{ one: number }>;
    if (rows.length > 0) return;
    this.scheduler.upsertSchedule('outbox', Date.now() + OUTBOX_SWEEP_INTERVAL_MS);
    await this.scheduler.armFromTable();
  }

  /** G3 retention schedule — idempotent; first run one backlog delay out, then daily. */
  async ensureRetentionScheduleIfAbsent(): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT 1 AS one FROM alarm_schedule WHERE name = 'retention' LIMIT 1`)
      .toArray() as Array<{ one: number }>;
    if (rows.length > 0) return;
    this.scheduler.upsertSchedule('retention', Date.now() + RETENTION_BACKLOG_DELAY_MS);
    await this.scheduler.armFromTable();
  }

  private assertUnsafeLocal(helper: string): void {
    if (this.env.HOSPAI_UNSAFE_LOCAL !== '1') {
      throw new Error(`${helper} requires HOSPAI_UNSAFE_LOCAL=1 (local only)`);
    }
  }

  private assertRpcAvailable(): void {
    if (this.transportBlockedForTest) {
      throw new Error(ORG_DO_TRANSPORT_BLOCKED_MESSAGE);
    }
  }

  async setTransportBlockedForTest(blocked: boolean): Promise<void> {
    this.assertUnsafeLocal('setTransportBlockedForTest');
    this.transportBlockedForTest = blocked;
  }

  /** Vitest only: `guests:read` answers forbidden while reservations routes still pass. */
  async setDenyGuestReadForTest(deny: boolean): Promise<void> {
    this.assertUnsafeLocal('setDenyGuestReadForTest');
    this.denyGuestReadForTest = deny;
  }

  async resetGuestReadRpcCountForTest(): Promise<void> {
    this.assertUnsafeLocal('resetGuestReadRpcCountForTest');
    this.guestReadRpcCountForTest = 0;
  }

  async getGuestReadRpcCountForTest(): Promise<number> {
    this.assertUnsafeLocal('getGuestReadRpcCountForTest');
    return this.guestReadRpcCountForTest;
  }

  private async readGuestEntry(
    guestId: string,
  ): Promise<
    | { ok: true; guestId: string; erased: false; profile: GuestProfile }
    | { ok: true; guestId: string; erased: true; profile: null }
    | { ok: false; guestId: string; error: typeof GUEST_NOT_FOUND }
    | { ok: false; guestId: string; error: typeof DECRYPT_UNRESOLVED }
  > {
    const rows = this.ctx.storage.sql
      .exec(`SELECT pii_key_id, profile_cipher, profile_iv, erased_at FROM guest WHERE guest_id = ?`, guestId)
      .toArray() as unknown as Array<{
      pii_key_id: string;
      profile_cipher: Uint8Array;
      profile_iv: Uint8Array;
      erased_at: number | null;
    }>;
    const guest = rows[0];
    if (!guest) return { ok: false, guestId, error: GUEST_NOT_FOUND };
    if (guest.erased_at != null) return { ok: true, guestId, erased: true, profile: null };
    try {
      const vault = await this.vault();
      const profile = await vault.decryptGuestProfile(
        guest.pii_key_id,
        guest.profile_cipher,
        guest.profile_iv,
      );
      return { ok: true, guestId, erased: false, profile };
    } catch {
      return { ok: false, guestId, error: DECRYPT_UNRESOLVED };
    }
  }

  private outboxSourceSync(): EventSource {
    const id = this.getOrgIdSync();
    if (!id) throw new Error('org_id_unset');
    return { do: 'org', id };
  }

  private appendOrgOutbox(row: {
    eventId: string;
    eventType: string;
    payload: unknown;
  }): void {
    appendOutbox(this.ctx.storage.sql, { ...row, source: this.outboxSourceSync() });
  }

  private outboxAlarmContext(): OutboxAlarmContext {
    return {
      sql: this.ctx.storage.sql,
      tags: { orgId: this.getOrgIdSync() ?? undefined },
      lanes: this.lanes,
      upsertOutboxSchedule: (nextRunAt) => this.scheduler.upsertSchedule('outbox', nextRunAt),
    };
  }

  private rescheduleOutboxAfterFlush(flushed: number, backlog: boolean): void {
    const delay =
      flushed === 0 ? OUTBOX_SWEEP_INTERVAL_MS : backlog ? OUTBOX_BACKLOG_DELAY_MS : OUTBOX_SWEEP_INTERVAL_MS;
    this.scheduler.upsertSchedule('outbox', Date.now() + delay);
  }

  private async flushOutboxToQueue(
    drainOpts?: { maxMessages?: number; maxBytes?: number },
  ): Promise<{ flushed: number; backlog: boolean; rows: OutboxRow[] }> {
    const source = this.outboxSourceSync();
    return this.flushOutbox(async (batch) => {
      await this.env.EVENTS_QUEUE.sendBatch(batch.map((row) => toQueueBatchEntry(row, source)));
    }, drainOpts);
  }

  async alarm(): Promise<void> {
    await this.ensureRetentionScheduleIfAbsent();
    await this.scheduler.run({
      outbox: async () => {
        await runOutboxAlarmStep(
          this.outboxAlarmContext(),
          () => this.flushOutboxToQueue(),
          (flushed, backlog) => this.rescheduleOutboxAfterFlush(flushed, backlog),
        );
      },
      retention: async () => {
        const now = Date.now();
        const result = sweepRetentionSync(this.ctx.storage.sql, now);
        this.scheduler.upsertSchedule('retention', nextRetentionRunAt(now, result.more));
      },
    });
  }

  /** Test helper (unsafe-local only): replace LaneGuard (e.g. quietMs override or reset admission state). */
  async resetLaneGuardForTest(opts?: LaneGuardOptions): Promise<void> {
    this.assertUnsafeLocal('resetLaneGuardForTest');
    this.lanes = new LaneGuard(opts);
  }

  async getLaneGuardLastInteractiveAtForTest(): Promise<number> {
    this.assertUnsafeLocal('getLaneGuardLastInteractiveAtForTest');
    return this.lanes.getLastInteractiveAt();
  }

  async countGuestBlindIndexForTest(guestId: string): Promise<number> {
    this.assertUnsafeLocal('countGuestBlindIndexForTest');
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS c FROM guest_blind_index WHERE guest_id = ?`, guestId)
      .toArray() as Array<{ c: number }>;
    return Number(rows[0]?.c ?? 0);
  }

  async verifyGuestKeyShredded(
    guestId: string,
  ): Promise<{ ok: true; shredded: boolean } | { ok: false; error: typeof GUEST_NOT_FOUND }> {
    this.assertRpcAvailable();
    const guests = this.ctx.storage.sql
      .exec(`SELECT pii_key_id FROM guest WHERE guest_id = ?`, guestId)
      .toArray() as Array<{ pii_key_id: string }>;
    const guest = guests[0];
    if (!guest) return { ok: false, error: GUEST_NOT_FOUND };
    const keys = this.ctx.storage.sql
      .exec(
        `SELECT shredded_at, length(wrapped_key) AS key_len FROM data_key WHERE pii_key_id = ?`,
        guest.pii_key_id,
      )
      .toArray() as Array<{ shredded_at: number | null; key_len: number }>;
    const key = keys[0];
    if (!key) return { ok: true, shredded: false };
    const shredded = key.shredded_at != null && Number(key.key_len) === 0;
    return { ok: true, shredded };
  }

  async shredRemainingGuestKeys(): Promise<
    { ok: true; shredded: number } | { ok: false; error: typeof BULK_NOT_ADMITTED }
  > {
    this.assertRpcAvailable();
    if (!this.lanes.admitBackground()) {
      return { ok: false, error: BULK_NOT_ADMITTED };
    }
    const keyStore = new SqlKeyStore(this.ctx.storage.sql);
    const rows = this.ctx.storage.sql
      .exec(`SELECT pii_key_id FROM data_key WHERE shredded_at IS NULL`)
      .toArray() as Array<{ pii_key_id: string }>;
    let shredded = 0;
    for (const { pii_key_id } of rows) {
      if (keyStore.shred(pii_key_id)) shredded += 1;
    }
    return { ok: true, shredded };
  }

  async clearGuestProfileBlobs(
    guestId: string,
  ): Promise<{ ok: true } | { ok: false; error: typeof BULK_NOT_ADMITTED }> {
    this.assertRpcAvailable();
    if (!this.lanes.admitBackground()) {
      return { ok: false, error: BULK_NOT_ADMITTED };
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.deleteGuestBlindIndexSync(guestId);
      this.ctx.storage.sql.exec(
        `UPDATE guest SET profile_cipher = x'', profile_iv = x'', updated_at = ? WHERE guest_id = ?`,
        now,
        guestId,
      );
    });
    return { ok: true };
  }

  async purgeStorageForTenant(): Promise<
    { ok: true; deletedApprox: number } | { ok: false; error: typeof BULK_NOT_ADMITTED }
  > {
    this.assertRpcAvailable();
    if (!this.lanes.admitBackground()) {
      return { ok: false, error: BULK_NOT_ADMITTED };
    }
    const deletedApprox = await this.countNonBookkeepingRows();
    await this.ctx.storage.deleteAll();
    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      // ignore
    }
    return { ok: true, deletedApprox };
  }

  async countNonBookkeepingRows(): Promise<number> {
    this.assertRpcAvailable();
    const schemaPresent =
      (
        this.ctx.storage.sql
          .exec(`SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name = 'schema_version'`)
          .toArray() as Array<{ one: number }>
      ).length > 0;
    if (!schemaPresent) return 0;

    const bookkeeping = new Set(['schema_version', '__cf_kv', '__meta', 'sqlite_sequence', '_cf_METADATA']);
    const present = (
      this.ctx.storage.sql
        .exec(`SELECT name FROM sqlite_master WHERE type='table'`)
        .toArray() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const name of present) {
      if (bookkeeping.has(name) || name.startsWith('sqlite_') || name.startsWith('_cf')) continue;
      if (!(ORG_PURGE_INVENTORY_TABLES as readonly string[]).includes(name)) {
        throw new Error(`unexpected_table:${name}`);
      }
    }
    return countOrgInventoryRows(this.ctx.storage.sql);
  }

  /** Test helper (unsafe-local only): invoke `alarm()` directly. */
  async triggerAlarmForTest(): Promise<void> {
    this.assertUnsafeLocal('triggerAlarmForTest');
    return this.alarm();
  }

  /** Test helper: read a raw `alarm_schedule` row. */
  async getAlarmSchedule(name: string): Promise<{ nextRunAt: number; lastError: string | null } | null> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT next_run_at, last_error FROM alarm_schedule WHERE name = ?`, name)
      .toArray() as Array<{ next_run_at: number; last_error: string | null }>;
    const row = rows[0];
    if (!row) return null;
    return { nextRunAt: row.next_run_at, lastError: row.last_error };
  }

  /** Test helper (unsafe-local only): force a raw `alarm_schedule.next_run_at`. */
  async setAlarmScheduleForTest(name: string, nextRunAt: number): Promise<void> {
    this.assertUnsafeLocal('setAlarmScheduleForTest');
    this.scheduler.upsertSchedule(name, nextRunAt);
  }

  async outboxUnackedCount(): Promise<number> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS c FROM outbox WHERE acked = 0`)
      .toArray() as Array<{ c: number }>;
    return Number(rows[0]?.c ?? 0);
  }

  async getOutboxBacklog(): Promise<{ unackedCount: number; oldestCreatedAt: number | null }> {
    return outboxBacklogSnapshot(this.ctx.storage.sql);
  }

  async drainOutboxBatch(opts?: { maxMessages?: number; maxBytes?: number }): Promise<OutboxRow[]> {
    return drainOutbox(this.ctx.storage.sql, { ...opts, source: this.outboxSourceSync() }).rows;
  }

  async ackOutboxThrough(seq: number): Promise<void> {
    ackOutboxThroughSql(this.ctx.storage.sql, seq);
  }

  async flushOutbox(
    deliver?: (batch: OutboxRow[]) => Promise<void>,
    drainOpts?: { maxMessages?: number; maxBytes?: number },
  ): Promise<{ flushed: number; backlog: boolean; rows: OutboxRow[] }> {
    const { rows: batch, backlog } = drainOutbox(this.ctx.storage.sql, {
      source: this.outboxSourceSync(),
      ...drainOpts,
    });
    if (batch.length === 0) return { flushed: 0, backlog: false, rows: [] };
    if (deliver) await deliver(batch);
    ackOutboxThroughSql(this.ctx.storage.sql, batch[batch.length - 1]!.seq);
    return { flushed: batch.length, backlog, rows: batch };
  }

  private async gateCoreEntitlement(
    orgId: string,
  ): Promise<{ ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE } | null> {
    const result = await assertEntitled(this.env, this.entitlementCache, orgId, 'pms.core');
    if (!result.ok) return result;
    return null;
  }

  /** System actor short-circuits (no replay path reaches guest commands today; kept for PropertyDO symmetry). */
  private async gatePermission(
    actor: ActorContext,
    propertyId: string,
    permission: Permission,
  ): Promise<{ ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH } | null> {
    if (actor.kind === 'system') return null;
    // R7.1 D5: an operator is never a tenant member and never passes a tenant permission.
    if (actor.kind === 'operator') return { ok: false, error: FORBIDDEN };

    if (this.denyGuestReadForTest && permission === 'guests:read') {
      return { ok: false, error: FORBIDDEN };
    }

    const result = await this.assertPermission({ userId: actor.userId, propertyId, permission });
    if (!result.ok) return { ok: false, error: result.error };
    return null;
  }

  async ensureMember(userId: string, role: 'owner' | 'admin' | 'staff' = 'owner'): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO member (user_id, role, created_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO NOTHING`,
      userId,
      role,
      Date.now(),
    );
  }

  async getMemberRole(userId: string): Promise<OrgRole | null> {
    const row = this.ctx.storage.sql
      .exec(`SELECT role FROM member WHERE user_id = ?`, userId)
      .toArray()[0] as { role: string } | undefined;
    if (!row) return null;
    return row.role as OrgRole;
  }

  async getEffectiveRole(userId: string, propertyId: string | null): Promise<OrgRole | null> {
    const orgRole = await this.getMemberRole(userId);
    // Org scope — never consult property_member overrides.
    if (!propertyId) return orgRole;

    const row = this.ctx.storage.sql
      .exec(`SELECT role FROM property_member WHERE user_id = ? AND property_id = ?`, userId, propertyId)
      .toArray()[0] as { role: string } | undefined;
    if (orgRole) return (row?.role as OrgRole | undefined) ?? orgRole;
    return (row?.role as OrgRole | undefined) ?? null;
  }

  async assertPermission(input: {
    userId: string;
    propertyId: string | null;
    permission: Permission;
  }): Promise<
    | { ok: true; role: OrgRole }
    | { ok: false; error: 'not_member' | 'forbidden' | 'scope_mismatch' }
  > {
    if (isOrgScopedPermission(input.permission) && input.propertyId !== null) {
      return { ok: false, error: SCOPE_MISMATCH };
    }
    if (isPropertyScopedPermission(input.permission) && input.propertyId === null) {
      return { ok: false, error: SCOPE_MISMATCH };
    }

    const role = await this.getEffectiveRole(input.userId, input.propertyId);
    if (!role) return { ok: false, error: NOT_MEMBER };
    if (!ROLE_GRANTS[role].includes(input.permission)) {
      return { ok: false, error: 'forbidden' };
    }
    return { ok: true, role };
  }

  async readPropertyMe(
    actor: ActorContext,
    propertyId: string,
  ): Promise<
    | {
        ok: true;
        role: OrgRole;
        permissions: PropertyScopedPermission[];
        orgPermissions: OrgScopedPermission[];
      }
    | { ok: false; error: 'not_member' }
  > {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };

    const role = await this.getEffectiveRole(actor.userId, propertyId);
    if (!role) return { ok: false, error: 'not_member' };

    const grants = ROLE_GRANTS[role];
    return {
      ok: true,
      role,
      permissions: grants.filter(isPropertyScopedPermission),
      orgPermissions: grants.filter(isOrgScopedPermission),
    };
  }

  async upsertPropertyMember(
    userId: string,
    propertyId: string,
    role: OrgRole,
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO property_member (user_id, property_id, role, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, property_id) DO UPDATE SET role = excluded.role`,
      userId,
      propertyId,
      role,
      Date.now(),
    );
  }

  async listOrgMembers(
    actor: ActorContext,
  ): Promise<
    | {
        ok: true;
        members: Array<{
          userId: string;
          role: OrgRole;
          createdAt: number;
          updatedAt: number | null;
        }>;
      }
    | { ok: false; error: MembershipError }
  > {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };
    const gate = await this.assertPermission({
      userId: actor.userId,
      propertyId: null,
      permission: 'org:manage',
    });
    if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? 'forbidden' : gate.error };

    const rows = this.ctx.storage.sql
      .exec(
        `SELECT user_id, role, created_at, updated_at FROM member ORDER BY created_at ASC, user_id ASC`,
      )
      .toArray() as Array<{
      user_id: string;
      role: string;
      created_at: number;
      updated_at: number | null;
    }>;
    return {
      ok: true,
      members: rows.map((r) => ({
        userId: r.user_id,
        role: r.role as OrgRole,
        createdAt: r.created_at,
        updatedAt: r.updated_at ?? r.created_at,
      })),
    };
  }

  async setOrgMember(
    actor: ActorContext,
    input: { targetUserId: string; role: OrgRole; mode: 'create' | 'update' },
  ): Promise<
    | { ok: true; userId: string; role: OrgRole; previousRole?: OrgRole }
    | { ok: false; error: 'already_member'; role: OrgRole }
    | { ok: false; error: Exclude<MembershipError, 'already_member'> | typeof INTERNAL_ERROR }
  > {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };
    if (!isOrgRole(input.role)) return { ok: false, error: 'invalid_role' };

    try {
      const gate = await this.assertPermission({
        userId: actor.userId,
        propertyId: null,
        permission: 'org:manage',
      });
      if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? 'forbidden' : gate.error };

      const callerRole = await this.getMemberRole(actor.userId);
      if (!callerRole) return { ok: false, error: 'not_member' };

      const orgId = this.getOrgIdSync();
      if (!orgId) return { ok: false, error: 'forbidden' };

      return this.ctx.storage.transactionSync(() => {
        const existing = this.ctx.storage.sql
          .exec(`SELECT role FROM member WHERE user_id = ?`, input.targetUserId)
          .toArray()[0] as { role: string } | undefined;

        if (input.mode === 'create') {
          if (existing) {
            return {
              ok: false as const,
              error: 'already_member' as const,
              role: existing.role as OrgRole,
            };
          }
          const rankErr = assertOrgRankAllowed(callerRole, input.role, null, {
            actorUserId: actor.userId,
            targetUserId: input.targetUserId,
          });
          if (rankErr) return { ok: false as const, error: rankErr };
          const now = Date.now();
          this.ctx.storage.sql.exec(
            `INSERT INTO member (user_id, role, created_at, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?)`,
            input.targetUserId,
            input.role,
            now,
            now,
            actor.userId,
          );
          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'staff.changed',
            payload: {
              orgId,
              actorUserId: actor.userId,
              targetUserId: input.targetUserId,
              action: 'added',
              role: input.role,
              propertyId: null,
              createdAt: now,
            },
          });
          return { ok: true as const, userId: input.targetUserId, role: input.role };
        }

        if (!existing) return { ok: false as const, error: 'not_member' as const };
        const previousRole = existing.role as OrgRole;
        if (previousRole === input.role) {
          return {
            ok: true as const,
            userId: input.targetUserId,
            role: input.role,
            previousRole,
          };
        }
        const rankErr = assertOrgRankAllowed(callerRole, input.role, previousRole, {
          actorUserId: actor.userId,
          targetUserId: input.targetUserId,
        });
        if (rankErr) return { ok: false as const, error: rankErr };
        if (previousRole === 'owner' && wouldLeaveZeroOwners(this.ctx.storage.sql, input.targetUserId)) {
          return { ok: false as const, error: 'last_owner' as const };
        }
        const now = Date.now();
        this.ctx.storage.sql.exec(
          `UPDATE member SET role = ?, updated_at = ?, updated_by = ? WHERE user_id = ?`,
          input.role,
          now,
          actor.userId,
          input.targetUserId,
        );
        this.appendOrgOutbox({
          eventId: crypto.randomUUID(),
          eventType: 'staff.changed',
          payload: {
            orgId,
            actorUserId: actor.userId,
            targetUserId: input.targetUserId,
            action: 'updated',
            role: input.role,
            previousRole,
            propertyId: null,
            createdAt: now,
          },
        });
        return {
          ok: true as const,
          userId: input.targetUserId,
          role: input.role,
          previousRole,
        };
      });
    } catch (e) {
      const mapped = mapOrgCommandError(e);
      if (mapped) {
        return mapped as { ok: false; error: Exclude<MembershipError, 'already_member'> | typeof INTERNAL_ERROR };
      }
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async removeOrgMember(
    actor: ActorContext,
    targetUserId: string,
  ): Promise<{ ok: true; userId: string } | { ok: false; error: MembershipMutationError }> {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };

    try {
      const gate = await this.assertPermission({
        userId: actor.userId,
        propertyId: null,
        permission: 'org:manage',
      });
      if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? 'forbidden' : gate.error };

      const callerRole = await this.getMemberRole(actor.userId);
      if (!callerRole) return { ok: false, error: 'not_member' };

      const orgId = this.getOrgIdSync();
      if (!orgId) return { ok: false, error: 'forbidden' };

      return this.ctx.storage.transactionSync(() => {
        const existing = this.ctx.storage.sql
          .exec(`SELECT role FROM member WHERE user_id = ?`, targetUserId)
          .toArray()[0] as { role: string } | undefined;
        if (!existing) return { ok: false as const, error: 'not_member' as const };
        const previousRole = existing.role as OrgRole;

        const rankErr = assertOrgRankAllowed(callerRole, previousRole, previousRole, {
          actorUserId: actor.userId,
          targetUserId,
          removing: true,
        });
        if (rankErr) return { ok: false as const, error: rankErr };

        if (previousRole === 'owner' && wouldLeaveZeroOwners(this.ctx.storage.sql, targetUserId)) {
          return { ok: false as const, error: 'last_owner' as const };
        }

        const overrides = this.ctx.storage.sql
          .exec(`SELECT property_id, role FROM property_member WHERE user_id = ?`, targetUserId)
          .toArray() as Array<{ property_id: string; role: string }>;

        const now = Date.now();
        this.ctx.storage.sql.exec(`DELETE FROM member WHERE user_id = ?`, targetUserId);
        this.ctx.storage.sql.exec(`DELETE FROM property_member WHERE user_id = ?`, targetUserId);

        this.appendOrgOutbox({
          eventId: crypto.randomUUID(),
          eventType: 'staff.changed',
          payload: {
            orgId,
            actorUserId: actor.userId,
            targetUserId,
            action: 'removed',
            role: previousRole,
            previousRole,
            propertyId: null,
            createdAt: now,
          },
        });
        for (const o of overrides) {
          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'staff.changed',
            payload: {
              orgId,
              actorUserId: actor.userId,
              targetUserId,
              action: 'removed',
              role: o.role,
              previousRole: o.role,
              propertyId: o.property_id,
              createdAt: now,
            },
          });
        }
        return { ok: true as const, userId: targetUserId };
      });
    } catch (e) {
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped as { ok: false; error: MembershipMutationError };
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async listPropertyMembers(
    actor: ActorContext,
    propertyId: string,
  ): Promise<
    | {
        ok: true;
        members: Array<{
          userId: string;
          role: OrgRole;
          createdAt: number;
          updatedAt: number | null;
          hasOrgRole: boolean;
        }>;
      }
    | { ok: false; error: MembershipError }
  > {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };
    const gate = await this.assertPermission({
      userId: actor.userId,
      propertyId,
      permission: 'staff:read',
    });
    if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? 'forbidden' : gate.error };

    const rows = this.ctx.storage.sql
      .exec(
        `SELECT pm.user_id, pm.role, pm.created_at, pm.updated_at,
                CASE WHEN m.user_id IS NOT NULL THEN 1 ELSE 0 END AS has_org_role
         FROM property_member pm
         LEFT JOIN member m ON m.user_id = pm.user_id
         WHERE pm.property_id = ?
         ORDER BY pm.created_at ASC, pm.user_id ASC`,
        propertyId,
      )
      .toArray() as Array<{
      user_id: string;
      role: string;
      created_at: number;
      updated_at: number | null;
      has_org_role: number;
    }>;
    return {
      ok: true,
      members: rows.map((r) => ({
        userId: r.user_id,
        role: r.role as OrgRole,
        createdAt: r.created_at,
        updatedAt: r.updated_at ?? r.created_at,
        hasOrgRole: Number(r.has_org_role) === 1,
      })),
    };
  }

  async setPropertyMember(
    actor: ActorContext,
    propertyId: string,
    input: { targetUserId: string; role: OrgRole; mode: 'create' | 'update' },
  ): Promise<
    | { ok: true; userId: string; role: OrgRole; previousRole?: OrgRole }
    | { ok: false; error: 'already_member'; role: OrgRole }
    | { ok: false; error: Exclude<MembershipError, 'already_member'> | typeof INTERNAL_ERROR }
  > {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };
    // admin|staff only — `owner` (and any other value) → invalid_role
    if (input.role !== 'admin' && input.role !== 'staff') return { ok: false, error: 'invalid_role' };

    try {
      const gate = await this.assertPermission({
        userId: actor.userId,
        propertyId,
        permission: 'staff:write',
      });
      if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? 'forbidden' : gate.error };

      const callerRole = await this.getEffectiveRole(actor.userId, propertyId);
      if (!callerRole) return { ok: false, error: 'not_member' };

      const orgId = this.getOrgIdSync();
      if (!orgId) return { ok: false, error: 'forbidden' };

      return this.ctx.storage.transactionSync(() => {
        const existing = this.ctx.storage.sql
          .exec(
            `SELECT role FROM property_member WHERE user_id = ? AND property_id = ?`,
            input.targetUserId,
            propertyId,
          )
          .toArray()[0] as { role: string } | undefined;

        if (input.mode === 'create') {
          if (existing) {
            return {
              ok: false as const,
              error: 'already_member' as const,
              role: existing.role as OrgRole,
            };
          }
          const rankErr = assertPropertyRankAllowed(callerRole, input.role, null, {
            actorUserId: actor.userId,
            targetUserId: input.targetUserId,
          });
          if (rankErr) return { ok: false as const, error: rankErr };
          const now = Date.now();
          this.ctx.storage.sql.exec(
            `INSERT INTO property_member (user_id, property_id, role, created_at, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?)`,
            input.targetUserId,
            propertyId,
            input.role,
            now,
            now,
            actor.userId,
          );
          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'staff.changed',
            payload: {
              orgId,
              actorUserId: actor.userId,
              targetUserId: input.targetUserId,
              action: 'added',
              role: input.role,
              propertyId,
              createdAt: now,
            },
          });
          return { ok: true as const, userId: input.targetUserId, role: input.role };
        }

        if (!existing) return { ok: false as const, error: 'not_member' as const };
        const previousRole = existing.role as OrgRole;
        if (previousRole === input.role) {
          return {
            ok: true as const,
            userId: input.targetUserId,
            role: input.role,
            previousRole,
          };
        }
        const rankErr = assertPropertyRankAllowed(callerRole, input.role, previousRole, {
          actorUserId: actor.userId,
          targetUserId: input.targetUserId,
        });
        if (rankErr) return { ok: false as const, error: rankErr };
        const now = Date.now();
        this.ctx.storage.sql.exec(
          `UPDATE property_member SET role = ?, updated_at = ?, updated_by = ?
           WHERE user_id = ? AND property_id = ?`,
          input.role,
          now,
          actor.userId,
          input.targetUserId,
          propertyId,
        );
        this.appendOrgOutbox({
          eventId: crypto.randomUUID(),
          eventType: 'staff.changed',
          payload: {
            orgId,
            actorUserId: actor.userId,
            targetUserId: input.targetUserId,
            action: 'updated',
            role: input.role,
            previousRole,
            propertyId,
            createdAt: now,
          },
        });
        return {
          ok: true as const,
          userId: input.targetUserId,
          role: input.role,
          previousRole,
        };
      });
    } catch (e) {
      const mapped = mapOrgCommandError(e);
      if (mapped) {
        return mapped as { ok: false; error: Exclude<MembershipError, 'already_member'> | typeof INTERNAL_ERROR };
      }
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async removePropertyMember(
    actor: ActorContext,
    propertyId: string,
    targetUserId: string,
  ): Promise<{ ok: true; userId: string } | { ok: false; error: MembershipMutationError }> {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: 'not_member' };

    try {
      const gate = await this.assertPermission({
        userId: actor.userId,
        propertyId,
        permission: 'staff:write',
      });
      if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? 'forbidden' : gate.error };

      const callerRole = await this.getEffectiveRole(actor.userId, propertyId);
      if (!callerRole) return { ok: false, error: 'not_member' };

      const orgId = this.getOrgIdSync();
      if (!orgId) return { ok: false, error: 'forbidden' };

      return this.ctx.storage.transactionSync(() => {
        const existing = this.ctx.storage.sql
          .exec(
            `SELECT role FROM property_member WHERE user_id = ? AND property_id = ?`,
            targetUserId,
            propertyId,
          )
          .toArray()[0] as { role: string } | undefined;
        if (!existing) return { ok: false as const, error: 'not_member' as const };
        const previousRole = existing.role as OrgRole;

        const rankErr = assertPropertyRankAllowed(callerRole, previousRole, previousRole, {
          actorUserId: actor.userId,
          targetUserId,
          removing: true,
        });
        if (rankErr) return { ok: false as const, error: rankErr };

        const now = Date.now();
        this.ctx.storage.sql.exec(
          `DELETE FROM property_member WHERE user_id = ? AND property_id = ?`,
          targetUserId,
          propertyId,
        );
        this.appendOrgOutbox({
          eventId: crypto.randomUUID(),
          eventType: 'staff.changed',
          payload: {
            orgId,
            actorUserId: actor.userId,
            targetUserId,
            action: 'removed',
            role: previousRole,
            previousRole,
            propertyId,
            createdAt: now,
          },
        });
        return { ok: true as const, userId: targetUserId };
      });
    } catch (e) {
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped as { ok: false; error: MembershipMutationError };
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  /** Test helper (unsafe-local only): remove property-scoped membership. */
  async removePropertyMemberForTest(userId: string, propertyId: string): Promise<void> {
    this.assertUnsafeLocal('removePropertyMemberForTest');
    this.ctx.storage.sql.exec(
      `DELETE FROM property_member WHERE user_id = ? AND property_id = ?`,
      userId,
      propertyId,
    );
  }

  async upsertPropertyRef(input: {
    propertyId: string;
    name: string;
    jurisdiction: string | null;
    timeZone: string;
    status?: string;
  }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO property_ref (property_id, name, jurisdiction, time_zone, status)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(property_id) DO UPDATE SET
         name = excluded.name,
         jurisdiction = excluded.jurisdiction,
         time_zone = excluded.time_zone,
         status = excluded.status`,
      input.propertyId,
      input.name,
      input.jurisdiction,
      input.timeZone,
      input.status ?? 'active',
    );
  }

  /**
   * Update property display name in the OrgDO mirror. Implements catalog
   * `property.update_details` (OrgDO leg). Fingerprint: `{ propertyId, name }`.
   */
  async tryUpdatePropertyDetails(
    actor: ActorContext,
    propertyId: string,
    input: { name: string },
    idem: IdempotencyKey,
  ): Promise<
    | { ok: true; propertyId: string; name: string }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH | typeof IDEM_KEY_REUSED }
    | { ok: false; error: typeof ORG_ID_UNSET | typeof PROPERTY_REF_NOT_FOUND }
    | NonNullable<ReturnType<typeof mapOrgCommandError>>
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'config:write');
    if (permDenied) return permDenied;

    try {
      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const existing = this.ctx.storage.sql
            .exec(
              `SELECT jurisdiction, time_zone, status FROM property_ref WHERE property_id = ?`,
              propertyId,
            )
            .toArray() as Array<{ jurisdiction: string | null; time_zone: string; status: string }>;
          if (!existing[0]) {
            return { ok: false as const, error: PROPERTY_REF_NOT_FOUND };
          }
          this.ctx.storage.sql.exec(
            `UPDATE property_ref SET name = ? WHERE property_id = ?`,
            input.name,
            propertyId,
          );
          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'property.updated',
            payload: { orgId, propertyId, name: input.name },
          });
          return { ok: true as const, propertyId, name: input.name };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async listOperationalConfig(propertyId: string): Promise<{
    ok: true;
    items: Array<{
      key: string;
      value: unknown;
      version: number;
      source: 'stored' | 'default';
    }>;
  }> {
    this.assertRpcAvailable();
    const items = OPERATIONAL_CONFIG_ALLOWLIST.map((key) => {
      const entry = getConfigEntry(key)!;
      const rows = this.ctx.storage.sql
        .exec(
          `SELECT value_json, version FROM operational_config WHERE property_id = ? AND key = ?`,
          propertyId,
          key,
        )
        .toArray() as Array<{ value_json: string; version: number }>;
      const row = rows[0];
      if (!row) {
        return { key, value: entry.default, version: 0, source: 'default' as const };
      }
      return {
        key,
        value: JSON.parse(row.value_json) as unknown,
        version: row.version,
        source: 'stored' as const,
      };
    });
    return { ok: true, items };
  }

  async tryPutOperationalConfig(
    actor: ActorContext,
    propertyId: string,
    input: { key: string; value: unknown; reason: string },
    idem: IdempotencyKey,
  ): Promise<
    | { ok: true; key: string; version: number }
    | { ok: false; error: typeof CONFIG_KEY_NOT_WRITABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH | typeof IDEM_KEY_REUSED }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof ORG_ID_UNSET }
    | NonNullable<ReturnType<typeof mapOrgCommandError>>
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    if (!operationalConfigKeyWritable(input.key)) {
      return { ok: false, error: CONFIG_KEY_NOT_WRITABLE };
    }

    const reason = input.reason.trim();
    if (!reason) return { ok: false, error: VALIDATION_ERROR };

    const permDenied = await this.gatePermission(actor, propertyId, 'settings:configure');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const auditActor =
      actor.kind === 'user'
        ? actor.userId
        : actor.kind === 'operator'
          ? `operator:${actor.operatorId}`
          : `system:${actor.reason}`;

    try {
      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const parsedValue = parseNamedListOrThrow(input.value);

          const existing = this.ctx.storage.sql
            .exec(
              `SELECT value_json, version FROM operational_config WHERE property_id = ? AND key = ?`,
              propertyId,
              input.key,
            )
            .toArray() as Array<{ value_json: string; version: number }>;
          const beforeJson = existing[0]?.value_json ?? null;
          if (beforeJson) {
            const beforeList = JSON.parse(beforeJson) as Array<{ code: string }>;
            const newCodes = new Set(parsedValue.map((e) => e.code));
            for (const entry of beforeList) {
              if (!newCodes.has(entry.code)) {
                throw new Error(CONFIG_CODE_REMOVED);
              }
            }
          }

          const version = (existing[0]?.version ?? 0) + 1;
          const afterJson = JSON.stringify(parsedValue);
          const now = Date.now();

          this.ctx.storage.sql.exec(
            `INSERT INTO operational_config (property_id, key, value_json, version, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(property_id, key) DO UPDATE SET
               value_json = excluded.value_json,
               version = excluded.version,
               updated_at = excluded.updated_at,
               updated_by = excluded.updated_by`,
            propertyId,
            input.key,
            afterJson,
            version,
            now,
            auditActor,
          );
          this.ctx.storage.sql.exec(
            `INSERT INTO operational_config_audit (property_id, key, actor, reason, before_json, after_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            propertyId,
            input.key,
            auditActor,
            reason,
            beforeJson,
            afterJson,
            now,
          );
          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'config.operational_changed',
            payload: { orgId, propertyId, key: input.key, version },
          });
          return { ok: true as const, key: input.key, version };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async readGuestSettings(
    actor: ActorContext,
  ): Promise<
    | { ok: true; value: GuestSettings; version: number }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER }
  > {
    this.assertRpcAvailable();
    if (actor.kind !== 'user') return { ok: false, error: NOT_MEMBER };
    const gate = await this.assertPermission({
      userId: actor.userId,
      propertyId: null,
      permission: 'org:manage',
    });
    if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? FORBIDDEN : gate.error };
    return { ok: true, ...this.readGuestSettingsRowSync() };
  }

  async tryPutGuestSettings(
    actor: ActorContext,
    input: { value: unknown; reason: string },
    idem: IdempotencyKey,
  ): Promise<
    | { ok: true; value: GuestSettings; version: number }
    | { ok: false; error: typeof VALIDATION_ERROR }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof IDEM_KEY_REUSED }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof ORG_ID_UNSET }
    | NonNullable<ReturnType<typeof mapOrgCommandError>>
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const parsed = GuestSettingsSchema.safeParse(input.value);
    if (!parsed.success) return { ok: false, error: VALIDATION_ERROR };

    const reason = input.reason.trim();
    if (!reason) return { ok: false, error: VALIDATION_ERROR };

    if (actor.kind !== 'user') return { ok: false, error: NOT_MEMBER };
    const gate = await this.assertPermission({
      userId: actor.userId,
      propertyId: null,
      permission: 'org:manage',
    });
    if (!gate.ok) return { ok: false, error: gate.error === 'scope_mismatch' ? FORBIDDEN : gate.error };

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const auditActor = actor.userId;
    const value = parsed.data;

    try {
      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const existing = this.ctx.storage.sql
            .exec(
              `SELECT value_json, version FROM operational_config WHERE property_id = ? AND key = ?`,
              ORG_CONFIG_ROW,
              GUEST_SETTINGS_KEY,
            )
            .toArray() as Array<{ value_json: string; version: number }>;
          const beforeJson = existing[0]?.value_json ?? null;
          const version = (existing[0]?.version ?? 0) + 1;
          const afterJson = JSON.stringify(value);
          const now = Date.now();

          this.ctx.storage.sql.exec(
            `INSERT INTO operational_config (property_id, key, value_json, version, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(property_id, key) DO UPDATE SET
               value_json = excluded.value_json,
               version = excluded.version,
               updated_at = excluded.updated_at,
               updated_by = excluded.updated_by`,
            ORG_CONFIG_ROW,
            GUEST_SETTINGS_KEY,
            afterJson,
            version,
            now,
            auditActor,
          );
          this.ctx.storage.sql.exec(
            `INSERT INTO operational_config_audit (property_id, key, actor, reason, before_json, after_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ORG_CONFIG_ROW,
            GUEST_SETTINGS_KEY,
            auditActor,
            reason,
            beforeJson,
            afterJson,
            now,
          );
          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'config.operational_changed',
            payload: { orgId, propertyId: ORG_CONFIG_ROW, key: GUEST_SETTINGS_KEY, version },
          });
          return { ok: true as const, value, version };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async listPropertyRefs(): Promise<
    Array<{
      propertyId: string;
      name: string;
      jurisdiction: string | null;
      timeZone: string;
      status: string;
    }>
  > {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT property_id, name, jurisdiction, time_zone, status FROM property_ref ORDER BY property_id`)
      .toArray() as Array<{
      property_id: string;
      name: string;
      jurisdiction: string | null;
      time_zone: string;
      status: string;
    }>;
    return rows.map((r) => ({
      propertyId: r.property_id,
      name: r.name,
      jurisdiction: r.jurisdiction,
      timeZone: r.time_zone,
      status: r.status,
    }));
  }

  /**
   * Hotels this user can open (R4.4): the properties where `getEffectiveRole` is non-null, in one
   * SQL pass. An org `member` sees every active ref; otherwise only the user's own
   * `property_member` grants. Never used to authorize, only to list.
   */
  async listAccessiblePropertiesFor(
    userId: string,
  ): Promise<Array<{ propertyId: string; name: string; timeZone: string | null }>> {
    this.assertRpcAvailable();
    const isOrgMember = this.ctx.storage.sql
      .exec(`SELECT 1 AS one FROM member WHERE user_id = ?`, userId)
      .toArray()[0];
    const rows = (
      isOrgMember
        ? this.ctx.storage.sql
            .exec(
              `SELECT property_id, name, time_zone FROM property_ref WHERE status = 'active' ORDER BY name, property_id`,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec(
              `SELECT pr.property_id AS property_id, pr.name AS name, pr.time_zone AS time_zone
                 FROM property_member pm
                 JOIN property_ref pr ON pr.property_id = pm.property_id
                WHERE pm.user_id = ? AND pr.status = 'active'
                ORDER BY pr.name, pr.property_id`,
              userId,
            )
            .toArray()
    ) as Array<{ property_id: string; name: string; time_zone: string | null }>;
    return rows.map((r) => ({
      propertyId: r.property_id,
      name: r.name,
      timeZone: r.time_zone ?? null,
    }));
  }

  /**
   * R7.4 consumer write: store one hotel's head-office row. The key is
   * `consumer:pms.head_office_projection:<eventId>` and is not recomputed here. A row whose hotel is
   * not in this org's `property_ref` is refused. A read with a `stateVersion` at or below the stored
   * one is a no-op, so a late read never overwrites a newer row.
   */
  async tryUpsertHeadOfficeRow(input: {
    row: HeadOfficeRowRead;
    propertyName: string;
    consumerIdempotencyKey: string;
  }): Promise<
    | { ok: true; written: boolean }
    | { ok: false; error: typeof IDEM_KEY_REUSED | typeof ORG_ID_UNSET | typeof PROPERTY_REF_NOT_FOUND }
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    if (!this.getOrgIdSync()) return { ok: false, error: ORG_ID_UNSET };
    const { row } = input;
    // The consumer key already names the consumer and the event, and the row is read live. Hashing
    // the row would turn a redelivery after a later change into IDEM_KEY_REUSED and a dead letter,
    // so the fingerprint is the hotel id only. A replay returns the first write's result.
    const fingerprint = await fingerprintPayload({ propertyId: row.propertyId });
    const idem = { key: input.consumerIdempotencyKey, fingerprint };
    const actor = { kind: 'system' as const, reason: 'event_consumer' as const };
    try {
      return this.ctx.storage.transactionSync(() =>
        runIdempotent(
          this.ctx.storage.sql,
          idem,
          () => {
            const ref = this.ctx.storage.sql
              .exec(`SELECT 1 AS one FROM property_ref WHERE property_id = ?`, row.propertyId)
              .toArray();
            if (ref.length === 0) return { ok: false as const, error: PROPERTY_REF_NOT_FOUND };
            const stored = this.ctx.storage.sql
              .exec(`SELECT state_version FROM head_office_row WHERE property_id = ?`, row.propertyId)
              .toArray() as Array<{ state_version: number }>;
            if (stored[0] && Number(stored[0].state_version) >= row.stateVersion) {
              return { ok: true as const, written: false };
            }
            this.ctx.storage.sql.exec(
              `INSERT OR REPLACE INTO head_office_row (
                 property_id, property_name, business_date, audit_state, audit_failed_step,
                 last_completed_date, last_completed_at, closed_date, currency, room_revenue_minor,
                 rooms_sold, rooms_sellable, arrivals, departures_due, in_house, state_version, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              row.propertyId,
              input.propertyName,
              row.businessDate,
              row.audit.state,
              row.audit.failedStep,
              row.audit.lastCompletedDate,
              row.audit.lastCompletedAt,
              row.closed?.businessDate ?? null,
              row.closed?.currency ?? null,
              row.closed?.roomRevenueMinor ?? null,
              row.closed?.roomsSold ?? null,
              row.closed?.roomsSellable ?? null,
              row.today.arrivals,
              row.today.departuresDue,
              row.today.inHouse,
              row.stateVersion,
              Date.now(),
            );
            return { ok: true as const, written: true };
          },
          actor,
        ),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      throw e;
    }
  }

  /**
   * R7.4 head-office read: stored rows for the hotels this user can open (the same rule as
   * `listAccessiblePropertiesFor`), plus the accessible hotels that have no row yet. The caller's
   * route has already checked `org:manage`; this only filters. Hotel names come from `property_ref`,
   * so a rename shows at once.
   */
  async readHeadOfficeRows(userId: string): Promise<{ rows: HeadOfficeRow[]; missing: string[] }> {
    this.assertRpcAvailable();
    const accessible = await this.listAccessiblePropertiesFor(userId);
    const stored = this.ctx.storage.sql
      .exec(`SELECT * FROM head_office_row`)
      .toArray() as Array<Record<string, unknown>>;
    const byId = new Map(stored.map((r) => [String(r.property_id), r]));
    const rows: HeadOfficeRow[] = [];
    const missing: string[] = [];
    const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    for (const p of accessible) {
      const r = byId.get(p.propertyId);
      if (!r) {
        missing.push(p.propertyId);
        continue;
      }
      const closedDate = r.closed_date === null ? null : String(r.closed_date);
      rows.push({
        propertyId: p.propertyId,
        propertyName: p.name,
        businessDate: String(r.business_date),
        audit: {
          state: r.audit_state as HeadOfficeRow['audit']['state'],
          failedStep: r.audit_failed_step === null ? null : String(r.audit_failed_step),
          lastCompletedDate: r.last_completed_date === null ? null : String(r.last_completed_date),
          lastCompletedAt: num(r.last_completed_at),
        },
        closed:
          closedDate !== null && r.currency !== null
            ? {
                businessDate: closedDate,
                currency: String(r.currency),
                roomRevenueMinor: Number(r.room_revenue_minor ?? 0),
                roomsSold: Number(r.rooms_sold ?? 0),
                roomsSellable: Number(r.rooms_sellable ?? 0),
              }
            : null,
        today: {
          arrivals: Number(r.arrivals),
          departuresDue: Number(r.departures_due),
          inHouse: Number(r.in_house),
        },
        updatedAt: Number(r.updated_at),
      });
    }
    return { rows, missing };
  }

  /** True when the user still has an org `member` row or any `property_member` grant (index delete guard). */
  async hasAnyMembership(userId: string): Promise<boolean> {
    this.assertRpcAvailable();
    const row = this.ctx.storage.sql
      .exec(
        `SELECT 1 AS one FROM member WHERE user_id = ?
         UNION ALL
         SELECT 1 AS one FROM property_member WHERE user_id = ?
         LIMIT 1`,
        userId,
        userId,
      )
      .toArray()[0];
    return row !== undefined;
  }

  /** R7.1 Ops Console: distinct users who can open this hotel (org members and its property grants). */
  async countMembersForProperty(propertyId: string): Promise<number> {
    this.assertRpcAvailable();
    const row = this.ctx.storage.sql
      .exec(
        `SELECT COUNT(*) AS n FROM (
           SELECT user_id FROM member
           UNION
           SELECT user_id FROM property_member WHERE property_id = ?
         )`,
        propertyId,
      )
      .toArray()[0] as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  async listMembers(): Promise<Array<{ userId: string; role: 'owner' | 'admin' | 'staff' }>> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT user_id, role FROM member ORDER BY user_id`)
      .toArray() as Array<{ user_id: string; role: string }>;
    return rows.map((r) => ({ userId: r.user_id, role: r.role as 'owner' | 'admin' | 'staff' }));
  }

  async tryCreateGuest(
    actor: ActorContext,
    propertyId: string,
    input: { guestId: string; profile: GuestProfile },
    idem: IdempotencyKey,
  ): Promise<
    | { ok: true; guestId: string; piiKeyId: string }
    | { ok: false; error: typeof GUEST_EXISTS | typeof GUEST_EMAIL_REQUIRED | typeof GUEST_PHONE_REQUIRED | typeof IDEM_KEY_REUSED | typeof LIMIT_EXCEEDED }
    | { ok: false; error: typeof GUEST_DUPLICATE; match: 'email' | 'phone'; guestRef: string }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
    | NonNullable<ReturnType<typeof mapOrgCommandError>>
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:write');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const profile = normalizeGuestCrmFields(input.profile) as GuestProfile;
    if (guestCrmExceedsCaps(profile)) {
      return { ok: false, error: LIMIT_EXCEEDED };
    }

    try {
      const replay = readIdempotentReplay<
        { ok: true; guestId: string; piiKeyId: string } | { ok: false; error: CommandError }
      >(this.ctx.storage.sql, idem, actor);
      if (replay) return replay;

      const existing = this.ctx.storage.sql
        .exec(`SELECT erased_at FROM guest WHERE guest_id = ?`, input.guestId)
        .toArray() as Array<{ erased_at: number | null }>;
      if (existing[0]) return { ok: false, error: GUEST_EXISTS };

      const vault = await this.vault();
      const material = await vault.prepareGuestRecord('guest', input.guestId, profile);
      const indexRows = await blindIndexRows(await this.blindIndexKey(), profile);

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const again = this.ctx.storage.sql
            .exec(`SELECT erased_at FROM guest WHERE guest_id = ?`, input.guestId)
            .toArray() as Array<{ erased_at: number | null }>;
          if (again[0]?.erased_at != null) throw new GuestErasedError();
          if (again[0]) throw new GuestExistsError();

          const settings = this.readGuestSettingsSync();
          const emailRow = indexRows.find((row) => row.kind === 'email');
          const phoneRow = indexRows.find((row) => row.kind === 'phone');
          if (settings.requireEmail && !emailRow) throw new Error(GUEST_EMAIL_REQUIRED);
          if (settings.requirePhone && !phoneRow) throw new Error(GUEST_PHONE_REQUIRED);
          if (settings.matchOnEmail && emailRow) {
            const guestRef = this.findPropertyGuestByBlindIndexSync(
              propertyId,
              'email',
              emailRow.hash,
              input.guestId,
            );
            if (guestRef) throw new GuestDuplicateError('email', guestRef);
          }
          if (settings.matchOnPhone && phoneRow) {
            const guestRef = this.findPropertyGuestByBlindIndexSync(
              propertyId,
              'phone',
              phoneRow.hash,
              input.guestId,
            );
            if (guestRef) throw new GuestDuplicateError('phone', guestRef);
          }

          const now = Date.now();
          this.ctx.storage.sql.exec(
            `INSERT INTO data_key (pii_key_id, scope, subject_id, wrapped_key, created_at, key_version) VALUES (?, ?, ?, ?, ?, ?)`,
            material.piiKeyId,
            'guest',
            input.guestId,
            material.wrappedKey,
            now,
            1,
          );
          this.ctx.storage.sql.exec(
            `INSERT INTO guest (guest_id, pii_key_id, profile_cipher, profile_iv, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            input.guestId,
            material.piiKeyId,
            material.profileCipher,
            material.profileIv,
            now,
            now,
          );
          this.replaceGuestBlindIndexSync(input.guestId, indexRows);
          this.upsertGuestPropertySync(input.guestId, propertyId, now);

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'guest.created',
            payload: { orgId, guestRef: input.guestId, piiKeyId: material.piiKeyId },
          });

          return { ok: true as const, guestId: input.guestId, piiKeyId: material.piiKeyId };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      if (e instanceof GuestDuplicateError) {
        return { ok: false, error: GUEST_DUPLICATE, match: e.match, guestRef: e.guestRef };
      }
      // Both erased and live existing rows collapse to GUEST_EXISTS on create — never un-erase.
      if (e instanceof GuestErasedError) return { ok: false, error: GUEST_EXISTS };
      if (e instanceof GuestExistsError) return { ok: false, error: GUEST_EXISTS };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  private mergeGuestUpdate(
    normalized: GuestProfile,
    existing: GuestProfile,
    input: {
      preferencesUpdate?: GuestPreferences | null;
      present?: { email?: boolean; phone?: boolean; tags?: boolean; vip?: boolean; notes?: boolean };
      /** Present only when the caller sent `gstBuyer` (null clears). */
      gstBuyerUpdate?: GstBuyerFields | null;
    },
  ): GuestProfile {
    const applyGst = (profile: GuestProfile): GuestProfile => {
      if (!('gstBuyerUpdate' in input)) {
        return existing.gstBuyer ? { ...profile, gstBuyer: existing.gstBuyer } : profile;
      }
      if (input.gstBuyerUpdate == null) {
        const { gstBuyer: _dropped, ...rest } = profile;
        return rest;
      }
      return { ...profile, gstBuyer: input.gstBuyerUpdate };
    };
    if (!('preferencesUpdate' in input)) {
      const kept = existing.preferences ? { ...normalized, preferences: existing.preferences } : normalized;
      return applyGst(kept);
    }
    const present = input.present ?? {};
    const next: GuestProfile = { displayName: normalized.displayName };
    if (present.email) {
      if (normalized.email) next.email = normalized.email;
    } else if (existing.email) next.email = existing.email;
    if (present.phone) {
      if (normalized.phone) next.phone = normalized.phone;
    } else if (existing.phone) next.phone = existing.phone;
    if (present.tags) {
      if (normalized.tags) next.tags = normalized.tags;
    } else if (existing.tags) next.tags = existing.tags;
    if (present.vip) {
      if (normalized.vip) next.vip = true;
    } else if (existing.vip) next.vip = true;
    if (present.notes) {
      if (normalized.notes) next.notes = normalized.notes;
    } else if (existing.notes) next.notes = existing.notes;
    if (normalized.preferences) next.preferences = normalized.preferences;
    return applyGst(next);
  }

  async tryUpdateGuest(
    actor: ActorContext,
    propertyId: string,
    input: {
      guestId: string;
      profile: GuestProfile;
      /** Present only when the caller sent `preferences` (including null to clear). */
      preferencesUpdate?: GuestPreferences | null;
      /** CRM keys present on a preferences patch. Omitted keys stay as stored. */
      present?: { email?: boolean; phone?: boolean; tags?: boolean; vip?: boolean; notes?: boolean };
      /** Present only when the caller sent `gstBuyer` (null clears). */
      gstBuyerUpdate?: GstBuyerFields | null;
    },
    idem: IdempotencyKey,
  ): Promise<
    | { ok: true; guestId: string; piiKeyId: string }
    | { ok: false; error: typeof GUEST_NOT_FOUND | typeof GUEST_ALREADY_ERASED | typeof IDEM_KEY_REUSED | typeof LIMIT_EXCEEDED | typeof VALIDATION_ERROR | typeof DECRYPT_UNRESOLVED | 'invalid_gstin' | 'buyer_state_code_mismatch' }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
    | NonNullable<ReturnType<typeof mapOrgCommandError>>
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:write');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const normalized = normalizeGuestCrmFields(input.profile) as GuestProfile;
    if (guestCrmExceedsCaps(normalized)) {
      return { ok: false, error: LIMIT_EXCEEDED };
    }
    if ('preferencesUpdate' in input && input.preferencesUpdate != null) {
      const parsedPrefs = parseGuestPreferences(input.preferencesUpdate);
      if (!parsedPrefs.ok) return parsedPrefs;
      if (Object.keys(parsedPrefs.preferences).length > 0) {
        normalized.preferences = parsedPrefs.preferences;
      }
    }
    if ('gstBuyerUpdate' in input && input.gstBuyerUpdate != null) {
      const parsedGst = parseProfileGstBuyer(input.gstBuyerUpdate);
      if (!parsedGst.ok) return parsedGst;
      input = { ...input, gstBuyerUpdate: parsedGst.fields };
    }

    try {
      const replay = readIdempotentReplay<
        { ok: true; guestId: string; piiKeyId: string } | { ok: false; error: CommandError }
      >(this.ctx.storage.sql, idem, actor);
      if (replay) return replay;

      const rows = this.ctx.storage.sql
        .exec(`SELECT pii_key_id, profile_cipher, profile_iv, erased_at FROM guest WHERE guest_id = ?`, input.guestId)
        .toArray() as unknown as Array<{
        pii_key_id: string;
        profile_cipher: Uint8Array;
        profile_iv: Uint8Array;
        erased_at: number | null;
      }>;
      const guest = rows[0];
      if (!guest) return { ok: false, error: GUEST_NOT_FOUND };
      if (guest.erased_at != null) return { ok: false, error: GUEST_ALREADY_ERASED };

      const vault = await this.vault();
      let existing: GuestProfile;
      try {
        existing = await vault.decryptProfile<GuestProfile>(
          guest.pii_key_id,
          blobToBytes(guest.profile_cipher),
          blobToBytes(guest.profile_iv),
        );
      } catch {
        return { ok: false, error: DECRYPT_UNRESOLVED };
      }
      const profile = this.mergeGuestUpdate(normalized, existing, input);
      const sealed = await vault.prepareProfileSeal(guest.pii_key_id, profile);
      const indexRows = await blindIndexRows(await this.blindIndexKey(), profile);

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const now = Date.now();
          this.ctx.storage.sql.exec(
            `UPDATE guest SET profile_cipher = ?, profile_iv = ?, updated_at = ? WHERE guest_id = ? AND erased_at IS NULL`,
            sealed.profileCipher,
            sealed.profileIv,
            now,
            input.guestId,
          );
          this.replaceGuestBlindIndexSync(input.guestId, indexRows);
          this.upsertGuestPropertySync(input.guestId, propertyId, now);

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'guest.updated',
            payload: { orgId, guestRef: input.guestId, piiKeyId: guest.pii_key_id },
          });

          return { ok: true as const, guestId: input.guestId, piiKeyId: guest.pii_key_id };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async upsertGuestPropertyAssociation(
    actor: ActorContext,
    propertyId: string,
    guestId: string,
  ): Promise<
    | { ok: true }
    | { ok: false; error: typeof GUEST_NOT_FOUND }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const resDenied = await this.gatePermission(actor, propertyId, 'reservations:write');
    if (resDenied) {
      const guestDenied = await this.gatePermission(actor, propertyId, 'guests:write');
      if (guestDenied) return guestDenied;
    }

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const guest = this.ctx.storage.sql
      .exec(`SELECT erased_at FROM guest WHERE guest_id = ?`, guestId)
      .toArray() as Array<{ erased_at: number | null }>;
    if (!guest[0] || guest[0].erased_at != null) {
      return { ok: false, error: GUEST_NOT_FOUND };
    }

    this.ctx.storage.transactionSync(() => {
      this.upsertGuestPropertySync(guestId, propertyId, Date.now());
    });
    return { ok: true };
  }

  async tryEraseGuest(
    actor: ActorContext,
    propertyId: string,
    input: { guestId: string },
    idem: IdempotencyKey,
  ): Promise<
    | { ok: true; guestId: string; piiKeyId: string }
    | { ok: false; error: typeof GUEST_NOT_FOUND | typeof IDEM_KEY_REUSED }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET | typeof KEY_SHRED_FAILED }
    | NonNullable<ReturnType<typeof mapOrgCommandError>>
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:erase');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    try {
      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const rows = this.ctx.storage.sql
            .exec(`SELECT pii_key_id, erased_at FROM guest WHERE guest_id = ?`, input.guestId)
            .toArray() as Array<{ pii_key_id: string; erased_at: number | null }>;
          const guest = rows[0];
          if (!guest) throw new GuestNotFoundError();
          this.deleteGuestBlindIndexSync(input.guestId);
          if (guest.erased_at != null) {
            return { ok: true as const, guestId: input.guestId, piiKeyId: guest.pii_key_id };
          }

          const keyStore = new SqlKeyStore(this.ctx.storage.sql);
          if (!keyStore.shred(guest.pii_key_id)) {
            throw new Error(KEY_SHRED_FAILED);
          }

          const now = Date.now();
          this.ctx.storage.sql.exec(
            `UPDATE guest SET erased_at = ?, updated_at = ? WHERE guest_id = ?`,
            now,
            now,
            input.guestId,
          );

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'guest.erased',
            payload: { orgId, guestRef: input.guestId, piiKeyId: guest.pii_key_id },
          });

          return { ok: true as const, guestId: input.guestId, piiKeyId: guest.pii_key_id };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      if (e instanceof GuestNotFoundError) return { ok: false, error: GUEST_NOT_FOUND };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  /**
   * Actor-less referential-integrity RPC — the caller (e.g. `PropertyDO.gateGuestRef`) is already
   * gated for its own operation, so this only answers "does this guestRef resolve, and to what key."
   */
  async assertGuestRef(
    guestRef: string,
  ): Promise<
    | { ok: true; piiKeyId: string }
    | { ok: false; error: typeof GUEST_NOT_FOUND | typeof GUEST_ALREADY_ERASED }
  > {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT pii_key_id, erased_at FROM guest WHERE guest_id = ?`, guestRef)
      .toArray() as Array<{ pii_key_id: string; erased_at: number | null }>;
    const guest = rows[0];
    if (!guest) return { ok: false, error: GUEST_NOT_FOUND };
    if (guest.erased_at != null) return { ok: false, error: GUEST_ALREADY_ERASED };
    return { ok: true, piiKeyId: guest.pii_key_id };
  }

  private loadRosterRow(staffId: string): RosterRow | null {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT staff_id, pii_key_id, profile_cipher, profile_iv, status, exited_at FROM roster WHERE staff_id = ?`,
        staffId,
      )
      .toArray() as unknown as RosterRow[];
    return rows[0] ?? null;
  }

  private loadRosterKinds(staffId: string): string[] {
    const rows = this.ctx.storage.sql
      .exec(`SELECT kind FROM roster_kind WHERE staff_id = ? ORDER BY kind`, staffId)
      .toArray() as Array<{ kind: string }>;
    return rows.map((r) => r.kind);
  }

  private loadRosterOps(staffId: string, propertyId: string): RosterOps {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT shift, max_rooms, ops_skills FROM roster_property WHERE staff_id = ? AND property_id = ?`,
        staffId,
        propertyId,
      )
      .toArray() as Array<{ shift: string | null; max_rooms: number | null; ops_skills: string | null }>;
    const row = rows[0];
    if (!row) return { shift: null, maxRooms: null, skills: [] };
    return parseRosterOps(row.shift, row.max_rooms, row.ops_skills);
  }

  private replaceRosterKinds(staffId: string, kinds: string[]): void {
    this.ctx.storage.sql.exec(`DELETE FROM roster_kind WHERE staff_id = ?`, staffId);
    for (const kind of [...new Set(kinds)]) {
      this.ctx.storage.sql.exec(`INSERT INTO roster_kind (staff_id, kind) VALUES (?, ?)`, staffId, kind);
    }
  }

  async tryCreateRoster(
    actor: ActorContext,
    propertyId: string,
    input: { profile: StaffProfileCreate; kinds: string[] },
    idem: IdempotencyKey,
  ): Promise<
    | RosterWriteOk
    | { ok: false; error: typeof EMPTY_KINDS | typeof INVALID_KINDS | typeof LIMIT_EXCEEDED | typeof IDEM_KEY_REUSED }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'roster:write');
    if (permDenied) return permDenied;
    if (profileHasCompensation(input.profile)) {
      const compensationDenied = await this.gatePermission(actor, propertyId, 'roster:compensation');
      if (compensationDenied) return compensationDenied;
    }

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    if (input.kinds.length > ROSTER_KINDS_MAX) {
      return { ok: false, error: LIMIT_EXCEEDED };
    }

    const kindsErr = rosterKindsError(input.kinds);
    if (kindsErr) return { ok: false, error: kindsErr };

    try {
      const replay = readIdempotentReplay<RosterWriteOk | { ok: false; error: CommandError }>(
        this.ctx.storage.sql,
        idem,
        actor,
      );
      if (replay) return replay;

      const staffId = `staff_${crypto.randomUUID()}`;
      const vault = await this.vault();
      const material = await vault.preparePiiRecord(input.profile);

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const now = Date.now();
          this.ctx.storage.sql.exec(
            `INSERT INTO data_key (pii_key_id, scope, subject_id, wrapped_key, created_at, key_version) VALUES (?, ?, ?, ?, ?, ?)`,
            material.piiKeyId,
            'staff',
            staffId,
            material.wrappedKey,
            now,
            1,
          );
          this.ctx.storage.sql.exec(
            `INSERT INTO roster (staff_id, pii_key_id, profile_cipher, profile_iv, status, exited_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'active', NULL, ?, ?)`,
            staffId,
            material.piiKeyId,
            material.profileCipher,
            material.profileIv,
            now,
            now,
          );
          this.replaceRosterKinds(staffId, input.kinds);
          this.upsertRosterPropertySync(staffId, propertyId, now);

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'roster.created',
            payload: { orgId, staffRef: staffId, piiKeyId: material.piiKeyId },
          });

          return { ok: true as const, staffId, piiKeyId: material.piiKeyId };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async tryUpdateRoster(
    actor: ActorContext,
    propertyId: string,
    input: { staffId: string; profile?: Partial<StaffProfileCreate>; kinds?: string[] },
    idem: IdempotencyKey,
  ): Promise<
    | RosterWriteOk
    | {
        ok: false;
        error:
          | typeof STAFF_NOT_FOUND
          | typeof STAFF_EXITED
          | typeof EMPTY_KINDS
          | typeof INVALID_KINDS
          | typeof LIMIT_EXCEEDED
          | typeof IDEM_KEY_REUSED;
      }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'roster:write');
    if (permDenied) return permDenied;
    if (profileHasCompensation(input.profile)) {
      const compensationDenied = await this.gatePermission(actor, propertyId, 'roster:compensation');
      if (compensationDenied) return compensationDenied;
    }

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    try {
      const replay = readIdempotentReplay<RosterWriteOk | { ok: false; error: CommandError }>(
        this.ctx.storage.sql,
        idem,
        actor,
      );
      if (replay) return replay;

      const row = this.loadRosterRow(input.staffId);
      if (!row) return { ok: false, error: STAFF_NOT_FOUND };
      if (row.exited_at != null) return { ok: false, error: STAFF_EXITED };

      if (input.kinds) {
        if (input.kinds.length > ROSTER_KINDS_MAX) {
          return { ok: false, error: LIMIT_EXCEEDED };
        }
        const kindsErr = rosterKindsError(input.kinds);
        if (kindsErr) return { ok: false, error: kindsErr };
      }

      let sealed: { profileCipher: Uint8Array; profileIv: Uint8Array } | null = null;
      if (input.profile) {
        const vault = await this.vault();
        const current = await vault.decryptProfile<StaffProfile>(
          row.pii_key_id,
          row.profile_cipher,
          row.profile_iv,
        );
        sealed = await vault.prepareProfileSeal(row.pii_key_id, { ...current, ...input.profile });
      }

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const again = this.loadRosterRow(input.staffId);
          if (!again) throw new StaffNotFoundError();
          if (again.exited_at != null) throw new StaffExitedError();

          const now = Date.now();
          if (sealed) {
            this.ctx.storage.sql.exec(
              `UPDATE roster SET profile_cipher = ?, profile_iv = ?, updated_at = ? WHERE staff_id = ? AND exited_at IS NULL`,
              sealed.profileCipher,
              sealed.profileIv,
              now,
              input.staffId,
            );
          } else {
            this.ctx.storage.sql.exec(
              `UPDATE roster SET updated_at = ? WHERE staff_id = ? AND exited_at IS NULL`,
              now,
              input.staffId,
            );
          }
          if (input.kinds) this.replaceRosterKinds(input.staffId, input.kinds);

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'roster.updated',
            payload: { orgId, staffRef: input.staffId, piiKeyId: row.pii_key_id },
          });

          return { ok: true as const, staffId: input.staffId, piiKeyId: row.pii_key_id };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      if (e instanceof StaffNotFoundError) return { ok: false, error: STAFF_NOT_FOUND };
      if (e instanceof StaffExitedError) return { ok: false, error: STAFF_EXITED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async trySetRosterStatus(
    actor: ActorContext,
    propertyId: string,
    input: { staffId: string; status: 'active' | 'inactive' },
    idem: IdempotencyKey,
  ): Promise<
    | RosterWriteOk
    | { ok: false; error: typeof STAFF_NOT_FOUND | typeof STAFF_EXITED | typeof IDEM_KEY_REUSED }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'roster:write');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    try {
      const replay = readIdempotentReplay<RosterWriteOk | { ok: false; error: CommandError }>(
        this.ctx.storage.sql,
        idem,
        actor,
      );
      if (replay) return replay;

      const row = this.loadRosterRow(input.staffId);
      if (!row) return { ok: false, error: STAFF_NOT_FOUND };
      if (row.exited_at != null) return { ok: false, error: STAFF_EXITED };

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const again = this.loadRosterRow(input.staffId);
          if (!again) throw new StaffNotFoundError();
          if (again.exited_at != null) throw new StaffExitedError();

          const now = Date.now();
          this.ctx.storage.sql.exec(
            `UPDATE roster SET status = ?, updated_at = ? WHERE staff_id = ? AND exited_at IS NULL`,
            input.status,
            now,
            input.staffId,
          );

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'roster.updated',
            payload: { orgId, staffRef: input.staffId, piiKeyId: row.pii_key_id },
          });

          return { ok: true as const, staffId: input.staffId, piiKeyId: row.pii_key_id };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      if (e instanceof StaffNotFoundError) return { ok: false, error: STAFF_NOT_FOUND };
      if (e instanceof StaffExitedError) return { ok: false, error: STAFF_EXITED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async tryExitRoster(
    actor: ActorContext,
    propertyId: string,
    input: { staffId: string },
    idem: IdempotencyKey,
  ): Promise<
    | RosterWriteOk
    | { ok: false; error: typeof STAFF_NOT_FOUND | typeof IDEM_KEY_REUSED }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'roster:write');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    try {
      const replay = readIdempotentReplay<RosterWriteOk | { ok: false; error: CommandError }>(
        this.ctx.storage.sql,
        idem,
        actor,
      );
      if (replay) return replay;

      const row = this.loadRosterRow(input.staffId);
      if (!row) return { ok: false, error: STAFF_NOT_FOUND };
      if (row.exited_at != null) {
        return { ok: true, staffId: input.staffId, piiKeyId: row.pii_key_id };
      }

      const vault = await this.vault();
      const profile = await vault.decryptProfile<StaffProfile>(
        row.pii_key_id,
        row.profile_cipher,
        row.profile_iv,
      );
      const { displayName: _n, email: _e, phone: _p, ...employment } = profile;
      const sealed = await vault.prepareProfileSeal(row.pii_key_id, employment);

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const again = this.loadRosterRow(input.staffId);
          if (!again) throw new StaffNotFoundError();
          if (again.exited_at != null) {
            return { ok: true as const, staffId: input.staffId, piiKeyId: again.pii_key_id };
          }

          const now = Date.now();
          this.ctx.storage.sql.exec(
            `UPDATE roster SET profile_cipher = ?, profile_iv = ?, exited_at = ?, status = 'inactive', updated_at = ?
             WHERE staff_id = ? AND exited_at IS NULL`,
            sealed.profileCipher,
            sealed.profileIv,
            now,
            now,
            input.staffId,
          );

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'roster.exited',
            payload: { orgId, staffRef: input.staffId, piiKeyId: row.pii_key_id },
          });

          return { ok: true as const, staffId: input.staffId, piiKeyId: row.pii_key_id };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      if (e instanceof StaffNotFoundError) return { ok: false, error: STAFF_NOT_FOUND };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  async trySetRosterOps(
    actor: ActorContext,
    input: RosterSetOpsPayload,
    idem: IdempotencyKey,
  ): Promise<
    | RosterWriteOk
    | {
        ok: false;
        error:
          | typeof NOT_FOUND
          | typeof STAFF_EXITED
          | typeof LIMIT_EXCEEDED
          | typeof VALIDATION_ERROR
          | typeof IDEM_KEY_REUSED;
      }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, input.propertyId, 'roster:write');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    if (
      !rosterOpsFieldsValid({
        shift: input.shift,
        maxRooms: input.maxRooms,
        skills: input.skills,
      })
    ) {
      return { ok: false, error: VALIDATION_ERROR };
    }
    if (input.skills.length > ROSTER_OPS_SKILLS_MAX) return { ok: false, error: LIMIT_EXCEEDED };
    const skills = normalizeRosterOpsSkills(input.skills);
    if (rosterOpsSkillsExceedCaps(skills)) return { ok: false, error: LIMIT_EXCEEDED };

    try {
      const replay = readIdempotentReplay<RosterWriteOk | { ok: false; error: CommandError }>(
        this.ctx.storage.sql,
        idem,
        actor,
      );
      if (replay) return replay;

      const row = this.loadRosterRow(input.staffId);
      if (!row || !this.isStaffLinkedToPropertySync(input.staffId, input.propertyId)) {
        return { ok: false, error: NOT_FOUND };
      }
      if (row.exited_at != null) return { ok: false, error: STAFF_EXITED };

      const shift = input.shift;
      const maxRooms = input.maxRooms;
      const opsSkills = skills.length > 0 ? JSON.stringify(skills) : null;

      return this.ctx.storage.transactionSync(() =>
        runIdempotent(this.ctx.storage.sql, idem, () => {
          const again = this.loadRosterRow(input.staffId);
          if (!again || !this.isStaffLinkedToPropertySync(input.staffId, input.propertyId)) {
            throw new StaffNotFoundError();
          }
          if (again.exited_at != null) throw new StaffExitedError();

          this.ctx.storage.sql.exec(
            `UPDATE roster_property
             SET shift = ?, max_rooms = ?, ops_skills = ?
             WHERE staff_id = ? AND property_id = ?`,
            shift,
            maxRooms,
            opsSkills,
            input.staffId,
            input.propertyId,
          );

          this.appendOrgOutbox({
            eventId: crypto.randomUUID(),
            eventType: 'roster.updated',
            payload: { orgId, staffRef: input.staffId, piiKeyId: row.pii_key_id },
          });

          return { ok: true as const, staffId: input.staffId, piiKeyId: row.pii_key_id };
        }, actor),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReused) return { ok: false, error: IDEM_KEY_REUSED };
      if (e instanceof StaffNotFoundError) return { ok: false, error: NOT_FOUND };
      if (e instanceof StaffExitedError) return { ok: false, error: STAFF_EXITED };
      const mapped = mapOrgCommandError(e);
      if (mapped) return mapped;
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  /**
   * R4.11 lost-and-found claimant: the guest must be a live record linked to this property
   * (the property-scoped directory). Anything else answers `guest_not_found`, so an id from
   * another hotel of the org is indistinguishable from an unknown one.
   */
  async assertGuestAtProperty(
    guestRef: string,
    propertyId: string,
  ): Promise<
    | { ok: true }
    | { ok: false; error: typeof GUEST_NOT_FOUND | typeof GUEST_ALREADY_ERASED }
  > {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT erased_at FROM guest WHERE guest_id = ?`, guestRef)
      .toArray() as Array<{ erased_at: number | null }>;
    const guest = rows[0];
    if (!guest || !this.isGuestLinkedToPropertySync(guestRef, propertyId)) {
      return { ok: false, error: GUEST_NOT_FOUND };
    }
    if (guest.erased_at != null) return { ok: false, error: GUEST_ALREADY_ERASED };
    return { ok: true };
  }

  /** R4.11 handover / finder / reporter: an active roster member of this property, any kind. */
  async assertStaffAtProperty(
    staffId: string,
    propertyId: string,
  ): Promise<
    | { ok: true; staffId: string }
    | { ok: false; error: typeof STAFF_NOT_FOUND | typeof STAFF_EXITED | typeof STAFF_NOT_ASSIGNABLE }
  > {
    this.assertRpcAvailable();
    const row = this.loadRosterRow(staffId);
    if (!row || !this.isStaffLinkedToPropertySync(staffId, propertyId)) {
      return { ok: false, error: STAFF_NOT_FOUND };
    }
    if (row.exited_at != null) return { ok: false, error: STAFF_EXITED };
    if (row.status !== 'active') return { ok: false, error: STAFF_NOT_ASSIGNABLE };
    return { ok: true, staffId };
  }

  async assertStaffAssignable(
    staffId: string,
    kind: RosterKind,
    propertyId?: string,
  ): Promise<
    | { ok: true; staffId: string }
    | { ok: false; error: typeof STAFF_NOT_FOUND | typeof STAFF_EXITED | typeof STAFF_NOT_ASSIGNABLE }
  > {
    this.assertRpcAvailable();
    const row = this.loadRosterRow(staffId);
    if (!row) return { ok: false, error: STAFF_NOT_FOUND };
    if (row.exited_at != null) return { ok: false, error: STAFF_EXITED };
    const matched = this.ctx.storage.sql
      .exec(`SELECT 1 AS one FROM roster_kind WHERE staff_id = ? AND kind = ? LIMIT 1`, staffId, kind)
      .toArray() as Array<{ one: number }>;
    if (row.status !== 'active' || matched.length === 0) {
      return { ok: false, error: STAFF_NOT_ASSIGNABLE };
    }
    if (propertyId !== undefined && !this.isStaffLinkedToPropertySync(staffId, propertyId)) {
      return { ok: false, error: STAFF_NOT_ASSIGNABLE };
    }
    return { ok: true, staffId };
  }

  async readRoster(
    actor: ActorContext,
    propertyId: string,
    staffId: string,
  ): Promise<
    | {
        ok: true;
        staffId: string;
        profile: StaffProfile;
        kinds: string[];
        status: 'active' | 'inactive';
        exitedAt: number | null;
        ops: RosterOps;
      }
    | { ok: false; error: typeof STAFF_NOT_FOUND }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'roster:read');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    if (!this.isStaffLinkedToPropertySync(staffId, propertyId)) {
      return { ok: false, error: STAFF_NOT_FOUND };
    }

    const row = this.loadRosterRow(staffId);
    if (!row) return { ok: false, error: STAFF_NOT_FOUND };
    const vault = await this.vault();
    const profile = await vault.decryptProfile<StaffProfile>(
      row.pii_key_id,
      row.profile_cipher,
      row.profile_iv,
    );
    return {
      ok: true,
      staffId: row.staff_id,
      profile,
      kinds: this.loadRosterKinds(staffId),
      status: row.status,
      exitedAt: row.exited_at,
      ops: this.loadRosterOps(staffId, propertyId),
    };
  }

  async listRoster(
    actor: ActorContext,
    propertyId: string,
  ): Promise<
    | {
        ok: true;
        staff: Array<{
          staffId: string;
          profile: StaffProfile;
          kinds: string[];
          status: 'active' | 'inactive';
          exitedAt: number | null;
          ops: RosterOps;
        }>;
      }
    | RosterGateError
  > {
    this.assertRpcAvailable();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'roster:read');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const rows = this.ctx.storage.sql
      .exec(
        `SELECT r.staff_id, r.pii_key_id, r.profile_cipher, r.profile_iv, r.status, r.exited_at,
                rp.shift, rp.max_rooms, rp.ops_skills
         FROM roster r
         INNER JOIN roster_property rp ON rp.staff_id = r.staff_id AND rp.property_id = ?
         ORDER BY r.staff_id`,
        propertyId,
      )
      .toArray() as unknown as Array<
        RosterRow & { shift: string | null; max_rooms: number | null; ops_skills: string | null }
      >;
    const vault = await this.vault();
    const staff = [];
    for (const row of rows) {
      const profile = await vault.decryptProfile<StaffProfile>(
        row.pii_key_id,
        row.profile_cipher,
        row.profile_iv,
      );
      staff.push({
        staffId: row.staff_id,
        profile,
        kinds: this.loadRosterKinds(row.staff_id),
        status: row.status,
        exitedAt: row.exited_at,
        ops: parseRosterOps(row.shift, row.max_rooms, row.ops_skills),
      });
    }
    return { ok: true, staff };
  }

  async readGuest(
    actor: ActorContext,
    propertyId: string,
    guestId: string,
  ): Promise<
    | { ok: true; guestId: string; erased: false; profile: GuestProfile }
    | { ok: true; guestId: string; erased: true; profile: null }
    | { ok: false; error: typeof GUEST_NOT_FOUND }
    | { ok: false; guestId: string; error: typeof DECRYPT_UNRESOLVED }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    this.guestReadRpcCountForTest += 1;
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:read');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    if (!this.isGuestLinkedToPropertySync(guestId, propertyId)) {
      return { ok: false, error: GUEST_NOT_FOUND };
    }

    const entry = await this.readGuestEntry(guestId);
    if (entry.ok === false) {
      if (entry.error === GUEST_NOT_FOUND) return { ok: false, error: GUEST_NOT_FOUND };
      if (entry.error === DECRYPT_UNRESOLVED) {
        return { ok: false, guestId, error: DECRYPT_UNRESOLVED };
      }
    }
    return entry;
  }

  async readGuests(
    actor: ActorContext,
    propertyId: string,
    guestIds: string[],
  ): Promise<
    | {
        ok: true;
        guests: Record<
          string,
          | { ok: true; guestId: string; erased: false; profile: GuestProfile }
          | { ok: true; guestId: string; erased: true; profile: null }
          | { ok: false; guestId: string; error: typeof GUEST_NOT_FOUND }
          | { ok: false; guestId: string; error: typeof DECRYPT_UNRESOLVED }
        >;
      }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    this.guestReadRpcCountForTest += 1;
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:read');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    const guests: Record<
      string,
      | { ok: true; guestId: string; erased: false; profile: GuestProfile }
      | { ok: true; guestId: string; erased: true; profile: null }
      | { ok: false; guestId: string; error: typeof GUEST_NOT_FOUND }
      | { ok: false; guestId: string; error: typeof DECRYPT_UNRESOLVED }
    > = {};
    for (const guestId of [...new Set(guestIds)]) {
      if (!this.isGuestLinkedToPropertySync(guestId, propertyId)) {
        guests[guestId] = { ok: false, guestId, error: GUEST_NOT_FOUND };
        continue;
      }
      guests[guestId] = await this.readGuestEntry(guestId);
    }
    return { ok: true, guests };
  }

  async listGuests(
    actor: ActorContext,
    propertyId: string,
    input: { cursor?: { createdAt: number; guestId: string }; limit: number },
  ): Promise<
    | {
        ok: true;
        items: Array<{ guestId: string; erased: false; profile: GuestProfileDirectory; createdAt: number }>;
        nextCursor: { createdAt: number; guestId: string } | null;
      }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:read');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    await this.backfillGuestBlindIndex();

    const limit = input.limit;
    const cursor = input.cursor;
    const rows = (
      cursor
        ? this.ctx.storage.sql.exec(
            `SELECT g.guest_id, g.created_at
             FROM guest g
             INNER JOIN guest_property gp ON gp.guest_id = g.guest_id AND gp.property_id = ?
             WHERE g.erased_at IS NULL
               AND (g.created_at, g.guest_id) < (?, ?)
             ORDER BY g.created_at DESC, g.guest_id DESC
             LIMIT ?`,
            propertyId,
            cursor.createdAt,
            cursor.guestId,
            limit,
          )
        : this.ctx.storage.sql.exec(
            `SELECT g.guest_id, g.created_at
             FROM guest g
             INNER JOIN guest_property gp ON gp.guest_id = g.guest_id AND gp.property_id = ?
             WHERE g.erased_at IS NULL
             ORDER BY g.created_at DESC, g.guest_id DESC
             LIMIT ?`,
            propertyId,
            limit,
          )
    ).toArray() as Array<{ guest_id: string; created_at: number }>;

    const items: Array<{ guestId: string; erased: false; profile: GuestProfileDirectory; createdAt: number }> = [];
    for (const row of rows) {
      const entry = await this.readGuestEntry(row.guest_id);
      if (!entry.ok) continue;
      if (entry.erased) continue;
      items.push({
        guestId: entry.guestId,
        erased: false,
        profile: guestProfileForDirectory(entry.profile),
        createdAt: row.created_at,
      });
    }

    const lastReturned = items[items.length - 1];
    const nextCursor =
      rows.length < limit || !lastReturned
        ? null
        : { createdAt: lastReturned.createdAt, guestId: lastReturned.guestId };

    return { ok: true, items, nextCursor };
  }

  async searchGuests(
    actor: ActorContext,
    propertyId: string,
    input: { q: string; cursor?: { guestId: string }; limit: number },
  ): Promise<
    | {
        ok: true;
        items: Array<{ guestId: string; erased: false; profile: GuestProfileDirectory; createdAt: number }>;
        nextCursor: { guestId: string } | null;
      }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };

    const permDenied = await this.gatePermission(actor, propertyId, 'guests:read');
    if (permDenied) return permDenied;

    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;

    await this.backfillGuestBlindIndex();

    const hashes = await this.hashesForSearchQuery(input.q);
    const hitIds = new Set<string>();
    for (const row of hashes) {
      const found = this.ctx.storage.sql
        .exec(
          `SELECT DISTINCT guest_id FROM guest_blind_index WHERE kind = ? AND index_hash = ?`,
          row.kind,
          row.hash,
        )
        .toArray() as Array<{ guest_id: string }>;
      for (const hit of found) hitIds.add(hit.guest_id);
    }

    const associatedIds: string[] = [];
    for (const guestId of hitIds) {
      if (this.isGuestLinkedToPropertySync(guestId, propertyId)) {
        associatedIds.push(guestId);
      }
    }

    const liveIds: string[] = [];
    for (const guestId of associatedIds) {
      const guest = this.ctx.storage.sql
        .exec(`SELECT erased_at FROM guest WHERE guest_id = ?`, guestId)
        .toArray() as Array<{ erased_at: number | null }>;
      if (guest[0] && guest[0].erased_at == null) liveIds.push(guestId);
    }
    liveIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const capped = liveIds.slice(0, 50);
    const afterCursor = input.cursor
      ? capped.filter((id) => id > input.cursor!.guestId)
      : capped;
    const pageIds = afterCursor.slice(0, input.limit);

    const items: Array<{ guestId: string; erased: false; profile: GuestProfileDirectory; createdAt: number }> = [];
    for (const guestId of pageIds) {
      const created = this.ctx.storage.sql
        .exec(`SELECT created_at FROM guest WHERE guest_id = ?`, guestId)
        .toArray() as Array<{ created_at: number }>;
      const entry = await this.readGuestEntry(guestId);
      if (!entry.ok) continue;
      if (entry.erased) continue;
      items.push({
        guestId: entry.guestId,
        erased: false,
        profile: guestProfileForDirectory(entry.profile),
        createdAt: created[0]?.created_at ?? 0,
      });
    }

    const lastReturned = items[items.length - 1];
    const nextCursor =
      afterCursor.length <= input.limit || !lastReturned ? null : { guestId: lastReturned.guestId };

    return { ok: true, items, nextCursor };
  }

  async readGuestProfile(guestId: string): Promise<GuestProfile | null> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT pii_key_id, profile_cipher, profile_iv FROM guest WHERE guest_id = ?`, guestId)
      .toArray() as unknown as Array<{
      pii_key_id: string;
      profile_cipher: Uint8Array;
      profile_iv: Uint8Array;
    }>;
    const guest = rows[0];
    if (!guest) return null;
    const vault = await this.vault();
    return vault.decryptGuestProfile(guest.pii_key_id, guest.profile_cipher, guest.profile_iv);
  }

  async readRosterProfile(staffId: string): Promise<StaffProfile | null> {
    const row = this.loadRosterRow(staffId);
    if (!row) return null;
    const vault = await this.vault();
    return vault.decryptProfile<StaffProfile>(row.pii_key_id, row.profile_cipher, row.profile_iv);
  }

  async execSqlForTest(sql: string, ...binds: unknown[]): Promise<void> {
    this.assertUnsafeLocal('execSqlForTest');
    this.ctx.storage.sql.exec(sql, ...(binds as Array<string | number | Uint8Array | null>));
  }

  async readGuestCryptoMaterialForTest(
    guestId: string,
  ): Promise<{ profileCipher: Uint8Array; profileIv: Uint8Array } | null> {
    this.assertUnsafeLocal('readGuestCryptoMaterialForTest');
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT profile_cipher, profile_iv FROM guest WHERE guest_id = ?`,
        guestId,
      )
      .toArray() as Array<{ profile_cipher: unknown; profile_iv: unknown }>;
    const row = rows[0];
    if (!row) return null;
    return {
      profileCipher: blobToBytes(row.profile_cipher),
      profileIv: blobToBytes(row.profile_iv),
    };
  }

  async readGuestBlindIndexHashForTest(
    guestId: string,
    kind: 'email',
  ): Promise<Uint8Array | null> {
    this.assertUnsafeLocal('readGuestBlindIndexHashForTest');
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT index_hash FROM guest_blind_index WHERE guest_id = ? AND kind = ? LIMIT 1`,
        guestId,
        kind,
      )
      .toArray() as Array<{ index_hash: unknown }>;
    const row = rows[0];
    if (!row) return null;
    return blobToBytes(row.index_hash);
  }

  async countDataKeysForSubject(scope: string, subjectId: string): Promise<number> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS c FROM data_key WHERE scope = ? AND subject_id = ?`, scope, subjectId)
      .toArray() as Array<{ c: number }>;
    return Number(rows[0]?.c ?? 0);
  }

  async getGuestPiiKeyId(guestId: string): Promise<string | null> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT pii_key_id FROM guest WHERE guest_id = ?`, guestId)
      .toArray() as Array<{ pii_key_id: string }>;
    return rows[0]?.pii_key_id ?? null;
  }

  async listOutboxEventTypes(): Promise<string[]> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT event_type FROM outbox WHERE acked = 0 ORDER BY seq`)
      .toArray() as Array<{ event_type: string }>;
    return rows.map((r) => r.event_type);
  }

  async listOutboxPayloads(): Promise<Array<{ eventType: string; payload: string }>> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT event_type, payload FROM outbox WHERE acked = 0 ORDER BY seq`)
      .toArray() as Array<{ event_type: string; payload: string }>;
    return rows.map((r) => ({ eventType: r.event_type, payload: r.payload }));
  }

  async testProvisionStaffKey(staffId: string): Promise<{ piiKeyId: string }> {
    const vault = await this.vault();
    const material = await vault.prepareGuestRecord('staff', staffId, { displayName: 'staff-placeholder' });
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO data_key (pii_key_id, scope, subject_id, wrapped_key, created_at, key_version) VALUES (?, ?, ?, ?, ?, ?)`,
      material.piiKeyId,
      'staff',
      staffId,
      material.wrappedKey,
      now,
      1,
    );
    return { piiKeyId: material.piiKeyId };
  }

  async testStaffRoundTrip(piiKeyId: string, plaintext: string): Promise<string> {
    const vault = await this.vault();
    const sealed = await vault.encrypt(piiKeyId, new TextEncoder().encode(plaintext));
    const plain = await vault.decrypt(piiKeyId, sealed.ciphertext, sealed.iv);
    return new TextDecoder().decode(plain);
  }

  async testShredGuestKey(piiKeyId: string): Promise<boolean> {
    const vault = await this.vault();
    return vault.shredKey(piiKeyId);
  }

  /** Test hook — true when wrapped_key blob has decryptable material. */
  async testDataKeyHasMaterial(piiKeyId: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec(`SELECT length(wrapped_key) AS key_len FROM data_key WHERE pii_key_id = ?`, piiKeyId)
      .toArray() as Array<{ key_len: number | null }>;
    return (rows[0]?.key_len ?? 0) > 0;
  }

  /** Test hook — profile BLOB lengths after guest purge (`x''` → 0). */
  async testGuestProfileBlobLengths(
    guestId: string,
  ): Promise<{ cipherLen: number; ivLen: number } | null> {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT length(profile_cipher) AS cipher_len, length(profile_iv) AS iv_len FROM guest WHERE guest_id = ?`,
        guestId,
      )
      .toArray() as Array<{ cipher_len: number | null; iv_len: number | null }>;
    const row = rows[0];
    if (!row) return null;
    return { cipherLen: Number(row.cipher_len ?? 0), ivLen: Number(row.iv_len ?? 0) };
  }

  /** Test hook — read via SqlKeyStore.get() (ArrayBuffer → Uint8Array normalization path). */
  async testGetDataKeyRecord(
    piiKeyId: string,
  ): Promise<{ wrappedKeyByteLength: number; shredded: boolean; wrappedKeyIsUint8Array: boolean } | null> {
    const record = new SqlKeyStore(this.ctx.storage.sql).get(piiKeyId);
    if (!record) return null;
    return {
      wrappedKeyByteLength: record.wrappedKey.byteLength,
      shredded: record.shredded,
      wrappedKeyIsUint8Array: record.wrappedKey instanceof Uint8Array,
    };
  }

  private async guestDocHost(actor: ActorContext): Promise<GuestDocCommandHost | { ok: false; error: typeof ORG_ID_UNSET }> {
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };
    return {
      sql: this.ctx.storage.sql,
      transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
      vault: await this.vault(),
      orgId,
      actor,
      r2: this.env.GUEST_DOCS_R2,
      settings: this.readGuestSettingsSync(),
      appendEvent: (eventType, payload) => {
        this.appendOrgOutbox({ eventId: crypto.randomUUID(), eventType, payload });
      },
    };
  }

  private async gateGuestWrite(actor: ActorContext, propertyId: string) {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false as const, error: ORG_ID_UNSET };
    const permDenied = await this.gatePermission(actor, propertyId, 'guests:write');
    if (permDenied) return permDenied;
    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;
    return null;
  }

  private async gateGuestRead(actor: ActorContext, propertyId: string) {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false as const, error: ORG_ID_UNSET };
    const permDenied = await this.gatePermission(actor, propertyId, 'guests:read');
    if (permDenied) return permDenied;
    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;
    return null;
  }

  async tryAddGuestDocument(
    actor: ActorContext,
    propertyId: string,
    input: { guestRef: string; documentId: string; kind: string; fields: unknown },
    idem: IdempotencyKey,
  ) {
    const denied = await this.gateGuestWrite(actor, propertyId);
    if (denied) return denied;
    if (!(GUEST_DOCUMENT_KINDS as readonly string[]).includes(input.kind)) {
      return { ok: false as const, error: VALIDATION_ERROR };
    }
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return addGuestDocument(
      host,
      propertyId,
      { guestRef: input.guestRef, documentId: input.documentId, kind: input.kind as GuestDocumentKind, fields: input.fields },
      idem,
    );
  }

  async listPropertyGuestDocuments(actor: ActorContext, propertyId: string, guestRef: string) {
    const denied = await this.gateGuestRead(actor, propertyId);
    if (denied) return denied;
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return listGuestDocuments(host, propertyId, guestRef);
  }

  async readPropertyGuestDocument(actor: ActorContext, propertyId: string, guestRef: string, documentId: string) {
    const denied = await this.gateGuestRead(actor, propertyId);
    if (denied) return denied;
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return readGuestDocument(host, propertyId, guestRef, documentId);
  }

  async tryAttachGuestDocumentScan(
    actor: ActorContext,
    propertyId: string,
    input: { guestRef: string; documentId: string; contentType: string; bytes: Uint8Array; sha256: string },
    idem: IdempotencyKey,
  ) {
    const denied = await this.gateGuestWrite(actor, propertyId);
    if (denied) return denied;
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return attachGuestDocumentScan(host, propertyId, input, idem);
  }

  async readPropertyGuestDocumentScan(actor: ActorContext, propertyId: string, guestRef: string, documentId: string) {
    const denied = await this.gateGuestRead(actor, propertyId);
    if (denied) return denied;
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return readGuestDocumentScan(host, propertyId, guestRef, documentId);
  }

  async tryRemoveGuestDocument(
    actor: ActorContext,
    propertyId: string,
    input: { guestRef: string; documentId: string; reason: string },
    idem: IdempotencyKey,
  ) {
    const denied = await this.gateGuestWrite(actor, propertyId);
    if (denied) return denied;
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return removeGuestDocument(host, propertyId, input, idem);
  }

  async readPropertyGuestConsent(actor: ActorContext, propertyId: string, guestRef: string) {
    const denied = await this.gateGuestRead(actor, propertyId);
    if (denied) return denied;
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return readGuestConsent(host, propertyId, guestRef);
  }

  async tryUpdateGuestConsent(
    actor: ActorContext,
    propertyId: string,
    input: { guestRef: string; purpose: ConsentPurpose; status: ConsentStatus; source: ConsentSource },
    idem: IdempotencyKey,
  ) {
    const denied = await this.gateGuestWrite(actor, propertyId);
    if (denied) return denied;
    const parsed = ConsentWriteSchema.safeParse({
      purpose: input.purpose,
      status: input.status,
      source: input.source,
      idempotencyKey: idem.key,
    });
    if (!parsed.success) return { ok: false as const, error: VALIDATION_ERROR };
    const host = await this.guestDocHost(actor);
    if ('error' in host) return host;
    return updateGuestConsent(
      host,
      propertyId,
      { guestRef: input.guestRef, purpose: parsed.data.purpose, status: parsed.data.status, source: parsed.data.source },
      idem,
    );
  }

  /**
   * Check-in policy. Unreachable callers fail closed; this method itself does not catch transport.
   * `foreignPassport` (R6.2) is true when the guest has a live PASSPORT at this property whose
   * nationality is not India. Only the boolean leaves OrgDO, so no access row is written.
   */
  async checkInIdentityGate(input: {
    guestRef: string;
    propertyId: string;
  }): Promise<{ required: boolean; hasDocument: boolean; foreignPassport: boolean }> {
    this.assertRpcAvailable();
    const gate = identityGate(this.ctx.storage.sql, this.readGuestSettingsSync(), input);
    const foreignPassport = input.guestRef ? await this.hasForeignPassport(input) : false;
    return { ...gate, foreignPassport };
  }

  private async hasForeignPassport(input: { guestRef: string; propertyId: string }): Promise<boolean> {
    const guestRows = this.ctx.storage.sql
      .exec(`SELECT pii_key_id, erased_at FROM guest WHERE guest_id = ?`, input.guestRef)
      .toArray() as Array<{ pii_key_id: string; erased_at: number | null }>;
    const guest = guestRows[0];
    if (!guest || guest.erased_at != null) return false;
    const docs = this.ctx.storage.sql
      .exec(
        `SELECT id, doc_cipher, doc_iv FROM guest_document
         WHERE guest_ref = ? AND property_id = ? AND kind = 'PASSPORT' AND removed_at IS NULL
         ORDER BY created_at DESC, id DESC`,
        input.guestRef,
        input.propertyId,
      )
      .toArray() as Array<{ id: string; doc_cipher: unknown; doc_iv: unknown }>;
    if (docs.length === 0) return false;
    const vault = await this.vault();
    for (const doc of docs) {
      try {
        const fields = await vault.openDocument<{ nationality?: string }>(
          guest.pii_key_id,
          doc.id,
          blobToBytes(doc.doc_cipher),
          blobToBytes(doc.doc_iv),
        );
        const nationality = typeof fields.nationality === 'string' ? fields.nationality.toUpperCase() : '';
        if (nationality && nationality !== 'IN') return true;
      } catch {
        // An unreadable passport does not block check-in. The clerk can still add the record by hand.
      }
    }
    return false;
  }

  // ----- Form C persons (R6.2) -----

  private async sealFormC(
    id: string,
    plain: string,
    suffix = '',
  ): Promise<{ cipher: Uint8Array; iv: Uint8Array }> {
    const orgId = this.getOrgIdSync();
    if (!orgId) throw new Error(ORG_ID_UNSET);
    const key = await this.legalRetentionKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = new TextEncoder().encode(`${orgId}:${id}${suffix}`);
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad as BufferSource },
        key,
        new TextEncoder().encode(plain) as BufferSource,
      ),
    );
    return { cipher, iv };
  }

  private async openFormC<T>(id: string, cipher: unknown, iv: unknown, suffix = ''): Promise<T> {
    const orgId = this.getOrgIdSync();
    if (!orgId) throw new Error(ORG_ID_UNSET);
    const key = await this.legalRetentionKey();
    const aad = new TextEncoder().encode(`${orgId}:${id}${suffix}`);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: blobToBytes(iv) as BufferSource, additionalData: aad as BufferSource },
        key,
        blobToBytes(cipher) as BufferSource,
      ),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  }

  /**
   * Seal a person's Form C details under the org legal-retention key.
   * AAD `orgId:id` for the fields and `orgId:id:summary` for the name-and-nationality summary.
   * Same id + same fields hash is a replay. A different hash replaces the details (the tracker
   * row decides whether an edit is allowed). A row at another property is a miss.
   * Ciphertext is prepared before `transactionSync`.
   */
  async putFormCPerson(input: {
    id: string;
    propertyId: string;
    reservationId: string;
    guestRef?: string | null;
    fields: FormCPersonFields;
    updatedBy: string;
  }): Promise<{ ok: true } | { ok: false; error: typeof NOT_FOUND | typeof ORG_ID_UNSET | typeof INTERNAL_ERROR }> {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };
    const fieldsSha256 = await formCFieldsSha256(input.fields);
    const sealed = await this.sealFormC(input.id, canonicalFormCJson(input.fields));
    const summary: FormCSummary = {
      displayName: formCDisplayName(input.fields),
      nationality: input.fields.nationality,
    };
    const sealedSummary = await this.sealFormC(input.id, JSON.stringify(summary), ':summary');
    const guestRef = input.guestRef ?? null;
    try {
      return this.ctx.storage.transactionSync(() => {
        const rows = this.ctx.storage.sql
          .exec(
            `SELECT property_id, reservation_id, fields_sha256, removed_at FROM form_c_person WHERE id = ?`,
            input.id,
          )
          .toArray() as Array<{
          property_id: string;
          reservation_id: string;
          fields_sha256: string;
          removed_at: number | null;
        }>;
        const row = rows[0];
        const now = Date.now();
        if (row) {
          if (row.property_id !== input.propertyId || row.reservation_id !== input.reservationId) {
            return { ok: false as const, error: NOT_FOUND };
          }
          // A cleared row of the same stay is reused: a cancelled check-in drops the tracker row
          // and clears the details, and the deterministic booked-guest id comes back on re-check-in.
          // PropertyDO is the gate on whether a removed tracker row may be saved again.
          const revive = row.removed_at != null;
          if (!revive && row.fields_sha256 === fieldsSha256) return { ok: true as const };
          this.ctx.storage.sql.exec(
            `UPDATE form_c_person
             SET cipher = ?, iv = ?, fields_sha256 = ?, summary_cipher = ?, summary_iv = ?, guest_ref = ?,
                 updated_at = ?, updated_by = ?, removed_at = NULL
             WHERE id = ?`,
            sealed.cipher,
            sealed.iv,
            fieldsSha256,
            sealedSummary.cipher,
            sealedSummary.iv,
            guestRef,
            now,
            input.updatedBy,
            input.id,
          );
          return { ok: true as const };
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO form_c_person (
             id, property_id, reservation_id, guest_ref, cipher, iv, key_version, fields_sha256,
             summary_cipher, summary_iv, updated_at, updated_by
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          input.id,
          input.propertyId,
          input.reservationId,
          guestRef,
          sealed.cipher,
          sealed.iv,
          fieldsSha256,
          sealedSummary.cipher,
          sealedSummary.iv,
          now,
          input.updatedBy,
        );
        return { ok: true as const };
      });
    } catch {
      return { ok: false, error: INTERNAL_ERROR };
    }
  }

  /**
   * Name and nationality for a list. Only rows at `propertyId` are read. A summary that cannot
   * be decrypted is `null`; a miss is absent. No access row: nothing but the summary leaves.
   */
  async readFormCSummaries(input: {
    propertyId: string;
    ids: string[];
  }): Promise<{ ok: true; summaries: Record<string, FormCSummary | null> }> {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const summaries: Record<string, FormCSummary | null> = {};
    const ids = [...new Set(input.ids)].slice(0, 200);
    for (const id of ids) {
      const rows = this.ctx.storage.sql
        .exec(
          `SELECT summary_cipher, summary_iv FROM form_c_person
           WHERE id = ? AND property_id = ? AND removed_at IS NULL`,
          id,
          input.propertyId,
        )
        .toArray() as Array<{ summary_cipher: unknown; summary_iv: unknown }>;
      const row = rows[0];
      if (!row) continue;
      try {
        summaries[id] = await this.openFormC<FormCSummary>(id, row.summary_cipher, row.summary_iv, ':summary');
      } catch {
        summaries[id] = null;
      }
    }
    return { ok: true, summaries };
  }

  /**
   * The audited full read: decrypt, then one `form_c_access` row in the same call.
   * A row at another property, or a removed row, is `not_found` with nothing else.
   */
  async readFormCPerson(input: {
    id: string;
    propertyId: string;
    actorUserId: string;
  }): Promise<
    | { ok: true; fields: FormCPersonFields }
    | { ok: false; error: typeof NOT_FOUND | typeof DECRYPT_UNRESOLVED | typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    if (!this.getOrgIdSync()) return { ok: false, error: ORG_ID_UNSET };
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT cipher, iv FROM form_c_person WHERE id = ? AND property_id = ? AND removed_at IS NULL`,
        input.id,
        input.propertyId,
      )
      .toArray() as Array<{ cipher: unknown; iv: unknown }>;
    const row = rows[0];
    if (!row) return { ok: false, error: NOT_FOUND };
    let fields: FormCPersonFields;
    try {
      fields = await this.openFormC<FormCPersonFields>(input.id, row.cipher, row.iv);
    } catch {
      return { ok: false, error: DECRYPT_UNRESOLVED };
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO form_c_access (id, record_id, property_id, actor_user_id, at) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        input.id,
        input.propertyId,
        input.actorUserId,
        Date.now(),
      );
    });
    return { ok: true, fields };
  }

  /** Clear a removed row's ciphertext. Idempotent; a row at another property is left alone. */
  async clearFormCPerson(input: {
    id: string;
    propertyId: string;
  }): Promise<{ ok: true; cleared: boolean }> {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const cleared = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec(
          `SELECT removed_at FROM form_c_person WHERE id = ? AND property_id = ?`,
          input.id,
          input.propertyId,
        )
        .toArray() as Array<{ removed_at: number | null }>;
      if (rows.length === 0 || rows[0]!.removed_at != null) return false;
      this.ctx.storage.sql.exec(
        `UPDATE form_c_person
         SET cipher = x'', iv = x'', summary_cipher = x'', summary_iv = x'', removed_at = ?
         WHERE id = ? AND property_id = ?`,
        Date.now(),
        input.id,
        input.propertyId,
      );
      return true;
    });
    return { ok: true, cleared };
  }

  /** Org purge count: every Form C person row, removed shells included. */
  async countFormCPersons(): Promise<number> {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS n FROM form_c_person`)
      .toArray() as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  /** Guest erasure count: the guest's live BOOKED_GUEST records, kept as an immigration record. */
  async countFormCPersonsForGuest(guestRef: string): Promise<number> {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS n FROM form_c_person WHERE guest_ref = ? AND removed_at IS NULL`, guestRef)
      .toArray() as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  async countFormCAccessForTest(recordId: string): Promise<number> {
    this.assertUnsafeLocal('countFormCAccessForTest');
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS n FROM form_c_access WHERE record_id = ?`, recordId)
      .toArray() as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  async readFormCPersonRowForTest(
    id: string,
  ): Promise<{ guestRef: string | null; propertyId: string; removed: boolean; cipherBytes: number } | null> {
    this.assertUnsafeLocal('readFormCPersonRowForTest');
    const rows = this.ctx.storage.sql
      .exec(`SELECT guest_ref, property_id, removed_at, cipher FROM form_c_person WHERE id = ?`, id)
      .toArray() as Array<{ guest_ref: string | null; property_id: string; removed_at: number | null; cipher: unknown }>;
    const row = rows[0];
    if (!row) return null;
    return {
      guestRef: row.guest_ref,
      propertyId: row.property_id,
      removed: row.removed_at != null,
      cipherBytes: blobToBytes(row.cipher).byteLength,
    };
  }

  async listGuestDocumentPurgeKeys(
    guestRef: string,
  ): Promise<
    | { ok: true; scanKeys: string[]; computedKeys: string[]; prefixes: string[] }
    | { ok: false; error: typeof BULK_NOT_ADMITTED | typeof ORG_ID_UNSET }
  > {
    this.assertRpcAvailable();
    if (!this.lanes.admitBackground()) return { ok: false, error: BULK_NOT_ADMITTED };
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };
    return { ok: true, ...listGuestDocumentPurgeKeys(this.ctx.storage.sql, orgId, guestRef) };
  }

  async deleteGuestDocumentRows(
    guestRef: string,
  ): Promise<
    { ok: true; documents: number; consent: number } | { ok: false; error: typeof BULK_NOT_ADMITTED }
  > {
    this.assertRpcAvailable();
    if (!this.lanes.admitBackground()) return { ok: false, error: BULK_NOT_ADMITTED };
    const counts = this.ctx.storage.transactionSync(() => deleteGuestDocumentRows(this.ctx.storage.sql, guestRef));
    return { ok: true, ...counts };
  }

  async countGuestDocumentAccessForTest(documentId: string): Promise<number> {
    this.assertUnsafeLocal('countGuestDocumentAccessForTest');
    return countDocumentAccess(this.ctx.storage.sql, documentId);
  }

  /** Test helper: document, consent, and access row counts for one guest. */
  async countGuestDocumentResidueForTest(
    guestRef: string,
  ): Promise<{ documents: number; consent: number; access: number }> {
    this.assertUnsafeLocal('countGuestDocumentResidueForTest');
    const count = (sql: string) => {
      const rows = this.ctx.storage.sql.exec(sql, guestRef).toArray() as Array<{ n: number }>;
      return Number(rows[0]?.n ?? 0);
    };
    return {
      documents: count(`SELECT COUNT(*) AS n FROM guest_document WHERE guest_ref = ?`),
      consent: count(`SELECT COUNT(*) AS n FROM guest_consent WHERE guest_ref = ?`),
      access: count(`SELECT COUNT(*) AS n FROM guest_document_access WHERE guest_ref = ?`),
    };
  }

  private async gateFolioPost(actor: ActorContext, propertyId: string) {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false as const, error: ORG_ID_UNSET };
    const permDenied = await this.gatePermission(actor, propertyId, 'folio:post');
    if (permDenied) return permDenied;
    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;
    return null;
  }

  private async gateFolioRead(actor: ActorContext, propertyId: string) {
    this.assertRpcAvailable();
    this.lanes.touchInteractive();
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false as const, error: ORG_ID_UNSET };
    const permDenied = await this.gatePermission(actor, propertyId, 'folio:read');
    if (permDenied) return permDenied;
    const denied = await this.gateCoreEntitlement(orgId);
    if (denied) return denied;
    return null;
  }

  /**
   * Seal an individual buyer's details under the org legal-retention key.
   * Same id + same fields hash is a replay. Same id + a different hash conflicts.
   * Ciphertext is prepared before `transactionSync`.
   */
  async sealInvoiceBuyerSnapshot(
    actor: ActorContext,
    input: { id: string; propertyId: string; guestRef?: string; fields: GstBuyerFields; createdBy: string },
  ): Promise<
    | { ok: true }
    | { ok: false; error: typeof IDEM_KEY_REUSED | typeof ORG_ID_UNSET | typeof INTERNAL_ERROR }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
  > {
    const denied = await this.gateFolioPost(actor, input.propertyId);
    if (denied) return denied;
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };
    const fieldsSha256 = await gstBuyerFieldsSha256(input.fields);
    const key = await this.legalRetentionKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = new TextEncoder().encode(`${orgId}:${input.id}`);
    const plain = new TextEncoder().encode(canonicalGstBuyerJson(input.fields));
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad as BufferSource },
        key,
        plain as BufferSource,
      ),
    );
    const createdBy = input.createdBy;
    const guestRef = input.guestRef ?? null;
    try {
      return this.ctx.storage.transactionSync(() => {
        const existing = this.ctx.storage.sql
          .exec(
            `SELECT fields_sha256, property_id FROM invoice_buyer_snapshot WHERE id = ?`,
            input.id,
          )
          .toArray() as Array<{ fields_sha256: string; property_id: string }>;
        const row = existing[0];
        if (row) {
          if (row.fields_sha256 === fieldsSha256 && row.property_id === input.propertyId) {
            return { ok: true as const };
          }
          return { ok: false as const, error: IDEM_KEY_REUSED };
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO invoice_buyer_snapshot (
             id, property_id, guest_ref, cipher, iv, key_version, fields_sha256, created_at, created_by
           ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          input.id,
          input.propertyId,
          guestRef,
          cipher,
          iv,
          fieldsSha256,
          Date.now(),
          createdBy,
        );
        return { ok: true as const };
      });
    } catch (e) {
      const mapped = mapOrgCommandError(e);
      if (mapped?.error === IDEM_KEY_REUSED) return { ok: false as const, error: IDEM_KEY_REUSED };
      if (mapped?.error === ORG_ID_UNSET) return { ok: false as const, error: ORG_ID_UNSET };
      return { ok: false as const, error: INTERNAL_ERROR };
    }
  }

  async readInvoiceBuyerSnapshot(
    actor: ActorContext,
    input: {
      id: string;
      propertyId: string;
    },
  ): Promise<
    | { ok: true; fields: GstBuyerFields }
    | { ok: false; error: typeof NOT_FOUND | typeof ORG_ID_UNSET | typeof DECRYPT_UNRESOLVED }
    | { ok: false; error: typeof FORBIDDEN | typeof NOT_MEMBER | typeof SCOPE_MISMATCH }
    | { ok: false; error: typeof ENTITLEMENT_REQUIRED | typeof ENTITLEMENT_UNAVAILABLE }
  > {
    const denied = await this.gateFolioRead(actor, input.propertyId);
    if (denied) return denied;
    const orgId = this.getOrgIdSync();
    if (!orgId) return { ok: false, error: ORG_ID_UNSET };
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT property_id, cipher, iv FROM invoice_buyer_snapshot WHERE id = ?`,
        input.id,
      )
      .toArray() as unknown as Array<{ property_id: string; cipher: Uint8Array; iv: Uint8Array }>;
    const row = rows[0];
    if (!row || row.property_id !== input.propertyId) return { ok: false, error: NOT_FOUND };
    try {
      const key = await this.legalRetentionKey();
      const aad = new TextEncoder().encode(`${orgId}:${input.id}`);
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: blobToBytes(row.iv) as BufferSource,
            additionalData: aad as BufferSource,
          },
          key,
          blobToBytes(row.cipher) as BufferSource,
        ),
      );
      return { ok: true, fields: JSON.parse(new TextDecoder().decode(plain)) as GstBuyerFields };
    } catch {
      return { ok: false, error: DECRYPT_UNRESOLVED };
    }
  }

  async countInvoiceBuyerSnapshotsForGuest(guestRef: string): Promise<number> {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS n FROM invoice_buyer_snapshot WHERE guest_ref = ?`, guestRef)
      .toArray() as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  async countInvoiceBuyerSnapshots(): Promise<number> {
    this.assertRpcAvailable();
    const rows = this.ctx.storage.sql
      .exec(`SELECT COUNT(*) AS n FROM invoice_buyer_snapshot`)
      .toArray() as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }
}
