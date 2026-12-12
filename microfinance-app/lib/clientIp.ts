import type { NextRequest } from 'next/server';

// Client address, used by middleware.ts for rate limiting and by lib/audit for the audit log.
// Next 15 has no request.ip, so this comes from headers. Edge-runtime safe: no Node imports.
// Assumption: in production the app is only reachable through Dokploy's Traefik, which
// (with its default forwardedHeaders settings) drops X-Forwarded-For / X-Real-Ip sent by an
// untrusted client and then appends the address of the connection it accepted. A client can
// still prepend fake entries if a trusted proxy passes them on, so only the RIGHT-MOST entry
// (added by our own proxy) is used, never the first. If the app is ever exposed without
// that proxy, or behind a CDN, these headers are client-controlled or name the CDN edge,
// and the limits become per-header rather than per-client.
export function clientIp(request: Pick<NextRequest, 'headers'>): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const entries = forwarded.split(',').map((s) => s.trim()).filter(Boolean);
    if (entries.length) return entries[entries.length - 1];
  }
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}
