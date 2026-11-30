/**
 * node --test scripts/lib/production-deploy.test.mjs  (pnpm test:production-deploy)
 * Every key, origin and id below is fake and built here; the real values never appear in a test.
 */
/* global Buffer, URL, Headers, Response */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readConfig, runSmoke } from '../smoke-production.mjs';
import {
  ADMIN_FILE,
  PMS_FILE,
  checkDistKeys,
  clerkHostFromKey,
  clerkOriginFromKey,
  cspListsOrigin,
  customDomainRouteState,
  extractBookmark,
  healthProblems,
  hostOnClerkDomain,
  isPemPublicKey,
  originProblems,
  pageProblems,
  parseCsp,
  securityHeaderProblems,
  unauthorizedProblems,
  validateProductionConfig,
  validateSecretList,
} from './production-deploy.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const key = (prefix, host) => `${prefix}_${Buffer.from(`${host}$`).toString('base64').replace(/=+$/, '')}`;

const HOTEL_KEY = key('pk_live', 'clerk.hotel.example.test');
const OPS_KEY = key('pk_live', 'clerk.ops.example.test');
const STG_HOTEL_KEY = key('pk_test', 'staging-hotel.clerk.example.test');
const STG_OPS_KEY = key('pk_test', 'staging-ops.clerk.example.test');
const PEM = (fill) =>
  `-----BEGIN PUBLIC KEY-----\n${fill.repeat(64)}\n${fill.repeat(64)}\n-----END PUBLIC KEY-----`;

function pmsConfig() {
  return {
    env: {
      staging: {
        name: 'app-staging',
        account_id: 'acct',
        d1_databases: [{ binding: 'PLATFORM_DB', database_name: 'db-staging', database_id: 'd1-staging-id' }],
        kv_namespaces: [{ binding: 'A_KV', id: 'kv-staging-a' }],
        r2_buckets: [{ binding: 'LOG_R2', bucket_name: 'log-staging' }],
        queues: {
          producers: [{ binding: 'Q', queue: 'q-staging' }],
          consumers: [{ queue: 'q-staging', dead_letter_queue: 'q-dlq-staging' }],
        },
        workflows: [{ binding: 'WF', name: 'wf-staging', class_name: 'W' }],
        vars: {
          CLERK_PUBLISHABLE_KEY: STG_HOTEL_KEY,
          CLERK_JWT_KEY: PEM('B'),
          CLERK_AUTHORIZED_PARTIES: 'https://hotel-staging.example.test',
        },
      },
      production: {
        name: 'app',
        account_id: 'acct',
        routes: [{ pattern: 'hotel.example.test', custom_domain: true }],
        d1_databases: [{ binding: 'PLATFORM_DB', database_name: 'db', database_id: 'd1-prod-id' }],
        kv_namespaces: [{ binding: 'A_KV', id: 'kv-prod-a' }],
        r2_buckets: [{ binding: 'LOG_R2', bucket_name: 'log' }],
        queues: {
          producers: [{ binding: 'Q', queue: 'q' }],
          consumers: [{ queue: 'q', dead_letter_queue: 'q-dlq' }],
        },
        workflows: [{ binding: 'WF', name: 'wf', class_name: 'W' }],
        vars: {
          CLERK_PUBLISHABLE_KEY: HOTEL_KEY,
          CLERK_JWT_KEY: PEM('A'),
          CLERK_AUTHORIZED_PARTIES: 'https://hotel.example.test',
          OPS_BOOTSTRAP_EMAILS: 'someone@example.test',
        },
      },
    },
  };
}
function adminConfig() {
  return {
    env: {
      staging: {
        name: 'ops-staging',
        account_id: 'acct',
        services: [{ binding: 'PMS_OPS', service: 'app-staging', entrypoint: 'OpsEntrypoint' }],
        vars: { CLERK_PUBLISHABLE_KEY: STG_OPS_KEY, CLERK_AUTHORIZED_PARTIES: 'https://ops-staging.example.test' },
      },
      production: {
        name: 'ops',
        account_id: 'acct',
        route: { pattern: 'ops.example.test', custom_domain: true },
        services: [{ binding: 'PMS_OPS', service: 'app', entrypoint: 'OpsEntrypoint' }],
        vars: { CLERK_PUBLISHABLE_KEY: OPS_KEY, CLERK_AUTHORIZED_PARTIES: 'https://ops.example.test' },
      },
    },
  };
}
const validate = (mutate) => {
  const c = { pms: pmsConfig(), admin: adminConfig() };
  mutate?.(c);
  return validateProductionConfig(c);
};
const failsOn = (mutate, file, setting) => {
  const r = validate(mutate);
  assert.ok(r.errors.length > 0, 'expected an error');
  assert.ok(
    r.errors.some((e) => e.startsWith(file) && e.includes(setting)),
    `no error for ${file} ${setting}; got:\n${r.errors.join('\n')}`,
  );
  assert.equal(r.outputs, null);
  return r;
};

