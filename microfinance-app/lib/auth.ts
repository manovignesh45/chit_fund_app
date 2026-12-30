import { NextRequest } from 'next/server';
import { verify } from 'jsonwebtoken';
import { cookies } from 'next/headers';

export interface DecodedToken {
  id: number;
  actorId?: number;
  partnerId?: number | null;
  email: string;
  role: string;
  iat: number;
  exp: number;
  /** User.sessionVersion when the token was issued; absent on tokens from before it existed. */
  sv?: number;
}

/**
 * A signed token is only good while its login is: the login must still exist, its partner must
 * be active, and User.sessionVersion must not have been raised since (password changed or reset).
 * Looked up per login and kept for a few seconds, because one request asks several times.
 */
const SESSION_TTL_MS = 15_000;
const SESSION_CACHE_MAX = 500;
const sessionStore = globalThis as unknown as { __sessionVersions?: Map<number, { version: number | null; expires: number }> };
const sessionVersions = (sessionStore.__sessionVersions ??= new Map());

/** Call after committing a change that ends a login's sessions, so that it applies at once. */
export function forgetSession(userId: number): void {
  sessionVersions.delete(userId);
}

async function isSessionLive(payload: DecodedToken): Promise<boolean> {
  const userId = payload.actorId ?? payload.id;
  const now = Date.now();
  let entry = sessionVersions.get(userId);
  if (!entry || entry.expires <= now) {
    const { default: prisma } = await import('./prisma');
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, sessionVersion: true, partner: { select: { isActive: true } } },
    });
    // Same rule as signing in: a deactivated partner's login does not work.
    const usable = !!user && !(user.role === 'partner' && user.partner?.isActive === false);
    entry = { version: usable ? user.sessionVersion : null, expires: now + SESSION_TTL_MS };
    if (sessionVersions.size >= SESSION_CACHE_MAX) sessionVersions.clear();
    sessionVersions.set(userId, entry);
  }
  return entry.version !== null && entry.version === (payload.sv ?? 0);
}

async function getTokenPayload(request?: NextRequest): Promise<DecodedToken | null> {
  let payload: DecodedToken;
  try {
    let token: string | undefined;

    if (request) {
      token = request.cookies.get('auth_token')?.value;
    }

    if (!token) {
      const cookieStore = await cookies();
      token = cookieStore.get('auth_token')?.value;
    }

    if (!token) {
      return null;
    }

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error('JWT_SECRET must be set in the .env file');
    }

    payload = verify(token, jwtSecret) as DecodedToken;
  } catch (error) {
    console.error('Error decoding auth token:', error);
    return null;
  }
  // Outside the try: a database failure is an error, not a signed-out user.
  return (await isSessionLive(payload)) ? payload : null;
}

/**
 * The verified auth token payload, or null without a valid token. For callers that need
 * several identities at once (lib/audit/context.ts): decodes the token once instead of once
 * per getCurrentUserId / getActorUserId / getLinkedPartnerId call.
 */
export async function getAuthPayload(request?: NextRequest): Promise<DecodedToken | null> {
  return getTokenPayload(request);
}

/**
 * Returns the business data owner ID (used for all existing data queries).
 * For partner accounts this is the primary admin; for primary admins it is themselves.
 */
export async function getCurrentUserId(request?: NextRequest): Promise<number | null> {
  const payload = await getTokenPayload(request);
  return payload?.id ?? null;
}

/**
 * When the session token expires (ms since epoch), or null without a valid token.
 */
export async function getSessionExpiry(request?: NextRequest): Promise<number | null> {
  const payload = await getTokenPayload(request);
  return payload?.exp ? payload.exp * 1000 : null;
}

/**
 * Returns the actual logged-in user ID (for audit trails and notifications).
 */
export async function getActorUserId(request?: NextRequest): Promise<number | null> {
  const payload = await getTokenPayload(request);
  if (!payload) return null;
  return payload.actorId ?? payload.id;
}

/**
 * Returns the partner ID linked to the logged-in user, if any.
 */
export async function getLinkedPartnerId(request?: NextRequest): Promise<number | null> {
  const payload = await getTokenPayload(request);
  if (!payload?.partnerId) return null;
  return payload.partnerId;
}

export async function isResourceOwner(request: NextRequest | undefined, createdById: number): Promise<boolean> {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    return false;
  }

  return currentUserId === createdById;
}

export async function isAdmin(request?: NextRequest): Promise<boolean> {
  try {
    const payload = await getTokenPayload(request);
    if (!payload) return false;
    return payload.role === 'admin' || payload.role === 'partner';
  } catch (error) {
    console.error('Error checking if user is admin:', error);
    return false;
  }
}

export async function isPrimaryAdmin(request?: NextRequest): Promise<boolean> {
  const actorId = await getActorUserId(request);
  if (!actorId) return false;

  const { default: prisma } = await import('./prisma');
  const user = await prisma.user.findUnique({
    where: { id: actorId },
    select: { dataOwnerId: true, role: true },
  });

  return !!user && user.role === 'admin' && !user.dataOwnerId;
}
