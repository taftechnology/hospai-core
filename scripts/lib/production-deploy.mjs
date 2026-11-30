/**
 * Pure checks for the production deploy (docs/runbooks/production-deploy.md). No I/O: the scripts
 * `production-preflight.mjs` and `smoke-production.mjs` read files and call the network, and pass
 * what they got to these functions. Messages name a file and a setting, never a value.
 */

/* global URL, Buffer */

export const PMS_FILE = 'apps/pms-core/wrangler.jsonc';
export const ADMIN_FILE = 'apps/web-admin/wrangler.jsonc';

export const HOTEL_REQUIRED_SECRETS = ['CLERK_SECRET_KEY', 'HOSPAI_ORG_MASTER_KEY'];
export const OPS_REQUIRED_SECRETS = ['CLERK_SECRET_KEY'];

const isStr = (v) => typeof v === 'string' && v.trim() !== '';

// ---------------------------------------------------------------- Clerk keys

/**
 * The Clerk Frontend API host inside a publishable key (`pk_live_<base64(host$)>`), or null when the
 * key is not shaped like one.
 */
export function clerkHostFromKey(key) {
  if (typeof key !== 'string') return null;
  const m = /^pk_(?:test|live)_([A-Za-z0-9+/_-]+={0,2})$/.exec(key);
  if (!m) return null;
  let text;
  try {
    text = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return null;
  }
  if (!text.endsWith('$')) return null;
  const host = text.slice(0, -1);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
  return host;
}

/** `https://<host>`, the origin the hotel/ops CSP must list for this key; null if the key is bad. */
export function clerkOriginFromKey(key) {
  const host = clerkHostFromKey(key);
  return host ? `https://${host}` : null;
}

/**
 * True when `host` is on the Clerk instance's domain: the Clerk host without a leading `clerk.` is
 * the root, and `host` must be the root or a subdomain of it (so `evilexample.com` is not
 * `example.com`). A root without a dot (a bare TLD) is never used.
 */
export function hostOnClerkDomain(host, clerkHost) {
  if (!isStr(host) || !isStr(clerkHost)) return false;
  let root = clerkHost;
  if (root.startsWith('clerk.') && root.slice('clerk.'.length).includes('.')) {
    root = root.slice('clerk.'.length);
  }
  return host === root || host.endsWith(`.${root}`);
}

// ---------------------------------------------------------------- origins

/** Why `value` cannot be the single authorized origin of a production Worker. Empty list = fine. */
export function originProblems(value) {
  if (!isStr(value)) return ['is missing or empty'];
  if (value.includes(',')) return ['must be exactly one origin, not a list'];
  if (value.includes('*')) return ['must not contain a wildcard'];
  let url;
  try {
    url = new URL(value);
  } catch {
    return ['is not a valid URL'];
  }
  const problems = [];
  if (url.protocol !== 'https:') problems.push('must use https');
  if (url.port !== '') problems.push('must not name a port');
  if (url.username || url.password) problems.push('must not carry credentials');
  if (value !== url.origin) {
    problems.push('must be a bare origin: lowercase, no path, query, fragment or trailing slash');
  }
  const host = url.hostname;
  if (host === 'localhost' || host.endsWith('.localhost')) problems.push('must not be localhost');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) problems.push('must be a hostname, not an IP address');
  if (!host.includes('.')) problems.push('must be a full hostname');
  if (host.endsWith('.workers.dev') || host.endsWith('.pages.dev')) {
    problems.push('must be a domain we own, not workers.dev or pages.dev (a Clerk production instance needs one)');
  }
  return problems;
}

// ---------------------------------------------------------------- config

const PEM_PUBLIC = /^-----BEGIN PUBLIC KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PUBLIC KEY-----\s*$/;

export function isPemPublicKey(value) {
  if (typeof value !== 'string') return false;
  const m = PEM_PUBLIC.exec(value.trim());
  if (!m) return false;
  const body = m[1].replace(/\s+/g, '');
  return body.length >= 100 && body.length % 4 === 0;
}