// ------------------------------------------------------------------ keys and origins

test('a valid config passes with public outputs only', () => {
  const r = validate();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.outputs, {
    hotel_key: HOTEL_KEY,
    ops_key: OPS_KEY,
    hotel_origin: 'https://hotel.example.test',
    ops_origin: 'https://ops.example.test',
  });
});

test('Clerk host decoding', () => {
  assert.equal(clerkHostFromKey(HOTEL_KEY), 'clerk.hotel.example.test');
  assert.equal(clerkOriginFromKey(HOTEL_KEY), 'https://clerk.hotel.example.test');
  assert.equal(clerkHostFromKey('pk_live_%%%%'), null);
  assert.equal(clerkHostFromKey('sk_live_abc'), null);
  assert.equal(clerkHostFromKey('pk_live_' + Buffer.from('no-dollar.example.test').toString('base64')), null);
  assert.equal(clerkHostFromKey('pk_live_' + Buffer.from('bad host.example.test$').toString('base64')), null);
  assert.equal(clerkHostFromKey(undefined), null);
});

test('publishable key rules', () => {
  const s = 'env.production.vars.CLERK_PUBLISHABLE_KEY';
  failsOn((c) => delete c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY, PMS_FILE, s);
  failsOn((c) => (c.admin.env.production.vars.CLERK_PUBLISHABLE_KEY = ''), ADMIN_FILE, s);
  failsOn((c) => (c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY = key('pk_test', 'clerk.hotel.example.test')), PMS_FILE, 'pk_live_');
  failsOn((c) => (c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY = 'pk_live_!!!'), PMS_FILE, 'valid Clerk host');
  failsOn((c) => (c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY = c.admin.env.production.vars.CLERK_PUBLISHABLE_KEY), PMS_FILE, 'same in both apps');
  // A production key equal to a staging key (made to look live) is rejected.
  failsOn(
    (c) => (c.pms.env.staging.vars.CLERK_PUBLISHABLE_KEY = c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY),
    PMS_FILE,
    'equals a staging key',
  );
  failsOn(
    (c) => (c.admin.env.staging.vars.CLERK_PUBLISHABLE_KEY = c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY),
    PMS_FILE,
    'equals a staging key',
  );
});

