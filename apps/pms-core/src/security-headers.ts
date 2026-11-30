/**
 * pms-core's one call into the shared security-header helper (AGENTS §1). The Clerk origin in the
 * CSP comes from this environment's own `CLERK_PUBLISHABLE_KEY`; a missing or invalid key allows
 * Turnstile only, so sign-in fails closed.
 */
import { applySecurityHeaders, clerkScriptOrigins } from '@hospai/http-security';
import type { PmsEnv } from './env.js';

export function secureResponse(
  response: Response,
  request: Request,
  env: Pick<PmsEnv, 'CLERK_PUBLISHABLE_KEY'>,
): Response {
  return applySecurityHeaders(response, request, {
    scriptOrigins: clerkScriptOrigins(env.CLERK_PUBLISHABLE_KEY),
  });
}
