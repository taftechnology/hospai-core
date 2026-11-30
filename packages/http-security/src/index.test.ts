import { describe, expect, it } from 'vitest';
import {
  applySecurityHeaders,
  buildContentSecurityPolicy,
  clerkFrontendOrigin,
  clerkScriptOrigins,
} from './index.js';

const STAGING_KEY = 'pk_test_Y2FyaW5nLWRyYWtlLTgzMTcuY2xlcmsuYWNjb3VudHMuZGV2JA';
const STAGING_ORIGIN = 'https://caring-drake-8317.clerk.accounts.dev';
const TURNSTILE = 'https://challenges.cloudflare.com';
const CUSTOM_ORIGIN = 'https://clerk.hotel.example.test';
const CUSTOM_KEY = `pk_live_${btoa('clerk.hotel.example.test$')}`;

function tokens(csp: string, name: string): string[] {
  const d = csp.split(';').map((x) => x.trim().split(/\s+/)).find((p) => p[0] === name);
  return d ? d.slice(1) : [];
}

describe('applySecurityHeaders', () => {
  const req = (url: string) => new Request(url);

  it('sets the full header set, with HSTS only on https', () => {
    const https = applySecurityHeaders(new Response('x'), req('https://example.test/'), { scriptOrigins: [] });
    expect(https.headers.get('x-content-type-options')).toBe('nosniff');
    expect(https.headers.get('referrer-policy')).toBe('no-referrer');
    expect(https.headers.get('x-frame-options')).toBe('DENY');
    expect(https.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
    expect(https.headers.get('strict-transport-security')).toContain('max-age=31536000');
    expect(https.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const http = applySecurityHeaders(new Response('x'), req('http://localhost/'), { scriptOrigins: [] });
    expect(http.headers.get('strict-transport-security')).toBeNull();
  });

  it('puts exactly the given origins in script-src and connect-src', () => {
    const csp = buildContentSecurityPolicy({ scriptOrigins: ['https://ops.clerk.example'] });
    expect(tokens(csp, 'script-src')).toEqual(["'self'", 'https://ops.clerk.example']);
    expect(tokens(csp, 'connect-src')).toEqual(["'self'", 'https://ops.clerk.example']);
    expect(csp).not.toContain('caring-drake');
    expect(tokens(buildContentSecurityPolicy({ scriptOrigins: [] }), 'script-src')).toEqual(["'self'"]);
  });

  it('derives the origin list from the environment own key, never another environment', () => {
    expect(clerkScriptOrigins(STAGING_KEY)).toEqual([STAGING_ORIGIN, TURNSTILE]);
    expect(clerkScriptOrigins(CUSTOM_KEY)).toEqual([CUSTOM_ORIGIN, TURNSTILE]);
    for (const bad of [undefined, '', 'nope', 'pk_test_!!!']) {
      expect(clerkScriptOrigins(bad)).toEqual([TURNSTILE]);
    }
    const csp = buildContentSecurityPolicy({ scriptOrigins: clerkScriptOrigins(CUSTOM_KEY) });
    for (const name of ['script-src', 'connect-src']) {
      expect(tokens(csp, name)).toEqual(["'self'", CUSTOM_ORIGIN, TURNSTILE]);
    }
    expect(csp).not.toContain('caring-drake');
  });

  it('passes a 101 upgrade through untouched', () => {
    const res = { status: 101 } as Response;
    expect(applySecurityHeaders(res, req('https://x.test/'), { scriptOrigins: [] })).toBe(res);
  });

  it('decodes the Frontend API origin from a publishable key', () => {
    expect(clerkFrontendOrigin('pk_test_Y2FyaW5nLWRyYWtlLTgzMTcuY2xlcmsuYWNjb3VudHMuZGV2JA')).toBe(
      'https://caring-drake-8317.clerk.accounts.dev',
    );
    expect(clerkFrontendOrigin('nope')).toBeNull();
    expect(clerkFrontendOrigin(undefined)).toBeNull();
    expect(clerkFrontendOrigin('pk_test_!!!')).toBeNull();
  });
});