test('JWT key rules (hotel app)', () => {
  const s = 'env.production.vars.CLERK_JWT_KEY';
  failsOn((c) => delete c.pms.env.production.vars.CLERK_JWT_KEY, PMS_FILE, s);
  failsOn((c) => (c.pms.env.production.vars.CLERK_JWT_KEY = 'not a key'), PMS_FILE, 'PEM public key');
  failsOn((c) => (c.pms.env.production.vars.CLERK_JWT_KEY = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'), PMS_FILE, 'PEM public key');
  failsOn((c) => (c.pms.env.production.vars.CLERK_JWT_KEY = c.pms.env.staging.vars.CLERK_JWT_KEY), PMS_FILE, 'equals the staging key');
  assert.equal(isPemPublicKey(PEM('A')), true);
  assert.equal(isPemPublicKey(PEM('A').replace('PUBLIC', 'PRIVATE')), false);
});

test('origin rules', () => {
  const s = 'env.production.vars.CLERK_AUTHORIZED_PARTIES';
  const bad = {
    'http://hotel.example.test': 'https',
    'https://hotel.example.test/': 'bare origin',
    'https://hotel.example.test/app': 'bare origin',
    'https://hotel.example.test?x=1': 'bare origin',
    'https://hotel.example.test:8443': 'port',
    'https://*.example.test': 'wildcard',
    'https://localhost': 'localhost',
    'https://app.localhost': 'localhost',
    'https://hotel-prod.hospai.workers.dev': 'workers.dev',
    'https://hotel-prod.pages.dev': 'pages.dev',
    'https://hotel.example.test,https://ops.example.test': 'exactly one',
    'https://user:pw@hotel.example.test': 'credentials',
    'https://10.0.0.1': 'IP address',
    '': 'missing',
    'not a url': 'valid URL',
  };
  for (const [value, text] of Object.entries(bad)) {
    const problems = originProblems(value);
    assert.ok(problems.some((p) => p.includes(text)), `${JSON.stringify(value)} -> ${problems.join(' | ')}`);
    const r = validate((c) => (c.pms.env.production.vars.CLERK_AUTHORIZED_PARTIES = value));
    assert.ok(r.errors.some((e) => e.startsWith(PMS_FILE) && e.includes(s)), `config accepted ${value}`);
  }
  assert.deepEqual(originProblems('https://hotel.example.test'), []);
});

test('origins differ between apps and from staging', () => {
  failsOn((c) => {
    c.admin.env.production.vars.CLERK_AUTHORIZED_PARTIES = c.pms.env.production.vars.CLERK_AUTHORIZED_PARTIES;
    c.admin.env.production.route.pattern = 'hotel.example.test';
  }, PMS_FILE, 'same in both apps');
  failsOn((c) => (c.pms.env.staging.vars.CLERK_AUTHORIZED_PARTIES = 'https://hotel.example.test'), PMS_FILE, 'equals a staging origin');
});

test('origin must be on the Clerk key domain, and a lookalike is not', () => {
  const s = 'env.production.vars.CLERK_AUTHORIZED_PARTIES';
  failsOn((c) => {
    c.pms.env.production.vars.CLERK_AUTHORIZED_PARTIES = 'https://hotel.other.test';
    c.pms.env.production.routes[0].pattern = 'hotel.other.test';
  }, PMS_FILE, 'same domain');
  failsOn((c) => {
    c.pms.env.production.vars.CLERK_AUTHORIZED_PARTIES = 'https://evilhotel.example.test';
    c.pms.env.production.routes[0].pattern = 'evilhotel.example.test';
  }, PMS_FILE, s); // clerk host is clerk.hotel.example.test: root hotel.example.test
  assert.equal(hostOnClerkDomain('hotel.example.test', 'clerk.hotel.example.test'), true);
  assert.equal(hostOnClerkDomain('app.hotel.example.test', 'clerk.hotel.example.test'), true);
  assert.equal(hostOnClerkDomain('evilhotel.example.test', 'clerk.hotel.example.test'), false);
  assert.equal(hostOnClerkDomain('evilexample.com', 'clerk.example.com'), false);
  assert.equal(hostOnClerkDomain('example.com.evil.test', 'clerk.example.com'), false);
  assert.equal(hostOnClerkDomain('app.example.com', 'clerk.example.com'), true);
  // A Clerk host with no dot after "clerk." never turns a bare TLD into the root.
  assert.equal(hostOnClerkDomain('evil.com', 'clerk.com'), false);
});

test('custom-domain route rules', () => {
  const s = 'env.production.route(s)';
  failsOn((c) => delete c.pms.env.production.routes, PMS_FILE, s);
  failsOn((c) => (c.pms.env.production.routes = ['hotel.example.test']), PMS_FILE, s);
  failsOn((c) => (c.pms.env.production.routes = [{ pattern: 'other.example.test', custom_domain: true }]), PMS_FILE, s);
  failsOn((c) => (c.pms.env.production.routes = [{ pattern: 'hotel.example.test/*', zone_name: 'example.test' }]), PMS_FILE, s);
  failsOn((c) => (c.pms.env.production.routes = [{ pattern: 'hotel.example.test', zone_name: 'example.test' }]), PMS_FILE, 'custom_domain');
  failsOn((c) => delete c.admin.env.production.route, ADMIN_FILE, s);
  assert.equal(customDomainRouteState({ route: { pattern: 'a.example.test', custom_domain: true } }, 'a.example.test'), 'ok');
  assert.equal(customDomainRouteState({ routes: [{ pattern: 'a.example.test', zone_id: 'z', custom_domain: true }] }, 'a.example.test'), 'ok');
});

test('resources must not be shared with staging or be placeholders', () => {
  failsOn((c) => (c.pms.env.production.name = c.pms.env.staging.name), PMS_FILE, 'env.production.name');
  failsOn((c) => (c.admin.env.production.name = c.admin.env.staging.name), ADMIN_FILE, 'env.production.name');
  failsOn((c) => (c.pms.env.production.d1_databases[0].database_id = 'd1-staging-id'), PMS_FILE, 'database_id');
  failsOn((c) => (c.pms.env.production.d1_databases[0].database_id = '00000000-0000-0000-0000-000000000001'), PMS_FILE, 'placeholder');
  failsOn((c) => (c.pms.env.production.d1_databases[0].database_id = ''), PMS_FILE, 'placeholder');
  failsOn((c) => (c.pms.env.production.kv_namespaces[0].id = 'kv-staging-a'), PMS_FILE, 'kv_namespaces');
  failsOn((c) => (c.pms.env.production.kv_namespaces[0].id = '00000000-0000-0000-0000-000000000002'), PMS_FILE, 'placeholder');
  failsOn((c) => (c.pms.env.production.queues.producers[0].queue = 'q-staging'), PMS_FILE, 'queues');
  failsOn((c) => (c.pms.env.production.queues.consumers[0].dead_letter_queue = 'q-dlq-staging'), PMS_FILE, 'queues');
  failsOn((c) => (c.pms.env.production.r2_buckets[0].bucket_name = 'log-staging'), PMS_FILE, 'r2_buckets');
  failsOn((c) => (c.pms.env.production.workflows[0].name = 'wf-staging'), PMS_FILE, 'workflows');
});

test('console PMS_OPS must point at the production hotel Worker', () => {
  failsOn((c) => (c.admin.env.production.services[0].service = 'app-staging'), ADMIN_FILE, 'PMS_OPS');
  failsOn((c) => (c.admin.env.production.services = []), ADMIN_FILE, 'PMS_OPS');
  failsOn((c) => (c.admin.env.production.services[0].entrypoint = 'Other'), ADMIN_FILE, 'entrypoint');
});

test('missing OPS_BOOTSTRAP_EMAILS is a warning, not an error', () => {
  const r = validate((c) => delete c.pms.env.production.vars.OPS_BOOTSTRAP_EMAILS);
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /OPS_BOOTSTRAP_EMAILS/);
  assert.ok(r.outputs);
});

test('a config with nothing configured reports every problem and no value', () => {
  const r = validateProductionConfig({
    pms: { env: { staging: pmsConfig().env.staging, production: { name: 'app', vars: { CLERK_AUTHORIZED_PARTIES: 'https://x.hospai.workers.dev' } } } },
    admin: { env: { staging: adminConfig().env.staging, production: { name: 'ops', vars: { CLERK_PUBLISHABLE_KEY: '', CLERK_AUTHORIZED_PARTIES: '' } } } },
  });
  assert.ok(r.errors.length >= 5);
  assert.ok(!r.errors.some((e) => e.includes('hospai.workers.dev')));
});

test('messages never include the keys or origins they are about', () => {
  const r = validate((c) => {
    c.pms.env.production.vars.CLERK_PUBLISHABLE_KEY = c.pms.env.staging.vars.CLERK_PUBLISHABLE_KEY;
    c.pms.env.production.vars.CLERK_AUTHORIZED_PARTIES = 'https://hotel-prod.hospai.workers.dev';
  });
  for (const e of r.errors) {
    assert.ok(!e.includes(STG_HOTEL_KEY) && !e.includes('hospai.workers.dev'), e);
  }
});

// ------------------------------------------------------------------ secret names

test('secret list: names only, fails closed', () => {
  const hotel = ['CLERK_SECRET_KEY', 'HOSPAI_ORG_MASTER_KEY'];
  const list = (...n) => JSON.stringify(n.map((name) => ({ name, type: 'secret_text' })));
  assert.deepEqual(validateSecretList(list('CLERK_SECRET_KEY', 'HOSPAI_ORG_MASTER_KEY', 'EXTRA'), hotel, 'hotel'), []);
  assert.deepEqual(validateSecretList(list('CLERK_SECRET_KEY'), hotel, 'hotel'), ['hotel: secret HOSPAI_ORG_MASTER_KEY is not set']);
  assert.equal(validateSecretList(list(), hotel, 'hotel').length, 2);
  assert.equal(validateSecretList('', hotel, 'hotel').length, 1);
  assert.equal(validateSecretList('   ', hotel, 'hotel').length, 1);
  assert.equal(validateSecretList('not json', hotel, 'hotel').length, 1);
  assert.equal(validateSecretList('{"name":"CLERK_SECRET_KEY"}', hotel, 'hotel').length, 1);
  assert.equal(validateSecretList('[{"nope":1}]', hotel, 'hotel').length, 1);
  assert.equal(validateSecretList(undefined, hotel, 'hotel').length, 1);
  // A banner line before the JSON is tolerated; the names are still checked.
  assert.deepEqual(validateSecretList(`wrangler banner\n${list('CLERK_SECRET_KEY')}\n`, ['CLERK_SECRET_KEY'], 'ops'), []);
});

// ------------------------------------------------------------------ built bundles

test('dist key checks', () => {
  const base = { label: 'hotel', ownKey: HOTEL_KEY, otherKey: OPS_KEY, stagingKeys: [STG_HOTEL_KEY, STG_OPS_KEY] };
  const f = (text) => [{ path: 'a.js', text }];
  assert.deepEqual(checkDistKeys({ ...base, files: f(`x="${HOTEL_KEY}";`) }), []);
  assert.equal(checkDistKeys({ ...base, files: f('x=1') }).length, 1);
  assert.equal(checkDistKeys({ ...base, files: [] }).length, 1);
  assert.equal(checkDistKeys({ ...base, files: f(`${HOTEL_KEY} ${OPS_KEY}`) }).length, 1);
  assert.equal(checkDistKeys({ ...base, files: f(`${HOTEL_KEY} ${STG_HOTEL_KEY}`) }).length, 1);
  assert.equal(checkDistKeys({ ...base, files: f(`${HOTEL_KEY} ${STG_OPS_KEY}`) }).length, 1);
  // The key may sit in any one of several files.
  assert.deepEqual(checkDistKeys({ ...base, files: [{ path: 'a.js', text: 'x' }, { path: 'b.js', text: HOTEL_KEY }] }), []);
});

test('D1 bookmark extraction', () => {
  assert.equal(extractBookmark('{"bookmark":"00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683"}'), '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683');
  assert.equal(extractBookmark('banner\n{"result":{"bookmark":"abc-123"}}\n'), 'abc-123');
  assert.equal(extractBookmark('{"bookmark":"has space"}'), null);
  assert.equal(extractBookmark('{"other":1}'), null);
  assert.equal(extractBookmark('nothing'), null);
  assert.equal(extractBookmark(undefined), null);
});

// ------------------------------------------------------------------ responses and CSP

const goodHeaders = (clerkOrigin = 'https://clerk.hotel.example.test') =>
  new Headers({
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'content-security-policy': `default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; connect-src 'self' ${clerkOrigin}; script-src 'self' ${clerkOrigin}`,
  });

test('CSP is compared by exact token', () => {
  const origin = 'https://clerk.hotel.example.test';
  const csp = parseCsp(`script-src 'self' ${origin}.evil.test; connect-src ${origin}`);
  assert.equal(cspListsOrigin(csp, 'script-src', origin), false); // lookalike token
  assert.equal(cspListsOrigin(csp, 'connect-src', origin), true);
  assert.equal(cspListsOrigin(csp, 'script-src-elem', origin), false);
  assert.equal(cspListsOrigin(parseCsp(`script-src https://x.test/clerk.hotel.example.test`), 'script-src', origin), false);
  assert.equal(cspListsOrigin(parseCsp(''), 'script-src', origin), false);
  assert.equal(cspListsOrigin(parseCsp(undefined), 'script-src', origin), false);
});

test('page problems: good page passes, each defect is reported', () => {
  const origin = 'https://clerk.hotel.example.test';
  const ok = { status: 200, contentType: 'text/html; charset=utf-8', headers: goodHeaders() };
  assert.deepEqual(pageProblems(ok, origin), []);
  assert.ok(pageProblems({ ...ok, status: 302 }, origin).length > 0);
  assert.ok(pageProblems({ ...ok, contentType: 'application/json' }, origin).length > 0);
  // The staging Clerk origin only: both script-src and connect-src are wrong for the production key.
  const stg = pageProblems({ ...ok, headers: goodHeaders('https://staging-hotel.clerk.example.test') }, origin);
  assert.equal(stg.length, 2);
  // Listed in connect-src but not script-src.
  const h = goodHeaders();
  h.set('content-security-policy', `default-src 'self'; frame-ancestors 'none'; connect-src 'self' ${origin}; script-src 'self'`);
  assert.deepEqual(pageProblems({ ...ok, headers: h }, origin).length, 1);
  for (const name of ['x-content-type-options', 'referrer-policy', 'x-frame-options', 'strict-transport-security', 'permissions-policy', 'content-security-policy']) {
    const g = goodHeaders();
    g.delete(name);
    assert.ok(securityHeaderProblems(g).length > 0, name);
  }
});

test('health and 401 checks', () => {
  assert.deepEqual(healthProblems({ status: 200, bodyText: '{"ok":true}' }), []);
  assert.ok(healthProblems({ status: 503, bodyText: '{"ok":false}' }).length);
  assert.ok(healthProblems({ status: 200, bodyText: '{"ok":false}' }).length);
  assert.ok(healthProblems({ status: 200, bodyText: '<html>' }).length);
  assert.deepEqual(unauthorizedProblems({ status: 401 }), []);
  assert.ok(unauthorizedProblems({ status: 200 }).length);
  assert.ok(unauthorizedProblems({ status: 500 }).length);
});

// ------------------------------------------------------------------ smoke against a local server

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn(port);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const SMOKE_CONFIG = {
  hotelOrigin: 'https://hotel.example.test',
  opsOrigin: 'https://ops.example.test',
  hotelKey: HOTEL_KEY,
  opsKey: OPS_KEY,
};
const FAST = { totalMs: 50, intervalMs: 10, timeoutMs: 2000 };

/** Routes the fake https hostnames to the local http server. The script itself has no insecure flag. */
const routed = (port) => (url, init) => {
  const u = new URL(url);
  return fetch(`http://127.0.0.1:${port}${u.pathname}`, { ...init, headers: { ...init.headers, 'x-test-host': u.hostname } });
};

function app({ hotelClerk = 'https://clerk.hotel.example.test', health = 200, tenants = 401, apiMe = 401 } = {}) {
  return (req, res) => {
    const host = req.headers['x-test-host'];
    const send = (status, body, extra = {}) => {
      res.writeHead(status, extra);
      res.end(body);
    };
    const htmlHeaders = (clerk) => {
      const h = Object.fromEntries(goodHeaders(clerk).entries());
      h['content-type'] = 'text/html; charset=utf-8';
      return h;
    };
    if (host === 'hotel.example.test') {
      if (req.url === '/health') return send(health, JSON.stringify({ ok: health === 200 }), { 'content-type': 'application/json' });
      if (req.url === '/') return send(200, '<html></html>', htmlHeaders(hotelClerk));
      if (req.url === '/v1/me/tenants') return send(tenants, '{"error":"unauthenticated"}', { 'content-type': 'application/json' });
    }
    if (host === 'ops.example.test') {
      if (req.url === '/') return send(200, '<html></html>', htmlHeaders('https://clerk.ops.example.test'));
      if (req.url === '/api/me') return send(apiMe, '{"error":"unauthenticated"}', { 'content-type': 'application/json' });
    }
    return send(404, 'secret-body-text');
  };
}

test('smoke passes against a healthy local server and issues GETs only', async () => {
  const methods = new Set();
  await withServer((req, res) => { methods.add(req.method); app()(req, res); }, async (port) => {
    const lines = [];
    const results = await runSmoke(SMOKE_CONFIG, { fetchImpl: routed(port), log: (l) => lines.push(l), options: FAST });
    assert.equal(results.length, 5);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.equal(lines.length, 5);
  });
  assert.deepEqual([...methods], ['GET']);
});

test('smoke runs every check, fails on the staging CSP origin, and never prints a body', async () => {
  await withServer(app({ hotelClerk: 'https://staging-hotel.clerk.example.test', health: 503, tenants: 200 }), async (port) => {
    const lines = [];
    const results = await runSmoke(SMOKE_CONFIG, { fetchImpl: routed(port), log: (l) => lines.push(l), options: FAST });
    assert.equal(results.length, 5); // all checks ran
    assert.deepEqual(results.map((r) => r.ok), [false, false, false, true, true]);
    assert.match(results[1].detail, /script-src/);
    assert.match(results[1].detail, /connect-src/);
    assert.ok(!lines.join('\n').includes('secret-body-text'));
  });
  await withServer(app({ apiMe: 200 }), async (port) => {
    const results = await runSmoke(SMOKE_CONFIG, { fetchImpl: routed(port), log: () => {}, options: FAST });
    assert.equal(results.filter((r) => !r.ok).length, 1);
    assert.match(results.find((r) => !r.ok).name, /ops GET \/api\/me/);
  });
});

test('smoke does not follow redirects and retries until the deadline', async () => {
  let hits = 0;
  await withServer((req, res) => { hits++; res.writeHead(302, { location: '/elsewhere' }); res.end(); }, async (port) => {
    let t = 0;
    const waits = [];
    const results = await runSmoke(SMOKE_CONFIG, {
      fetchImpl: routed(port),
      log: () => {},
      now: () => t,
      wait: async (ms) => { waits.push(ms); t += ms; },
      options: { totalMs: 100, intervalMs: 30, timeoutMs: 2000 },
    });
    assert.ok(results.every((r) => !r.ok));
    assert.match(results[0].detail, /got 302/);
    assert.ok(waits.length > 0 && waits.length <= 4 * 5, 'retried, but bounded');
    assert.ok(hits > 5);
  });
});

test('smoke reports a network failure by error name only, and recovers on retry', async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('connect ECONNREFUSED https://hotel.example.test/secret'), { name: 'TypeError' });
    return new Response('{"ok":true}', { status: 200 });
  };
  const lines = [];
  let t = 0;
  const results = await runSmoke(SMOKE_CONFIG, {
    fetchImpl: flaky, log: (l) => lines.push(l), now: () => t, wait: async (ms) => { t += ms; }, options: { totalMs: 1000, intervalMs: 100, timeoutMs: 100 },
  });
  assert.equal(results[0].ok, true); // second attempt of the first check succeeded
  assert.ok(!lines.join('\n').includes('ECONNREFUSED'));
  const dead = await runSmoke(SMOKE_CONFIG, {
    fetchImpl: async () => { throw new Error('boom https://x'); }, log: (l) => lines.push(l), options: FAST,
  });
  assert.ok(dead.every((r) => !r.ok));
  assert.ok(!lines.join('\n').includes('boom'));
});

