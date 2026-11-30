#!/usr/bin/env node
/**
 * Production smoke (docs/runbooks/production-deploy.md): unauthenticated GETs only. It signs in as
 * nobody, books nothing and provisions nothing. Response bodies are never printed.
 *
 *   HOTEL_ORIGIN=https://...  OPS_ORIGIN=https://...
 *   HOTEL_CLERK_PUBLISHABLE_KEY=pk_live_...  OPS_CLERK_PUBLISHABLE_KEY=pk_live_...
 *   pnpm smoke:production
 *
 * Checks, all run, exit 1 if any fails:
 *   hotel  GET /health        200 with { ok: true } (reads platform D1 with SELECT 1)
 *   hotel  GET /              200 HTML, shared security headers, CSP lists the hotel Clerk origin
 *                             in script-src AND connect-src
 *   hotel  GET /v1/me/tenants 401 without a token (user scope: resolveActor runs first; no DO,
 *                             D1 or kill-switch lookup happens before it)
 *   ops    GET /              same page checks with the Ops Console's Clerk origin
 *   ops    GET /api/me        401 without a token (authenticateOperator runs before any PMS_OPS call)
 * A new custom domain takes a while to start answering, so each check is retried until a shared
 * deadline (about two minutes).
 */
/* global AbortSignal, setTimeout */
import { pathToFileURL } from 'node:url';
import {
  clerkOriginFromKey,
  healthProblems,
  originProblems,
  pageProblems,
  unauthorizedProblems,
} from './lib/production-deploy.mjs';

export const DEFAULTS = { totalMs: 120_000, intervalMs: 10_000, timeoutMs: 10_000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the checks. `fetchImpl`, `now` and `wait` are injectable so tests need no network and no
 * real clock. Returns [{ name, ok, detail }].
 */
export async function runSmoke(config, io = {}) {
  const fetchImpl = io.fetchImpl ?? fetch;
  const now = io.now ?? Date.now;
  const wait = io.wait ?? sleep;
  const log = io.log ?? ((l) => console.log(l));
  const opts = { ...DEFAULTS, ...(io.options ?? {}) };
  const deadline = now() + opts.totalMs;

  const hotelClerk = clerkOriginFromKey(config.hotelKey);
  const opsClerk = clerkOriginFromKey(config.opsKey);

  const get = async (origin, path) => {
    const res = await fetchImpl(`${origin}${path}`, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'text/html,application/json', 'user-agent': 'hospai-production-smoke' },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    return res;
  };

  const checks = [
    {
      name: 'hotel GET /health',
      run: async () => {
        const res = await get(config.hotelOrigin, '/health');
        return healthProblems({ status: res.status, bodyText: await res.text() });
      },
    },
    {
      name: 'hotel GET / (page, headers, CSP)',
      run: async () => {
        const res = await get(config.hotelOrigin, '/');
        await res.arrayBuffer();
        return pageProblems(
          { status: res.status, contentType: res.headers.get('content-type'), headers: res.headers },
          hotelClerk,
        );
      },
    },
    {
      name: 'hotel GET /v1/me/tenants without a token is 401',
      run: async () => {
        const res = await get(config.hotelOrigin, '/v1/me/tenants');
        await res.arrayBuffer();
        return unauthorizedProblems({ status: res.status });
      },
    },
    {
      name: 'ops GET / (page, headers, CSP)',
      run: async () => {
        const res = await get(config.opsOrigin, '/');
        await res.arrayBuffer();
        return pageProblems(
          { status: res.status, contentType: res.headers.get('content-type'), headers: res.headers },
          opsClerk,
        );
      },
    },
    {
      name: 'ops GET /api/me without a token is 401',
      run: async () => {
        const res = await get(config.opsOrigin, '/api/me');
        await res.arrayBuffer();
        return unauthorizedProblems({ status: res.status });
      },
    },
  ];

  const results = [];
  for (const check of checks) {
    let problems = ['not attempted'];
    for (let attempt = 1; ; attempt++) {
      try {
        problems = await check.run();
      } catch (e) {
        // Error name only: a message could carry a URL or a body fragment.
        problems = [`request failed (${e?.name ?? 'error'})`];
      }
      if (problems.length === 0 || now() + opts.intervalMs >= deadline) break;
      await wait(opts.intervalMs);
    }
    const ok = problems.length === 0;
    const detail = ok ? '' : problems.join('; ');
    results.push({ name: check.name, ok, detail });
    log(ok ? `PASS  ${check.name}` : `FAIL  ${check.name}: ${detail}`);
  }
  return results;
}

/** Reads and validates the four inputs; returns { config } or { errors }. */
export function readConfig(env) {
  const errors = [];
  const need = (n) => {
    if (!env[n] || !String(env[n]).trim()) errors.push(`${n} is required`);
    return String(env[n] ?? '').trim();
  };
  const hotelOrigin = need('HOTEL_ORIGIN');
  const opsOrigin = need('OPS_ORIGIN');
  const hotelKey = need('HOTEL_CLERK_PUBLISHABLE_KEY');
  const opsKey = need('OPS_CLERK_PUBLISHABLE_KEY');
  for (const [n, v] of [['HOTEL_ORIGIN', hotelOrigin], ['OPS_ORIGIN', opsOrigin]]) {
    if (v && originProblems(v).length > 0) errors.push(`${n} must be a bare https origin`);
  }
  for (const [n, v] of [['HOTEL_CLERK_PUBLISHABLE_KEY', hotelKey], ['OPS_CLERK_PUBLISHABLE_KEY', opsKey]]) {
    if (v && (!v.startsWith('pk_live_') || !clerkOriginFromKey(v))) errors.push(`${n} must be a valid pk_live_ key`);
  }
  return errors.length ? { errors } : { config: { hotelOrigin, opsOrigin, hotelKey, opsKey } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = readConfig(process.env);
  if (parsed.errors) {
    for (const e of parsed.errors) console.error(e);
    process.exit(1);
  }
  const results = await runSmoke(parsed.config);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed === 0 ? `Production smoke: ${results.length} checks passed.` : `Production smoke: ${failed} of ${results.length} checks FAILED.`);
  process.exit(failed === 0 ? 0 : 1);
}
