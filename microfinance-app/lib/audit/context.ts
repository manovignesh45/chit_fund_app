import type { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getAuthPayload } from '../auth';
import { clientIp } from '../clientIp';

/**
 * Who / why / where for the audit log. Passed to withAudit() or setAuditContext() (lib/audit/withAudit.ts),
 * which copy it into the transaction-local `audit.*` settings that the audit_row_change() trigger
 * reads (migration 20261212_add_audit_log).
 *
 * `action` names the user-level operation, dotted and lower-case: `<entity>.<verb>`, e.g.
 * 'loan.delete', 'contribution.update', 'repayment.create', 'loan.update-overdue', 'user.login'.
 */
export interface AuditContext {
  source: 'app' | 'system';
  action: string;
  reason?: string | null;
  /** The person actually logged in (a partner login acts on the owner's data). */
  actorUserId?: number | null;
  actorName?: string | null;
  actorPartnerId?: number | null;
  /** Org / data owner (getCurrentUserId). */
  dataOwnerId?: number | null;
  requestId: string;
  ip?: string | null;
  userAgent?: string | null;
}

export const REASON_MAX = 500;
export const USER_AGENT_MAX = 300;

const ACTOR_NAME_TTL_MS = 5 * 60_000;
const ACTOR_NAME_CACHE_MAX = 500;
const actorNameCache = new Map<number, { name: string | null; expires: number }>();

type NameLookup = (userId: number) => Promise<string | null>;

const lookupUserName: NameLookup = async (userId) => {
  const { default: prisma } = await import('../prisma');
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return user?.name ?? null;
};

/**
 * User.name for the actor, cached in memory for 5 minutes (bounded size). Never throws: a failed
 * lookup returns null and is not cached. `lookup` is replaceable for tests.
 */
export async function getActorName(userId: number | null | undefined, lookup: NameLookup = lookupUserName): Promise<string | null> {
  if (userId == null) return null;
  const now = Date.now();
  const hit = actorNameCache.get(userId);
  if (hit && hit.expires > now) return hit.name;
  try {
    const name = await lookup(userId);
    if (actorNameCache.size >= ACTOR_NAME_CACHE_MAX) {
      for (const [key, entry] of actorNameCache) if (entry.expires <= now) actorNameCache.delete(key);
      // Still full: drop the oldest insertions (Map keeps insertion order).
      let excess = actorNameCache.size - ACTOR_NAME_CACHE_MAX / 2;
      for (const key of actorNameCache.keys()) {
        if (excess-- <= 0) break;
        actorNameCache.delete(key);
      }
    }
    actorNameCache.delete(userId);
    actorNameCache.set(userId, { name, expires: now + ACTOR_NAME_TTL_MS });
    return name;
  } catch (error) {
    console.error('Audit: actor name lookup failed:', error);
    return null;
  }
}

export function clearActorNameCache(): void {
  actorNameCache.clear();
}

function cleanText(value: string | null | undefined, max: number): string | null {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.slice(0, max).trim() : null;
}

// HTTP header values are Latin-1, so clients send the reason header percent-encoded
// (encodeURIComponent). A value that is not valid percent-encoding is used as is.
function decodeHeader(value: string | null): string | null {
  if (value == null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/**
 * Reason for the change: the first non-blank of opts.reason, the `x-audit-reason` header and the
 * `reason` query parameter. Trimmed, at most 500 characters, blank becomes null.
 */
export function resolveReason(request: Pick<NextRequest, 'headers' | 'url'>, explicit?: string | null): string | null {
  let query: string | null = null;
  try {
    query = new URL(request.url).searchParams.get('reason');
  } catch {
    query = null;
  }
  for (const candidate of [explicit, decodeHeader(request.headers.get('x-audit-reason')), query]) {
    const reason = cleanText(candidate, REASON_MAX);
    if (reason) return reason;
  }
  return null;
}

/**
 * Audit context for a request: decodes the auth token once (actor = actorId ?? id, owner = id,
 * partner = partnerId), looks up the actor's name, and reads reason, IP and user agent.
 * Without a valid token the identity fields are null (e.g. a login attempt); callers may fill them in.
 */
export async function auditContext(
  request: NextRequest,
  action: string,
  opts?: { reason?: string | null }
): Promise<AuditContext> {
  const payload = await getAuthPayload(request);
  const dataOwnerId = toId(payload?.id);
  const actorUserId = toId(payload?.actorId) ?? dataOwnerId;
  const ip = clientIp(request);
  return {
    source: 'app',
    action,
    reason: resolveReason(request, opts?.reason),
    actorUserId,
    actorName: await getActorName(actorUserId),
    actorPartnerId: toId(payload?.partnerId),
    dataOwnerId,
    requestId: randomUUID(),
    ip: ip === 'unknown' ? null : ip,
    userAgent: cleanText(request.headers.get('user-agent'), USER_AGENT_MAX),
  };
}

/** Audit context for scheduler / background writes with no user behind them. */
export function systemContext(action: string, dataOwnerId?: number | null): AuditContext {
  return {
    source: 'system',
    action,
    reason: null,
    actorUserId: null,
    actorName: null,
    actorPartnerId: null,
    dataOwnerId: dataOwnerId ?? null,
    requestId: randomUUID(),
    ip: null,
    userAgent: null,
  };
}