test('smoke input validation', () => {
  const env = { HOTEL_ORIGIN: 'https://hotel.example.test', OPS_ORIGIN: 'https://ops.example.test', HOTEL_CLERK_PUBLISHABLE_KEY: HOTEL_KEY, OPS_CLERK_PUBLISHABLE_KEY: OPS_KEY };
  assert.ok(readConfig(env).config);
  assert.equal(readConfig({}).errors.length, 4);
  assert.ok(readConfig({ ...env, HOTEL_ORIGIN: 'http://localhost:8787' }).errors.length > 0);
  assert.ok(readConfig({ ...env, OPS_CLERK_PUBLISHABLE_KEY: STG_OPS_KEY }).errors.length > 0);
});

// ------------------------------------------------------------------ workflow guard

const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/production-deploy.yml'), 'utf8');
const CI = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');

test('workflow: triggered only by workflow_dispatch', () => {
  const lines = WORKFLOW.split('\n');
  const at = lines.findIndex((l) => l === 'on:');
  assert.ok(at !== -1, 'top-level on: block');
  const keys = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() === '' || l.trim().startsWith('#')) continue;
    if (!l.startsWith(' ')) break;
    const m = /^ {2}([A-Za-z_]+):/.exec(l);
    if (m) keys.push(m[1]);
  }
  assert.deepEqual(keys, ['workflow_dispatch']);
});