/** A placeholder id: empty, all zeros, or zeros ending in one digit (the top-level 0000...0002 style). */
export function isPlaceholderId(value) {
  return !isStr(value) || /^0{20,}[0-9a-f]?$/i.test(value.trim().replace(/-/g, ''));
}

function routeEntries(envCfg) {
  const out = [];
  if (envCfg.route !== undefined) out.push(envCfg.route);
  if (Array.isArray(envCfg.routes)) out.push(...envCfg.routes);
  return out;
}

/** 'ok' | 'not_custom_domain' | 'missing' for the route that serves exactly `host`. */
export function customDomainRouteState(envCfg, host) {
  let state = 'missing';
  for (const r of routeEntries(envCfg)) {
    if (r && typeof r === 'object' && r.pattern === host) {
      if (r.custom_domain === true) return 'ok';
      state = 'not_custom_domain';
    }
  }
  return state;
}

const names = (list, pick) => (Array.isArray(list) ? list.map(pick).filter(isStr) : []);

function queueNames(envCfg) {
  const q = envCfg.queues ?? {};
  const out = [];
  for (const p of q.producers ?? []) out.push(p?.queue);
  for (const c of q.consumers ?? []) out.push(c?.queue, c?.dead_letter_queue);
  return [...new Set(out.filter(isStr))];
}

/**
 * Validates env.production of both wrangler configs. `pms` and `admin` are the parsed
 * wrangler.jsonc objects. Returns every problem, not just the first.
 */
