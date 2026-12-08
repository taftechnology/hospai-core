import { createClerkClient } from '@clerk/backend';
import { resolveOrgStub } from '@hospai/tenant-router';
import {
  isOrgScopedPermission,
  isPropertyScopedPermission,
  ROLE_GRANTS,
  type Permission,
} from '@hospai/contracts';

import { isDevActorAllowed, type PmsEnv } from './env.js';
import type { OrgDO } from './org-do.js';
import { deleteCachedRole, getCachedRole, roleCacheKey, setCachedRole } from './role-cache.js';

const DEV_ACTOR_HEADER = 'x-dev-actor';

export type Actor = { userId: string; source: 'clerk' | 'dev' };

function unauthorized(message: string): Response {
  return Response.json({ error: 'unauthenticated', message }, { status: 401 });
}

function clerkConfigured(env: PmsEnv): boolean {
  return Boolean(env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY);
}

function clerkClient(env: PmsEnv) {
  return createClerkClient({
    secretKey: env.CLERK_SECRET_KEY!,
    publishableKey: env.CLERK_PUBLISHABLE_KEY!,
    jwtKey: env.CLERK_JWT_KEY,
  });
}

export function authorizedParties(env: PmsEnv): string[] {
  const raw = env.CLERK_AUTHORIZED_PARTIES?.trim();
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function azpEnforcementEnabled(env: PmsEnv): boolean {
  return env.HOSPAI_UNSAFE_LOCAL !== '1';
}

type AuthenticateRequestFn = ReturnType<typeof createClerkClient>['authenticateRequest'];

/** Vitest-only override — avoids vi.mock in the Workers pool. */
let authenticateRequestOverride: AuthenticateRequestFn | null = null;

export function __setAuthenticateRequestForTest(fn: AuthenticateRequestFn | null): void {
  authenticateRequestOverride = fn;
}

async function authenticateClerkSession(
  request: Request,
  env: PmsEnv,
): Promise<Awaited<ReturnType<AuthenticateRequestFn>>> {
  const parties = authorizedParties(env);
  const options: Parameters<AuthenticateRequestFn>[1] = {
    jwtKey: env.CLERK_JWT_KEY,
  };
  if (parties.length > 0) {
    options.authorizedParties = parties;
  }
  if (authenticateRequestOverride) {
    return authenticateRequestOverride(request, options);
  }
  return clerkClient(env).authenticateRequest(request, options);
}

/** Verified Clerk session or gated dev header. Dev path wins when both flags + header present. */
export async function resolveActor(request: Request, env: PmsEnv): Promise<Actor | Response> {
  if (isDevActorAllowed(env)) {
    const dev = request.headers.get(DEV_ACTOR_HEADER);
    if (dev?.startsWith('user_')) return { userId: dev, source: 'dev' };
    const protocol = request.headers.get('Sec-WebSocket-Protocol');
    if (protocol) {
      const token = protocol.split(',')[0]?.trim() ?? '';
      if (token.startsWith('hospai.dev-actor.') && token.slice('hospai.dev-actor.'.length).startsWith('user_')) {
        return { userId: token.slice('hospai.dev-actor.'.length), source: 'dev' };
      }
    }
  }

  if (!clerkConfigured(env)) {
    return unauthorized(
      'Authentication unavailable. Configure Clerk secrets or enable local dev actor (HOSPAI_UNSAFE_LOCAL + HOSPAI_ALLOW_DEV_ACTOR).',
    );
  }

  const parties = authorizedParties(env);
  if (azpEnforcementEnabled(env) && parties.length === 0) {
    return unauthorized('Authorized parties not configured.');
  }

  const protocolHeader = request.headers.get('Sec-WebSocket-Protocol');
  const protocolToken = protocolHeader?.split(',')[0]?.trim() ?? '';
  const clerkPrefix = 'hospai.clerk.';
  const clerkRequest = protocolToken.startsWith(clerkPrefix)
    ? new Request(request.url, {
        method: request.method,
        headers: { authorization: `Bearer ${protocolToken.slice(clerkPrefix.length)}` },
      })
    : request;

  const state = await authenticateClerkSession(clerkRequest, env);

  if (!state.isAuthenticated) {
    return unauthorized('Invalid or missing session.');
  }

  const auth = state.toAuth();
  const userId = auth?.userId;
  if (!userId) {
    return unauthorized('Invalid or missing session.');
  }

  return { userId, source: 'clerk' };
}

/**
 * Caller must have confirmed org/property exists in D1 via resolveTenant.
 *
 * `intent: 'read'` (GET/HEAD or a `readIntent` route) may use the per-isolate role cache (O1,
 * spec 2026-12-08 §5): scope is checked first, then a cached role is matched against
 * `ROLE_GRANTS`. A write (the default) always asks the OrgDO and refreshes or drops the entry.
 */
export async function requirePermission(
  env: PmsEnv,
  orgId: string,
  propertyId: string | null,
  userId: string,
  permission: Permission,
  intent: 'read' | 'write' = 'write',
): Promise<Response | null> {
  const forbidden = () => Response.json({ error: 'forbidden', permission }, { status: 403 });
  // Same order as OrgDO.assertPermission: scope first, never cached, answered locally.
  if (
    (isOrgScopedPermission(permission) && propertyId !== null) ||
    (isPropertyScopedPermission(permission) && propertyId === null)
  ) {
    return forbidden();
  }

  const key = roleCacheKey(orgId, userId, propertyId);
  if (intent === 'read') {
    const role = getCachedRole(key);
    if (role !== undefined) return ROLE_GRANTS[role].includes(permission) ? null : forbidden();
  }

  const org = resolveOrgStub(env.ORG_DO, { orgId }) as DurableObjectStub<OrgDO>;
  const result = await org.assertPermission({ userId, propertyId, permission });
  if (result.ok) {
    setCachedRole(key, result.role);
    return null;
  }
  // A denial is never cached; a write that is refused also drops any entry this isolate holds.
  deleteCachedRole(key);
  if (result.error === 'not_member') {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return forbidden();
}