test('workflow: never writes a secret, uses no repo variables, has no CI bypass, never uses the staging token', () => {
  assert.doesNotMatch(WORKFLOW, /secret\s+put/);
  assert.doesNotMatch(WORKFLOW, /secret\s+bulk/);
  assert.doesNotMatch(WORKFLOW, /secrets-file/);
  assert.doesNotMatch(WORKFLOW, /\bvars\./);
  assert.doesNotMatch(WORKFLOW, /skip_ci/i);
  assert.doesNotMatch(WORKFLOW, /secrets\.CLOUDFLARE_API_TOKEN(?![A-Za-z0-9_])/);
  assert.match(WORKFLOW, /secrets\.CLOUDFLARE_API_TOKEN_PRODUCTION/);
  assert.doesNotMatch(WORKFLOW, /--secrets-file|CLERK_SECRET_KEY: \$\{\{/);
});

test('workflow: main-ref guard, confirm input via env only, permissions, concurrency, hardening', () => {
  assert.match(WORKFLOW, /refs\/heads\/main/);
  const uses = WORKFLOW.split('\n').filter((l) => /\$\{\{\s*(github\.event\.)?inputs\./.test(l));
  assert.deepEqual(uses.map((l) => l.trim()), ['CONFIRM: ${{ inputs.confirm }}']);
  assert.match(WORKFLOW, /^permissions:\n {2}contents: read\n/m);
  assert.match(WORKFLOW, /concurrency:\n {2}group: production-deploy\n {2}cancel-in-progress: false/);
  assert.match(WORKFLOW, /environment: production/);
  assert.equal((WORKFLOW.match(/timeout-minutes:/g) ?? []).length, 2);
  assert.equal((WORKFLOW.match(/actions\/checkout@v4/g) ?? []).length, 2);
  assert.equal((WORKFLOW.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.match(WORKFLOW, /pnpm install --frozen-lockfile/);
  assert.doesNotMatch(WORKFLOW, /pnpm install\s*$/m);
  // The verify job has no secrets and no environment.
  const verify = WORKFLOW.slice(WORKFLOW.indexOf('\n  verify:'), WORKFLOW.indexOf('\n  deploy:'));
  assert.doesNotMatch(verify, /secrets\./);
  assert.doesNotMatch(verify, /environment:/);
  // Install and build steps never see the token.
  for (const name of ['pnpm install --frozen-lockfile', 'pnpm build', 'pnpm --filter @hospai/web-admin build']) {
    const i = WORKFLOW.indexOf(`run: ${name}`);
    assert.ok(i !== -1, name);
    const stepStart = WORKFLOW.lastIndexOf('\n      - ', i);
    assert.doesNotMatch(WORKFLOW.slice(stepStart, i), /CLOUDFLARE_API_TOKEN/);
  }
});

test('workflow: the production config tests run in CI', () => {
  assert.match(CI, /- run: pnpm test:production-deploy/);
});

// ------------------------------------------------------------------ the CI gate script

function blockAfter(stepName, key) {
  const lines = WORKFLOW.split('\n');
  const named = lines.findIndex((l) => l.includes(`name: ${stepName}`));
  assert.ok(named !== -1, stepName);
  const at = lines.findIndex((l, i) => i > named && l.trim() === `${key}: |`);
  assert.ok(at !== -1);
  const indent = lines[at].search(/\S/) + 2;
  const body = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() !== '' && l.search(/\S/) < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}
const gateScript = () => blockAfter('Require green CI on this SHA', 'script');

async function runGate(runs, sha = 'sha1') {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const fn = new AsyncFunction('github', 'context', 'core', gateScript());
  const calls = [];
  const out = { failed: null };
  const github = {
    rest: { actions: { listWorkflowRuns: async (p) => { calls.push(p); return { data: { workflow_runs: runs } }; } } },
  };
  const core = { setFailed: (m) => (out.failed = m), info: () => {} };
  await fn(github, { repo: { owner: 'o', repo: 'r' }, sha }, core);
  return { ...out, calls };
}
const run = (over) => ({ id: 1, run_number: 1, head_sha: 'sha1', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-01-01T00:00:00Z', ...over });

test('CI gate: newest push run on main for this SHA must be completed/success', async () => {
  const ok = await runGate([run()]);
  assert.equal(ok.failed, null);
  assert.deepEqual(
    { workflow_id: ok.calls[0].workflow_id, head_sha: ok.calls[0].head_sha, branch: ok.calls[0].branch, event: ok.calls[0].event },
    { workflow_id: 'ci.yml', head_sha: 'sha1', branch: 'main', event: 'push' },
  );
  // Newest red after an older green: fail, whatever order the API returns them in.
  const older = run({ id: 1, created_at: '2026-01-01T00:00:00Z' });
  const newerRed = run({ id: 2, run_number: 2, created_at: '2026-01-02T00:00:00Z', conclusion: 'failure' });
  assert.ok((await runGate([older, newerRed])).failed);
  assert.ok((await runGate([newerRed, older])).failed);
  // Newest green after an older red: pass.
  const olderRed = run({ id: 1, conclusion: 'failure' });
  const newerGreen = run({ id: 2, run_number: 2, created_at: '2026-01-02T00:00:00Z' });
  assert.equal((await runGate([olderRed, newerGreen])).failed, null);
  // A PR run, another SHA, another branch: not counted.
  assert.ok((await runGate([run({ event: 'pull_request' })])).failed);
  assert.ok((await runGate([run({ head_sha: 'other' })])).failed);
  assert.ok((await runGate([run({ head_branch: 'feature' })])).failed);
  // Still running, cancelled, or no run at all.
  assert.ok((await runGate([run({ status: 'in_progress', conclusion: null })])).failed);
  assert.ok((await runGate([run({ conclusion: 'cancelled' })])).failed);
  assert.ok((await runGate([])).failed);
  // A newer in-progress run after an older green is not green.
  assert.ok((await runGate([older, run({ id: 3, run_number: 3, created_at: '2026-01-03T00:00:00Z', status: 'queued', conclusion: null })])).failed);
});

// ------------------------------------------------------------------ stale-run guard (deploy job)

async function runTip({ tip = 'sha1', attempt = '1', apiError = false } = {}) {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const fn = new AsyncFunction('github', 'context', 'core', 'process', blockAfter('Require this SHA to be the current tip of main, first attempt', 'script'));
  const out = { failed: null };
  const github = {
    rest: { repos: { getBranch: async () => { if (apiError) throw new Error('boom'); return { data: { commit: { sha: tip } } }; } } },
  };
  const core = { setFailed: (m) => (out.failed = m), info: () => {} };
  await fn(github, { repo: { owner: 'o', repo: 'r' }, sha: 'sha1' }, core, { env: { GITHUB_RUN_ATTEMPT: attempt } });
  return out;
}

test('stale-run guard: tip matches on attempt 1 passes; newer tip, re-run and API error fail', async () => {
  assert.equal((await runTip()).failed, null);
  assert.match((await runTip({ tip: 'sha2' })).failed, /new run from main/);
  assert.match((await runTip({ attempt: '2' })).failed, /new run from main/);
  assert.match((await runTip({ apiError: true })).failed, /new run from main/);
});

test('stale-run guard is the first step of deploy, before checkout', () => {
  const deploy = WORKFLOW.slice(WORKFLOW.indexOf('\n  deploy:'));
  const first = deploy.indexOf('\n      - ');
  assert.match(deploy.slice(first, first + 200), /Require this SHA to be the current tip of main/);
  assert.ok(deploy.indexOf('Require this SHA') < deploy.indexOf('actions/checkout@v4'));
  assert.match(deploy, /if: \$\{\{ failure\(\) \|\| cancelled\(\) \}\}/);
});

// ------------------------------------------------------------------ failure summary

function summaryFor(env) {
  const script = blockAfter('What to do now', 'run');
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  const file = join(dir, 'summary.md');
  execFileSync('bash', ['-c', script], { env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: file, MIGRATE: '', DEPLOY_PMS: '', DEPLOY_OPS: '', SMOKE: '', ...env } });
  return readFileSync(file, 'utf8');
}

test('failure summary says the right thing for each stopping point', () => {
  const sk = 'skipped';
  const none = summaryFor({ MIGRATE: sk, DEPLOY_PMS: sk, DEPLOY_OPS: sk, SMOKE: sk });
  assert.match(none, /nothing was migrated or deployed/);
  const migrate = summaryFor({ MIGRATE: 'failure', DEPLOY_PMS: sk, DEPLOY_OPS: sk, SMOKE: sk });
  assert.match(migrate, /migration step ran or started/);
  assert.doesNotMatch(migrate, /nothing was migrated/);
  const pms = summaryFor({ MIGRATE: 'success', DEPLOY_PMS: 'failure', DEPLOY_OPS: sk, SMOKE: sk });
  assert.match(pms, /may already be live/);
  assert.doesNotMatch(pms, /nothing was migrated|migration step ran/);
  const ops = summaryFor({ MIGRATE: 'success', DEPLOY_PMS: 'success', DEPLOY_OPS: 'failure', SMOKE: sk });
  assert.match(ops, /may already be live/);
  for (const o of ['failure', 'cancelled']) {
    const smoke = summaryFor({ MIGRATE: 'success', DEPLOY_PMS: 'success', DEPLOY_OPS: 'success', SMOKE: o });
    assert.match(smoke, /deploy already happened/);
  }
  // A step that never ran reports an empty outcome: still never "nothing was migrated" after a deploy.
  assert.match(summaryFor({ DEPLOY_PMS: 'cancelled' }), /may already be live/);
});