export function validateProductionConfig({ pms, admin }) {
  const errors = [];
  const warnings = [];
  const add = (file, setting, text) => errors.push(`${file}: ${setting} ${text}`);

  const apps = [
    { id: 'hotel', file: PMS_FILE, cfg: pms },
    { id: 'ops', file: ADMIN_FILE, cfg: admin },
  ];
  const info = {};
  const stagingKeys = [];
  const stagingOrigins = [];
  for (const a of apps) {
    const s = a.cfg?.env?.staging;
    if (s?.vars?.CLERK_PUBLISHABLE_KEY) stagingKeys.push(s.vars.CLERK_PUBLISHABLE_KEY);
    if (s?.vars?.CLERK_AUTHORIZED_PARTIES) stagingOrigins.push(s.vars.CLERK_AUTHORIZED_PARTIES);
  }

  for (const a of apps) {
    const prod = a.cfg?.env?.production;
    const rec = (info[a.id] = { key: null, origin: null, host: null });
    if (!prod || typeof prod !== 'object') {
      add(a.file, 'env.production', 'is missing');
      continue;
    }
    const vars = prod.vars ?? {};

    // Publishable key.
    const keySetting = 'env.production.vars.CLERK_PUBLISHABLE_KEY';
    if (!isStr(vars.CLERK_PUBLISHABLE_KEY)) {
      add(a.file, keySetting, 'is missing or empty (the Clerk production instance does not exist yet, or its key is not entered)');
    } else if (!vars.CLERK_PUBLISHABLE_KEY.startsWith('pk_live_')) {
      add(a.file, keySetting, 'must be a production key (starts with pk_live_)');
    } else {
      const host = clerkHostFromKey(vars.CLERK_PUBLISHABLE_KEY);
      if (!host) add(a.file, keySetting, 'does not decode to a valid Clerk host');
      else {
        rec.key = vars.CLERK_PUBLISHABLE_KEY;
        rec.host = host;
      }
      if (stagingKeys.includes(vars.CLERK_PUBLISHABLE_KEY)) add(a.file, keySetting, 'equals a staging key');
    }

    // Authorized origin.
    const orgSetting = 'env.production.vars.CLERK_AUTHORIZED_PARTIES';
    const oProblems = originProblems(vars.CLERK_AUTHORIZED_PARTIES);
    for (const p of oProblems) add(a.file, orgSetting, p);
    let originHost = null;
    if (oProblems.length === 0) {
      rec.origin = vars.CLERK_AUTHORIZED_PARTIES;
      originHost = new URL(rec.origin).hostname;
      if (stagingOrigins.includes(rec.origin)) add(a.file, orgSetting, 'equals a staging origin');
      if (rec.host && !hostOnClerkDomain(originHost, rec.host)) {
        add(a.file, orgSetting, "is not on the same domain as the Clerk instance's host (the key's domain)");
      }
      const state = customDomainRouteState(prod, originHost);
      if (state === 'missing') {
        add(a.file, 'env.production.route(s)', 'has no entry for the origin hostname; add { "pattern": <hostname>, "custom_domain": true }');
      } else if (state === 'not_custom_domain') {
        add(a.file, 'env.production.route(s)', 'has an entry for the origin hostname without "custom_domain": true');
      }
    } else if (routeEntries(prod).length === 0) {
      add(a.file, 'env.production.route(s)', 'has no entry; add { "pattern": <hostname>, "custom_domain": true } for the hostname');
    }

    // Hotel only: networkless verification key.
    if (a.id === 'hotel') {
      const jwtSetting = 'env.production.vars.CLERK_JWT_KEY';
      if (!isStr(vars.CLERK_JWT_KEY)) add(a.file, jwtSetting, 'is missing or empty');
      else if (!isPemPublicKey(vars.CLERK_JWT_KEY)) add(a.file, jwtSetting, 'is not a PEM public key');
      else if (vars.CLERK_JWT_KEY === a.cfg?.env?.staging?.vars?.CLERK_JWT_KEY) {
        add(a.file, jwtSetting, 'equals the staging key');
      }
      if (!isStr(vars.OPS_BOOTSTRAP_EMAILS)) {
        warnings.push(
          `${a.file}: env.production.vars.OPS_BOOTSTRAP_EMAILS is not set. It is needed only until the first operator exists; without it nobody can become the first operator.`,
        );
      }
    }
  }

  // The two apps must not share a Clerk instance or origin.
  if (info.hotel.key && info.ops.key && info.hotel.key === info.ops.key) {
    errors.push(`${PMS_FILE} and ${ADMIN_FILE}: env.production.vars.CLERK_PUBLISHABLE_KEY is the same in both apps; the Ops Console needs its own Clerk instance`);
  }
  if (info.hotel.origin && info.ops.origin && info.hotel.origin === info.ops.origin) {
    errors.push(`${PMS_FILE} and ${ADMIN_FILE}: env.production.vars.CLERK_AUTHORIZED_PARTIES is the same in both apps; each app needs its own hostname`);
  }

  // Resources must not be shared with staging, and must not be placeholders.
  const pmsProd = pms?.env?.production;
  const pmsStg = pms?.env?.staging;
  const adminProd = admin?.env?.production;
  const adminStg = admin?.env?.staging;

  if (pmsProd && pmsStg) {
    const f = PMS_FILE;
    if (!isStr(pmsProd.name)) add(f, 'env.production.name', 'is missing');
    else if (pmsProd.name === pmsStg.name) add(f, 'env.production.name', 'equals the staging Worker name');
    if (!isStr(pmsProd.account_id)) add(f, 'env.production.account_id', 'is missing');

    const dbs = pmsProd.d1_databases ?? [];
    const stgDbs = pmsStg.d1_databases ?? [];
    if (dbs.length === 0) add(f, 'env.production.d1_databases', 'is missing');
    for (const d of dbs) {
      if (isPlaceholderId(d?.database_id)) add(f, `env.production.d1_databases[${d?.binding}].database_id`, 'is empty or a placeholder');
      else if (stgDbs.some((s) => s?.database_id === d.database_id)) add(f, `env.production.d1_databases[${d?.binding}].database_id`, 'equals the staging database');
      if (stgDbs.some((s) => isStr(d?.database_name) && s?.database_name === d.database_name)) {
        add(f, `env.production.d1_databases[${d?.binding}].database_name`, 'equals the staging database name');
      }
    }
    for (const k of pmsProd.kv_namespaces ?? []) {
      if (isPlaceholderId(k?.id)) add(f, `env.production.kv_namespaces[${k?.binding}].id`, 'is empty or a placeholder');
      else if ((pmsStg.kv_namespaces ?? []).some((s) => s?.id === k.id)) add(f, `env.production.kv_namespaces[${k?.binding}].id`, 'equals a staging namespace');
    }
    const stgBuckets = names(pmsStg.r2_buckets, (b) => b?.bucket_name);
    for (const b of pmsProd.r2_buckets ?? []) {
      if (!isStr(b?.bucket_name)) add(f, `env.production.r2_buckets[${b?.binding}].bucket_name`, 'is empty');
      else if (stgBuckets.includes(b.bucket_name)) add(f, `env.production.r2_buckets[${b?.binding}].bucket_name`, 'equals a staging bucket');
    }
    const stgQueues = queueNames(pmsStg);
    for (const q of queueNames(pmsProd)) {
      if (stgQueues.includes(q)) add(f, 'env.production.queues', 'uses a queue name that staging also uses');
    }
    const stgWf = names(pmsStg.workflows, (w) => w?.name);
    for (const w of pmsProd.workflows ?? []) {
      if (stgWf.includes(w?.name)) add(f, `env.production.workflows[${w?.binding}].name`, 'equals a staging workflow name');
    }
  }

  if (adminProd && adminStg) {
    const f = ADMIN_FILE;
    if (!isStr(adminProd.name)) add(f, 'env.production.name', 'is missing');
    else if (adminProd.name === adminStg.name) add(f, 'env.production.name', 'equals the staging Worker name');
    if (!isStr(adminProd.account_id)) add(f, 'env.production.account_id', 'is missing');
    const svc = (adminProd.services ?? []).find((s) => s?.binding === 'PMS_OPS');
    if (!svc) add(f, 'env.production.services (PMS_OPS)', 'is missing');
    else {
      if (!pmsProd || svc.service !== pmsProd.name) {
        add(f, 'env.production.services[PMS_OPS].service', `must equal the production pms-core Worker name in ${PMS_FILE}`);
      }
      if (svc.entrypoint !== 'OpsEntrypoint') add(f, 'env.production.services[PMS_OPS].entrypoint', 'must be OpsEntrypoint');
    }
  }

  const ok = errors.length === 0;
  return {
    errors,
    warnings,
    outputs: ok
      ? {
          hotel_key: info.hotel.key,
          ops_key: info.ops.key,
          hotel_origin: info.hotel.origin,
          ops_origin: info.ops.origin,
        }
      : null,
    stagingKeys,
  };
}

