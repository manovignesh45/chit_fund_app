/**
 * Where to go after signing in, from the login page's `?from=`. Only a path on this site is
 * accepted: anything else (another site, `//host`, `javascript:`) gives the fallback.
 */
export function safeRedirectPath(from: string | null | undefined, origin: string, fallback = '/dashboard'): string {
  if (!from || !from.startsWith('/')) return fallback;
  try {
    const url = new URL(from, origin);
    // A path can still resolve to another site ("//host", "/\host") or to "//host" ("/.//host").
    return url.origin === origin && !url.pathname.startsWith('//') ? `${url.pathname}${url.search}${url.hash}` : fallback;
  } catch {
    return fallback;
  }
}
