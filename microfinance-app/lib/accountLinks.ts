import { createHash, randomBytes } from 'crypto';
import type { Prisma } from '@prisma/client';
import prisma from './prisma';

/**
 * Single-use links the primary admin (superadmin) sends to a partner (app/api/user, app/account-link):
 *   - 'verify-email': confirms the address it was mailed to, which then becomes the login email.
 *     Only ever mailed, never shown to the admin, so using it proves access to that mailbox.
 *   - 'set-password': lets the partner choose their own password. Mailed to a verified address,
 *     or copied and shared by the admin (`email` is null then).
 *
 * Only a hash of the token is stored. A login has at most one link per purpose, so a new link
 * replaces the old one. The token is in the URL fragment, which browsers do not send: it stays
 * out of server logs, and opening or previewing the link changes nothing.
 */
export type LinkPurpose = 'verify-email' | 'set-password';

export const LINK_HOURS = 24;

type Db = Prisma.TransactionClient;

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export const normaliseEmail = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/** One address, no display name or list: the value is used as a mail recipient. */
export const isEmailAddress = (value: string): boolean => value.length <= 254 && /^[^\s@,;:<>()[\]"\\]+@[^\s@,;:<>()[\]"\\]+\.[^\s@,;:<>()[\]"\\]+$/.test(value);

/** Creates the login's link for `purpose` (replacing an earlier one) and returns its token. */
export async function createLink(userId: number, purpose: LinkPurpose, email: string | null, db: Db = prisma): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const data = { tokenHash: hashToken(token), email, expiresAt: new Date(Date.now() + LINK_HOURS * 60 * 60 * 1000), createdAt: new Date() };
  await db.accountLink.upsert({
    where: { userId_purpose: { userId, purpose } },
    create: { userId, purpose, ...data },
    update: data,
  });
  return token;
}

const linkInclude = { user: { include: { partner: { select: { id: true, name: true, isActive: true } } } } } as const;
export type AccountLinkWithUser = Prisma.AccountLinkGetPayload<{ include: typeof linkInclude }>;

/**
 * The usable link for a token, or null: unknown, used, replaced, expired, for an address that
 * has changed since, or for a deactivated partner.
 */
export async function findLink(token: unknown, purpose?: LinkPurpose, db: Db = prisma): Promise<AccountLinkWithUser | null> {
  if (typeof token !== 'string' || !token || token.length > 200) return null;
  const link = await db.accountLink.findUnique({ where: { tokenHash: hashToken(token) }, include: linkInclude });
  if (!link || (purpose && link.purpose !== purpose) || link.expiresAt <= new Date()) return null;
  const { user } = link;
  if (!user.dataOwnerId) return null; // never the superadmin (scripts/superadmin.ts)
  if (user.partner && !user.partner.isActive) return null;
  const expected = link.purpose === 'verify-email' ? user.pendingEmail ?? user.email : user.email;
  if (link.email !== null && link.email !== expected) return null;
  return link;
}

/** Uses the link up. False when another request used it first; call it inside the transaction it guards. */
export async function consumeLink(id: number, tokenHash: string, db: Db): Promise<boolean> {
  return (await db.accountLink.deleteMany({ where: { id, tokenHash } })).count === 1;
}

/**
 * The page address for a token. APP_URL when set, else the Origin of the admin's own request
 * (middleware.ts has checked that it is this site). Null when neither is known.
 */
export function accountLinkUrl(token: string, request: Request): string | null {
  const base = process.env.APP_URL?.trim() || request.headers.get('origin');
  if (!base) return null;
  try {
    const { origin } = new URL(base);
    return origin === 'null' ? null : `${origin}/account-link#${token}`;
  } catch {
    return null;
  }
}
