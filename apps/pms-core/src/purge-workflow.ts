/** §4.8 PurgeWorkflow — guest + org step plans with HALT-always-certifies wrapper. */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { PROPERTY_GUEST_PII_COLUMNS } from '@hospai/contracts';
import { logError } from '@hospai/observability';
import {
  locationHintFromTimeZone,
  resolveOrgEntitlementStub,
  resolveOrgStub,
  resolvePropertyStub,
} from '@hospai/tenant-router';
import type { PmsEnv, PurgeWorkflowParams } from './env.js';
import { isJurisdictionSimulate } from './env.js';
import {
  assertEventLogPrefixEmpty,
  cityLedgerStatementsPrefixForProperty,
  deleteEventLogPrefix,
  eventLogPrefixesForOrg,
  hasEventLogR2,
  invoicesPrefixForProperty,
  reportsPrefixForProperty,
} from './event-log.js';
import { mapPool } from './map-pool.js';
import type { OrgDO } from './org-do.js';
import type { OrgEntitlementDO } from './org-entitlement-do.js';
import type { PropertyDO } from './property-do.js';
import {
  appendPurgeCertificate,
  evaluateOrgRetention,
  getOrgRetentionRow,
  initialStores,
  replaceStore,
  type PurgeStoreRecord,
} from './purge-certificate.js';
import { deleteUserOrgRowsForOrg } from './user-org-index.js';
import {
  assertTenantActive,
  getProperty,
  listPropertiesForOrg,
  trySetOrgStatus,
  trySetPropertyStatus,
} from './registry.js';

export type { PurgeWorkflowParams };

const ORG_PURGE_PAGE_LIMIT = 50;

/**
 * Hotels (and R2 prefixes) visited at once inside one purge/erasure step (scaling J3). Each call
 * is one DO RPC, D1 write or R2 delete; 8 keeps a 50-hotel page to ~7 rounds without opening
 * enough concurrent subrequests to crowd the per-invocation limit or hammer one D1 database.
 * Results and certificate rows stay in input order; a failure still fails the step.
 */
export const PURGE_PROPERTY_CONCURRENCY = 8;

export class HaltError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'HaltError';
    this.reason = reason;
  }
}

/** Every R2 prefix an org purge deletes and verifies: org and hotel event logs, then per-hotel docs. */
function allPurgeR2Prefixes(orgId: string, propertyIds: string[]): string[] {
  return [
    ...eventLogPrefixesForOrg(orgId, propertyIds),
    ...propertyIds.flatMap((propertyId) => [
      reportsPrefixForProperty(propertyId),
      invoicesPrefixForProperty(propertyId),
      cityLedgerStatementsPrefixForProperty(propertyId),
    ]),
  ];
}

function subjectsFor(params: PurgeWorkflowParams): unknown {
  if (params.kind === 'guest') {
    return [{ guestRef: params.guestRef, piiKeyId: params.piiKeyId }];
  }
  return [{ orgId: params.orgId }];
}