// ---------------------------------------------------------------- secret names

/** Pulls the JSON array out of `wrangler secret list` output (tolerates a banner line). */
function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    const a = text.indexOf('[');
    const b = text.lastIndexOf(']');
    if (a === -1 || b <= a) return undefined;
    try {
      return JSON.parse(text.slice(a, b + 1));
    } catch {
      return undefined;
    }
  }
}

/** Checks `wrangler secret list` JSON for required secret NAMES. Never looks at values. */
export function validateSecretList(text, required, label) {
  if (typeof text !== 'string' || text.trim() === '') {
    return [`${label}: the secret list is empty or unreadable; cannot confirm the secrets exist (fails closed)`];
  }
  const parsed = parseJsonLoose(text);
  if (!Array.isArray(parsed) || parsed.some((s) => !s || typeof s.name !== 'string')) {
    return [`${label}: the secret list is not valid JSON of the expected shape (fails closed)`];
  }
  const have = new Set(parsed.map((s) => s.name));
  return required.filter((n) => !have.has(n)).map((n) => `${label}: secret ${n} is not set`);
}

// ---------------------------------------------------------------- built bundles

/**
 * Checks the built files of one app. `files` is [{ path, text }]. The app's own key must be
 * present, and neither the other app's key nor any staging key may appear.
 */
