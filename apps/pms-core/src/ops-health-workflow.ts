import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { OpsHealthWorkflowParams, PmsEnv } from './env.js';
import {
  mergeOpsHealthPages,
  readOpsHealthPage,
  reconcileOpsHealth,
  type OpsHealthPageResult,
  type OpsSweepResult,
} from './ops-health-sweep.js';

/**
 * Scaling J2: the R7.2 health sweep as a Workflow, so the number of hotels no longer decides whether
 * one cron invocation finishes. One instance per 5-minute slot (`startOpsHealthSweep` picks the id).
 *
 * Steps: `read-page-<n>` reads one page of hotels (`readOpsHealthPage`: counts, names and firings of
 * that page only, well under the 1 MiB step-output limit), then `reconcile` merges every page and runs
 * the alert state machine (`reconcileOpsHealth`). `nowMs` comes from the params, so every page and the
 * reconcile evaluate against the same instant. Alert behaviour is the same code the inline sweep runs.
 *
 * A page step never reads alert state, so a retry is harmless. `reconcile` is idempotent on `ops_alert`
 * (delivered triggers are stamped `notified_at`); it is the only step that notifies. Retries are
 * bounded: a missing binding or a D1 outage fails the instance, no heartbeat goes out, and the external
 * monitor pages.
 */
const PAGE_STEP_CONFIG = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
  timeout: '5 minutes',
} as const;
const RECONCILE_STEP_CONFIG = {
  retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' },
  timeout: '5 minutes',
} as const;

/** Step outputs are plain JSON. `detail` is `Record<string, unknown>`, which the Workflow typing cannot prove serializable. */
type Wire = ReturnType<typeof JSON.parse>;

export class OpsHealthWorkflow extends WorkflowEntrypoint<PmsEnv, OpsHealthWorkflowParams> {
  async run(event: WorkflowEvent<OpsHealthWorkflowParams>, step: WorkflowStep): Promise<OpsSweepResult> {
    const { nowMs, pageSize } = event.payload;
    const env = this.env;
    const pages: OpsHealthPageResult[] = [];

    let after: string | null = null;
    let n = 0;
    do {
      const pageAfter = after;
      const page = (await step.do(`read-page-${n}`, PAGE_STEP_CONFIG, async () =>
        (await readOpsHealthPage(env, nowMs, pageAfter, { pageSize })) as Wire,
      )) as OpsHealthPageResult;
      pages.push(page);
      after = page.nextAfter;
      n += 1;
    } while (after !== null);

    const readings = mergeOpsHealthPages(pages);
    return (await step.do('reconcile', RECONCILE_STEP_CONFIG, async () =>
      (await reconcileOpsHealth(env, nowMs, readings)) as Wire,
    )) as OpsSweepResult;
  }
}