async function runOrgPlan(
  env: PmsEnv,
  params: Extract<PurgeWorkflowParams, { kind: 'org' }>,
  step: WorkflowStep,
  stores: PurgeStoreRecord[],
): Promise<void> {
  let invoiceBuyerSnapshots = 0;
  let formCPersons = 0;
  await step.do('retention-gate', async () => {
    const row = await getOrgRetentionRow(env, params.orgId);
    if (!row) throw new HaltError('org_not_found');
    const now = params.nowMs ?? Date.now();
    const result = evaluateOrgRetention(row, now);
    if (!result.ok) throw new HaltError(result.reason);
  });

  const snapshot = await step.do('close-traffic', async () => {
    const propertyIds: string[] = [];
    let after: string | null = null;
    do {
      const page = await listPropertiesForOrg(env, params.orgId, {
        after,
        limit: ORG_PURGE_PAGE_LIMIT,
      });
      // Read-only gate per hotel; a failure halts the step as before.
      await mapPool(page.rows, PURGE_PROPERTY_CONCURRENCY, async (row) => {
        const gate = await assertTenantActive(env, {
          propertyId: row.propertyId,
          orgId: params.orgId,
          allowedOrgStatuses: ['closing'],
        });
        if (!gate.ok) {
          throw new HaltError(gate.error === 'not_found' ? 'subject_missing' : 'tenant_not_active');
        }
      });
      for (const row of page.rows) propertyIds.push(row.propertyId);
      after = page.nextAfter;
    } while (after);

    const orgFlip = await trySetOrgStatus(env, params.orgId, 'purging');
    if (!orgFlip.ok) throw new HaltError(orgFlip.error);

    // Idempotent UPDATE ... SET status, safe to repeat on a step retry.
    await mapPool(propertyIds, PURGE_PROPERTY_CONCURRENCY, async (propertyId) => {
      const propFlip = await trySetPropertyStatus(env, propertyId, 'purging');
      if (!propFlip.ok) throw new HaltError(propFlip.error);
    });

    return { propertyIds };
  });

  await step.do('shred-keys', async () => {
    const org = resolveOrgStub(env.ORG_DO, { orgId: params.orgId }) as DurableObjectStub<OrgDO>;
    const result = await org.shredRemainingGuestKeys();
    if (!result.ok) throw new HaltError(result.error);
    replaceStore(stores, {
      store: 'key_store',
      status: 'reached',
      deleted: result.shredded,
      note: 'colocated_in_org_do',
    });
  });

  let propertyDeletedTotal = 0;
  let propertyPage = 0;
  for (let offset = 0; offset < snapshot.propertyIds.length; offset += ORG_PURGE_PAGE_LIMIT) {
    const batch = snapshot.propertyIds.slice(offset, offset + ORG_PURGE_PAGE_LIMIT);
    const pageIndex = propertyPage;
    const pageDeleted = await step.do(`purge-property-do-page-${pageIndex}`, async () => {
      const simulateJurisdiction = isJurisdictionSimulate(env);
      // purgeStorageForTenant is idempotent (a repeat finds nothing left to delete). Counts are
      // summed in input order, so the total matches the sequential walk.
      const deletedPerProperty = await mapPool(batch, PURGE_PROPERTY_CONCURRENCY, async (propertyId) => {
        const property = await getProperty(env, propertyId);
        if (!property) throw new HaltError('subject_missing');
        const locationHint = locationHintFromTimeZone(property.timeZone);
        const stub = resolvePropertyStub(
          env.PROPERTY_DO,
          {
            orgId: property.orgId,
            propertyId: property.propertyId,
            jurisdiction: property.jurisdiction,
            locationHint,
          },
          { simulateJurisdiction },
        ) as DurableObjectStub<PropertyDO>;
        const result = await stub.purgeStorageForTenant();
        if (!result.ok) throw new HaltError(result.error);
        return result.deletedApprox;
      });
      return deletedPerProperty.reduce((sum, n) => sum + n, 0);
    });
    propertyDeletedTotal += pageDeleted;
    propertyPage += 1;
  }
  replaceStore(stores, { store: 'property_do', status: 'reached', deleted: propertyDeletedTotal });

  await step.do('count-invoice-buyer-snapshots', async () => {
    const org = resolveOrgStub(env.ORG_DO, { orgId: params.orgId }) as DurableObjectStub<OrgDO>;
    invoiceBuyerSnapshots = await org.countInvoiceBuyerSnapshots();
  });

  await step.do('count-form-c-persons', async () => {
    const org = resolveOrgStub(env.ORG_DO, { orgId: params.orgId }) as DurableObjectStub<OrgDO>;
    formCPersons = await org.countFormCPersons();
  });

  await step.do('purge-org-do', async () => {
    const org = resolveOrgStub(env.ORG_DO, { orgId: params.orgId }) as DurableObjectStub<OrgDO>;
    const orgResult = await org.purgeStorageForTenant();
    if (!orgResult.ok) throw new HaltError(orgResult.error);

    const entStub = resolveOrgEntitlementStub(
      env.ORG_ENTITLEMENT_DO,
      params.orgId,
    ) as DurableObjectStub<OrgEntitlementDO>;
    const entResult = await entStub.purgeStorageForTenant();

    replaceStore(stores, {
      store: 'org_do',
      status: 'reached',
      deleted: orgResult.deletedApprox + entResult.deletedApprox,
      note: 'includes_entitlement_do',
    });
    replaceStore(stores, {
      store: 'org_do_tax_invoice_buyer',
      status: invoiceBuyerSnapshots === 0 ? 'skipped' : 'reached',
      ...(invoiceBuyerSnapshots === 0
        ? { reason: 'none' as const }
        : { deleted: invoiceBuyerSnapshots }),
    });
    replaceStore(stores, {
      store: 'org_do_form_c',
      status: formCPersons === 0 ? 'skipped' : 'reached',
      ...(formCPersons === 0 ? { reason: 'none' as const } : { deleted: formCPersons }),
    });
  });

  await step.do(hasEventLogR2(env) ? 'purge-r2' : 'skip-r2', async () => {
    if (!hasEventLogR2(env) || !env.EVENT_LOG_R2) return;
    const bucket = env.EVENT_LOG_R2;
    // The prefixes are disjoint (event-log, reports, invoices, city-ledger statements), and a
    // prefix delete is idempotent, so they can run side by side. The sum is order-free.
    const counts = await mapPool(
      allPurgeR2Prefixes(params.orgId, snapshot.propertyIds),
      PURGE_PROPERTY_CONCURRENCY,
      (prefix) => deleteEventLogPrefix(bucket, prefix),
    );
    const deleted = counts.reduce((sum, n) => sum + n, 0);
    replaceStore(stores, { store: 'r2', status: 'reached', deleted });
  });

  await step.do('purge-pending-command-open', async () => {
    if (snapshot.propertyIds.length === 0) return;
    const placeholders = snapshot.propertyIds.map(() => '?').join(',');
    await env.PLATFORM_DB.prepare(
      `DELETE FROM pending_command_open WHERE property_id IN (${placeholders})`,
    )
      .bind(...snapshot.propertyIds)
      .run();
  });

  await step.do('purge-user-org', async () => {
    const deleted = await deleteUserOrgRowsForOrg(env, params.orgId);
    replaceStore(stores, { store: 'platform_user_org', status: 'reached', deleted });
  });

  await step.do('purge-guest-documents-r2', async () => {
    if (!env.GUEST_DOCS_R2) {
      replaceStore(stores, { store: 'r2_guest_documents', status: 'skipped', reason: 'no_r2_binding' });
      return;
    }
    const deleted = await deleteEventLogPrefix(env.GUEST_DOCS_R2, `guest-docs/${params.orgId}/`);
    replaceStore(stores, {
      store: 'r2_guest_documents',
      status: deleted > 0 ? 'reached' : 'skipped',
      ...(deleted > 0 ? { deleted } : { reason: 'none' }),
    });
  });

  await step.do('skip-iceberg', async () => {
    // Iceberg is out of scope — already skipped in initialStores.
  });

  await step.do('verify', async () => {
    const currentIds: string[] = [];
    let after: string | null = null;
    do {
      const page = await listPropertiesForOrg(env, params.orgId, {
        after,
        limit: ORG_PURGE_PAGE_LIMIT,
      });
      for (const row of page.rows) {
        currentIds.push(row.propertyId);
      }
      after = page.nextAfter;
    } while (after);

    const snapshotSet = new Set(snapshot.propertyIds);
    const currentSet = new Set(currentIds);
    if (snapshotSet.size !== currentSet.size) throw new HaltError('unexpected_subject');
    for (const id of snapshotSet) {
      if (!currentSet.has(id)) throw new HaltError('subject_missing');
    }
    for (const id of currentSet) {
      if (!snapshotSet.has(id)) throw new HaltError('unexpected_subject');
    }

    const simulateJurisdiction = isJurisdictionSimulate(env);
    await mapPool(snapshot.propertyIds, PURGE_PROPERTY_CONCURRENCY, async (propertyId) => {
      const property = await getProperty(env, propertyId);
      if (!property) throw new HaltError('subject_missing');
      const locationHint = locationHintFromTimeZone(property.timeZone);
      const stub = resolvePropertyStub(
        env.PROPERTY_DO,
        {
          orgId: property.orgId,
          propertyId: property.propertyId,
          jurisdiction: property.jurisdiction,
          locationHint,
        },
        { simulateJurisdiction },
      ) as DurableObjectStub<PropertyDO>;
      const count = await stub.countNonBookkeepingRows();
      if (count !== 0) throw new HaltError('verify_residue');
    });

    const org = resolveOrgStub(env.ORG_DO, { orgId: params.orgId }) as DurableObjectStub<OrgDO>;
    if ((await org.countNonBookkeepingRows()) !== 0) throw new HaltError('verify_residue');

    const entStub = resolveOrgEntitlementStub(
      env.ORG_ENTITLEMENT_DO,
      params.orgId,
    ) as DurableObjectStub<OrgEntitlementDO>;
    if ((await entStub.countNonBookkeepingRows()) !== 0) throw new HaltError('verify_residue');

    const r2 = stores.find((s) => s.store === 'r2');
    if (r2?.status === 'reached') {
      if (!env.EVENT_LOG_R2) throw new HaltError('verify_r2_residue');
      const bucket = env.EVENT_LOG_R2;
      await mapPool(
        allPurgeR2Prefixes(params.orgId, snapshot.propertyIds),
        PURGE_PROPERTY_CONCURRENCY,
        async (prefix) => {
          try {
            await assertEventLogPrefixEmpty(bucket, prefix);
          } catch {
            throw new HaltError('verify_r2_residue');
          }
        },
      );
    }
  });

  await step.do('certify', async () => {
    const orgFlip = await trySetOrgStatus(env, params.orgId, 'purged');
    if (!orgFlip.ok) throw new HaltError(orgFlip.error);

    // Idempotent status UPDATE; the certificate below is still one row per purge, written after.
    await mapPool(snapshot.propertyIds, PURGE_PROPERTY_CONCURRENCY, async (propertyId) => {
      const propFlip = await trySetPropertyStatus(env, propertyId, 'purged');
      if (!propFlip.ok) throw new HaltError(propFlip.error);
    });

    const subjects = [
      { orgId: params.orgId },
      ...snapshot.propertyIds.map((propertyId) => ({ propertyId })),
    ];

    await appendPurgeCertificate(env, {
      workflowId: params.workflowId,
      kind: 'org',
      orgId: params.orgId,
      subjects,
      stores,
      operatorUserId: params.operatorUserId,
      outcome: 'certified',
      started: params.started,
    });
  });
}