export function checkDistKeys({ label, files, ownKey, otherKey, stagingKeys }) {
  const errors = [];
  if (!files || files.length === 0) return [`${label}: no built .js or .html files were found`];
  const has = (k) => files.some((f) => f.text.includes(k));
  if (!has(ownKey)) errors.push(`${label}: the built files do not contain this app's production Clerk key`);
  if (otherKey && has(otherKey)) errors.push(`${label}: the built files contain the other app's Clerk key`);
  for (const k of stagingKeys) {
    if (has(k)) errors.push(`${label}: the built files contain a staging Clerk key`);
  }
  return errors;
}

// ---------------------------------------------------------------- D1 bookmark

/** The Time Travel bookmark in `wrangler d1 time-travel info --json` output, or null. */
export function extractBookmark(text) {
  if (typeof text !== 'string') return null;
  const find = (v) => {
    if (v && typeof v === 'object') {
      if (typeof v.bookmark === 'string' && v.bookmark !== '') return v.bookmark;
      for (const x of Object.values(v)) {
        const r = find(x);
        if (r) return r;
      }
    }
    return null;
  };
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  try {
    const bm = find(JSON.parse(text.slice(a, b + 1)));
    return bm && /^[A-Za-z0-9._-]+$/.test(bm) ? bm : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- HTTP responses

/** CSP header -> Map(directive -> token[]). */
export function parseCsp(header) {
  const map = new Map();
  if (typeof header !== 'string') return map;
  for (const part of header.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    if (!map.has(name)) map.set(name, tokens.slice(1));
  }
  return map;
}

/** True when `directive` lists `origin` as an exact token (no substring match). */
export function cspListsOrigin(csp, directive, origin) {
  return (csp.get(directive) ?? []).includes(origin);
}

/** Problems with the shared security headers (packages/http-security). `headers` has `.get`. */
export function securityHeaderProblems(headers) {
  const p = [];
  const h = (n) => headers.get(n);
  if ((h('x-content-type-options') ?? '').toLowerCase() !== 'nosniff') p.push('X-Content-Type-Options is not nosniff');
  if (h('referrer-policy') !== 'no-referrer') p.push('Referrer-Policy is not no-referrer');
  if ((h('x-frame-options') ?? '').toUpperCase() !== 'DENY') p.push('X-Frame-Options is not DENY');
  if (!/max-age=\d+/.test(h('strict-transport-security') ?? '')) p.push('Strict-Transport-Security is missing');
  if (!h('permissions-policy')) p.push('Permissions-Policy is missing');
  const csp = parseCsp(h('content-security-policy'));
  if (csp.size === 0) p.push('Content-Security-Policy is missing');
  else {
    if (!(csp.get('default-src') ?? []).includes("'self'")) p.push("CSP default-src does not list 'self'");
    if (!(csp.get('frame-ancestors') ?? []).includes("'none'")) p.push("CSP frame-ancestors is not 'none'");
  }
  return p;
}

/** Problems with a GET of `/`: 200 HTML, shared headers, and the app's Clerk origin in the CSP. */
export function pageProblems({ status, contentType, headers }, clerkOrigin) {
  const p = [];
  if (status !== 200) p.push(`expected status 200, got ${status}`);
  if (!/text\/html/i.test(contentType ?? '')) p.push('expected an HTML response');
  p.push(...securityHeaderProblems(headers));
  const csp = parseCsp(headers.get('content-security-policy'));
  for (const d of ['script-src', 'connect-src']) {
    if (!cspListsOrigin(csp, d, clerkOrigin)) p.push(`CSP ${d} does not list this app's Clerk origin (${clerkOrigin})`);
  }
  return p;
}

export function healthProblems({ status, bodyText }) {
  if (status !== 200) return [`expected status 200, got ${status}`];
  try {
    return JSON.parse(bodyText)?.ok === true ? [] : ['body is not { ok: true }'];
  } catch {
    return ['body is not JSON'];
  }
}

export function unauthorizedProblems({ status }) {
  return status === 401 ? [] : [`expected status 401 without a token, got ${status}`];
}
