/**
 * The one security-header helper (AGENTS §1): every HTTP and SPA HTML response of pms-core and of
 * the Ops Console Worker goes through `applySecurityHeaders`. A new response path (download, error
 * page, WebSocket upgrade failure) uses it too; there is no second copy.
 */

/** Cloudflare Turnstile: the one script origin every environment shares. */
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

export type SecurityHeaderOptions = {
  /**
   * Origins allowed in `script-src` and `connect-src` (Clerk Frontend API, Turnstile). Required, so a
   * caller cannot forget it: build it with `clerkScriptOrigins(env.CLERK_PUBLISHABLE_KEY)`.
   */
  scriptOrigins: readonly string[];
};

/**
 * The Clerk Frontend API origin encoded in a publishable key (`pk_test_<base64(host$)>`), or null
 * when the key is not a Clerk publishable key.
 */
export function clerkFrontendOrigin(publishableKey: string | undefined): string | null {
  if (!publishableKey) return null;
  const m = /^pk_(?:test|live)_(.+)$/.exec(publishableKey);
  if (!m) return null;
  try {
    const host = atob(m[1]!).replace(/\$$/, '');
    return /^[a-z0-9.-]+$/i.test(host) ? `https://${host}` : null;
  } catch {
    return null;
  }
}

/**
 * The script/connect origins for one environment: its own Clerk Frontend API (read from its
 * publishable key) plus Turnstile. A missing or invalid key yields Turnstile only, so sign-in fails
 * closed; it never falls back to another environment's Clerk host.
 */
export function clerkScriptOrigins(publishableKey: string | undefined): string[] {
  const clerk = clerkFrontendOrigin(publishableKey);
  return clerk ? [clerk, TURNSTILE_ORIGIN] : [TURNSTILE_ORIGIN];
}

export function buildContentSecurityPolicy(options: SecurityHeaderOptions): string {
  const origins = options.scriptOrigins.join(' ');
  const extra = origins ? ` ${origins}` : '';
  return [
    "default-src 'self'",
    "img-src 'self' blob:",
    "frame-ancestors 'none'",
    `connect-src 'self'${extra}`,
    `script-src 'self'${extra}`,
  ].join('; ');
}

export function applySecurityHeaders(
  response: Response,
  request: Request,
  options: SecurityHeaderOptions,
): Response {
  // WebSocket upgrade (101) cannot be reconstructed via Response constructor.
  if (response.status === 101) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', buildContentSecurityPolicy(options));
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (request.url.startsWith('https:')) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