/**
 * Guest plan — verify shred → property reached deleted:0 → clear blobs → skips → VERIFY → CERTIFY.
 * PropertyDO guest-PII column gate lands in Task 10; here we record reached deleted:0.
 */
async function runGuestPlan(
  env: PmsEnv,
  params: Extract<PurgeWorkflowParams, { kind: 'guest' }>,
  step: WorkflowStep,
  stores: PurgeStoreRecord[],
): Promise<void> {
  const org = () =>
    resolveOrgStub(env.ORG_DO, { orgId: params.orgId }) as DurableObjectStub<OrgDO>;

  await step.do('verify-shred', async () => {
    const result = await org().verifyGuestKeyShredded(params.guestRef);
    if (!result.ok) throw new HaltError(result.error);
    if (!result.shredded) throw new HaltError('key_not_shredded');
    replaceStore(stores, {
      store: 'key_store',
      status: 'reached',
      deleted: 0,
      note: 'shred_verified',
    });
  });

  await step.do('property-do-guest-pii', async () => {
    if (PROPERTY_GUEST_PII_COLUMNS.length === 0) {
      replaceStore(stores, {
        store: 'property_do',
        status: 'reached',
        deleted: 0,
        note: 'guest_pii_columns_empty',
      });
      return;
    }
    const simulateJurisdiction = isJurisdictionSimulate(env);
    let deleted = 0;
    let after: string | null = null;
    do {
      const page = await listPropertiesForOrg(env, params.orgId, {
        after,
        limit: ORG_PURGE_PAGE_LIMIT,
      });
      // purgeGuestPiiColumns is idempotent (clears the columns for this guest; a repeat clears 0).
      const counts = await mapPool(page.rows, PURGE_PROPERTY_CONCURRENCY, async (row) => {
        const locationHint = locationHintFromTimeZone(row.timeZone);
        const stub = resolvePropertyStub(
          env.PROPERTY_DO,
          {
            orgId: row.orgId,
            propertyId: row.propertyId,
            jurisdiction: row.jurisdiction,
            locationHint,
          },
          { simulateJurisdiction },
        ) as DurableObjectStub<PropertyDO>;
        const result = await stub.purgeGuestPiiColumns(params.guestRef);
        if (!result.ok) throw new HaltError(result.error);
        return result.deleted;
      });
      for (const n of counts) deleted += n;
      after = page.nextAfter;
    } while (after);
    replaceStore(stores, {
      store: 'property_do',
      status: 'reached',
      deleted,
      note: 'billed_party_cleared',
    });
  });

  await step.do('clear-guest-blobs', async () => {
    const result = await org().clearGuestProfileBlobs(params.guestRef);
    if (!result.ok) throw new HaltError(result.error);
    replaceStore(stores, {
      store: 'org_do',
      status: 'reached',
      deleted: 0,
      note: 'profile_blobs_cleared; guest_document_access kept without PII',
    });
  });

  await step.do('retain-invoice-buyer', async () => {
    const counted = await org().countInvoiceBuyerSnapshotsForGuest(params.guestRef);
    replaceStore(stores, {
      store: 'org_do_tax_invoice_buyer',
      status: 'retained',
      reason: 'tax_invoice_retention',
      count: counted,
    });
  });

  await step.do('retain-form-c', async () => {
    const counted = await org().countFormCPersonsForGuest(params.guestRef);
    replaceStore(stores, {
      store: 'org_do_form_c',
      status: 'retained',
      reason: 'immigration_record_retention',
      count: counted,
    });
  });

  await step.do('org-do-guest-documents', async () => {
    const listed = await org().listGuestDocumentPurgeKeys(params.guestRef);
    if (!listed.ok) throw new HaltError(listed.error);
    if (listed.scanKeys.length > 0 && !env.GUEST_DOCS_R2) throw new HaltError('guest_docs_r2_unbound');
    let deleted = 0;
    if (env.GUEST_DOCS_R2) {
      const bucket = env.GUEST_DOCS_R2;
      // head + delete per key is idempotent: a retry finds the key gone and counts 0 for it.
      const keyCounts = await mapPool(
        [...listed.scanKeys, ...listed.computedKeys],
        PURGE_PROPERTY_CONCURRENCY,
        async (key) => {
          const head = await bucket.head(key);
          if (!head) return 0;
          await bucket.delete(key);
          return 1;
        },
      );
      for (const n of keyCounts) deleted += n;
      const prefixCounts = await mapPool(listed.prefixes, PURGE_PROPERTY_CONCURRENCY, (prefix) =>
        deleteEventLogPrefix(bucket, prefix),
      );
      for (const n of prefixCounts) deleted += n;
    }
    const cleared = await org().deleteGuestDocumentRows(params.guestRef);
    if (!cleared.ok) throw new HaltError(cleared.error);
    replaceStore(stores, {
      store: 'r2_guest_documents',
      status: deleted > 0 ? 'reached' : 'skipped',
      ...(deleted > 0 ? { deleted } : { reason: 'none' }),
    });
  });

  await step.do(hasEventLogR2(env) ? 'retain-r2' : 'skip-r2', async () => {
    if (!hasEventLogR2(env)) return;
    replaceStore(stores, {
      store: 'r2',
      status: 'retained',
      reason: 'pii_by_reference_event_log',
    });
  });

  await step.do('skip-iceberg', async () => {
    // Iceberg is out of scope — already skipped in initialStores.
  });

  await step.do('verify-key-state', async () => {
    const result = await org().verifyGuestKeyShredded(params.guestRef);
    if (!result.ok) throw new HaltError(result.error);
    if (!result.shredded) throw new HaltError('verify_key_failed');
  });

  await step.do('certify', async () => {
    await appendPurgeCertificate(env, {
      workflowId: params.workflowId,
      kind: 'guest',
      orgId: params.orgId,
      subjects: subjectsFor(params),
      stores,
      operatorUserId: params.operatorUserId,
      outcome: 'certified',
      started: params.started,
    });
  });
}

export class PurgeWorkflow extends WorkflowEntrypoint<PmsEnv, PurgeWorkflowParams> {
  async run(event: WorkflowEvent<PurgeWorkflowParams>, step: WorkflowStep): Promise<void> {
    const params = event.payload;
    const workflowId = params.workflowId;
    const stores = initialStores(this.env);
    try {
      if (params.kind === 'guest') {
        await runGuestPlan(this.env, params, step, stores);
      } else {
        await runOrgPlan(this.env, params, step, stores);
      }
    } catch (e) {
      const reason =
        e instanceof HaltError ? e.reason : e instanceof Error ? e.message : String(e);
      await appendPurgeCertificate(this.env, {
        workflowId,
        kind: params.kind,
        orgId: params.orgId,
        subjects: subjectsFor(params),
        stores,
        operatorUserId: params.operatorUserId,
        outcome: 'halted',
        haltReason: reason,
        started: params.started,
      });
      // Ops signal (R7.2): workflow id, kind and a reason code only. Unexpected errors log a fixed
      // code, never their message, so no subject data reaches the logs.
      logError(
        { moduleId: 'pms.core', orgId: params.orgId },
        {
          msg: 'purge.verify_failed',
          workflow_id: workflowId,
          kind: params.kind,
          halt_reason: e instanceof HaltError ? e.reason : 'unexpected_error',
        },
      );
      // Certificate is already in D1 (attempt counter reads certificates, not instance state).
      // Rethrow so the Workflow instance is marked failed — operators must not see a green
      // run for a residue HALT (operational silent success).
      throw e instanceof Error ? e : new Error(reason);
    }
  }
}
