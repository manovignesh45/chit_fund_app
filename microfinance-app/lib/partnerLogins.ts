import { randomBytes } from 'crypto';
import { hash } from 'bcrypt';
import type { Prisma } from '@prisma/client';
import prisma from './prisma';
import type { AuditContext } from './audit/context';
import { withAudit } from './audit/withAudit';

/**
 * Login accounts for business partners (role 'partner', dataOwnerId = primary admin).
 *
 * A partner's login is created when the partner is created or re-activated
 * (app/api/partners) and, for partners that predate that, when the primary admin opens
 * the user list (list-users). Each new login gets a made-up, unverified email and a random,
 * unusable password: from the /users page the primary admin sets the real address and sends
 * the partner a link to choose a password (lib/accountLinks.ts). Existing users are never
 * modified here; read and login paths never write.
 *
 * The writing helpers take an optional `db` (default: the shared client). Pass the
 * transaction client of a withAudit() transaction (lib/audit/withAudit.ts) so the created
 * login is attributed to the request in the audit log and commits with the rest of it.
 */

type Db = Prisma.TransactionClient;

const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

function partnerEmail(partnerName: string, adminEmail: string): string {
  const slug = slugOf(partnerName);
  const domain = adminEmail.includes('@') ? adminEmail.split('@')[1] : 'amfincorp.local';
  return `${slug}@${domain}`;
}

async function getPrimaryAdmin(db: Db = prisma) {
  return db.user.findFirst({
    where: { role: 'admin', dataOwnerId: null },
    orderBy: { id: 'asc' },
  });
}

/** bcrypt hash of 32 random bytes nobody knows: the account exists but cannot be logged into yet. */
export async function unusablePasswordHash(): Promise<string> {
  return hash(randomBytes(32).toString('hex'), 10);
}

/** `slug@domain`, or `slug+<partnerId>@domain` (then `-2`, `-3`, ...) when that address is taken. */
async function uniquePartnerEmail(partner: { id: number; name: string }, adminEmail: string, db: Db = prisma): Promise<string> {
  const base = partnerEmail(partner.name, adminEmail);
  const [local, domain] = base.split('@');
  const slug = local || `partner${partner.id}`;
  const candidates = [`${slug}@${domain}`, `${slug}+${partner.id}@${domain}`];
  for (let n = 2; n < 50; n++) candidates.push(`${slug}+${partner.id}-${n}@${domain}`);

  for (const email of candidates) {
    const taken = await db.user.findUnique({ where: { email }, select: { id: true } });
    if (!taken) return email;
  }
  return `${slug}+${partner.id}-${randomBytes(4).toString('hex')}@${domain}`;
}

/**
 * Creates the login for one active partner of the primary admin if it has none.
 * Returns the login's email when one was created, otherwise null.
 */
export async function ensurePartnerLoginUser(partnerId: number, db: Db = prisma): Promise<string | null> {
  const primaryAdmin = await getPrimaryAdmin(db);
  if (!primaryAdmin) return null;

  const partner = await db.partner.findFirst({
    where: { id: partnerId, createdById: primaryAdmin.id, isActive: true },
  });
  if (!partner) return null;

  const existingUser = await db.user.findFirst({ where: { partnerId: partner.id }, select: { id: true } });
  if (existingUser) return null;

  const email = await uniquePartnerEmail(partner, primaryAdmin.email, db);
  await db.user.create({
    data: {
      name: partner.name,
      email,
      password: await unusablePasswordHash(),
      role: 'partner',
      partnerId: partner.id,
      dataOwnerId: primaryAdmin.id,
    },
  });
  return email;
}

/**
 * ensurePartnerLoginUser inside an open transaction, where a failure must not undo the rest
 * (the partner create / update it follows). Runs under a SAVEPOINT: on error the login's
 * statements are rolled back, the error is logged, the transaction stays usable and null is
 * returned. Postgres only (SAVEPOINT); `tx` must be an interactive transaction client.
 */
export async function ensurePartnerLoginUserInTx(partnerId: number, tx: Db): Promise<string | null> {
  await tx.$executeRawUnsafe('SAVEPOINT partner_login');
  try {
    const email = await ensurePartnerLoginUser(partnerId, tx);
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT partner_login');
    return email;
  } catch (loginError) {
    console.error('Error creating partner login:', loginError);
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT partner_login');
    return null;
  }
}

/**
 * Creates missing logins for every active partner of the primary admin (never touches existing
 * users). Each login is created in its own audited transaction (withAudit), so one failure is
 * logged and skipped without undoing the others. The audit rows belong to the org the logins are
 * created for: `ctx` keeps its actor (whoever opened the user list), but its dataOwnerId is set to
 * the primary admin's id.
 */
export async function ensurePartnerLoginUsers(ctx: AuditContext): Promise<{
  primaryAdminId: number;
  created: string[];
  existing: string[];
  failed: string[];
}> {
  const primaryAdmin = await getPrimaryAdmin();
  if (!primaryAdmin) {
    throw new Error('Primary admin account not found');
  }
  const orgCtx: AuditContext = { ...ctx, dataOwnerId: primaryAdmin.id };

  const partners = await prisma.partner.findMany({
    where: { createdById: primaryAdmin.id, isActive: true },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, linkedUsers: { select: { id: true }, take: 1 } },
  });

  const created: string[] = [];
  const existing: string[] = [];
  const failed: string[] = [];
  for (const partner of partners) {
    if (partner.linkedUsers.length > 0) {
      existing.push(partner.name);
      continue;
    }
    try {
      // ensurePartnerLoginUser re-checks inside the transaction, so a concurrent create is not duplicated.
      const email = await withAudit(orgCtx, (tx) => ensurePartnerLoginUser(partner.id, tx));
      if (email) created.push(partner.name);
      else existing.push(partner.name);
    } catch (loginError) {
      console.error(`Error creating partner login for partner ${partner.id}:`, loginError);
      failed.push(partner.name);
    }
  }

  return { primaryAdminId: primaryAdmin.id, created, existing, failed };
}

/** The login of an active partner of the primary admin (partner-login action). */
export async function findPartnerLoginUser(partnerId: number) {
  const primaryAdmin = await getPrimaryAdmin();
  if (!primaryAdmin) return null;

  return prisma.user.findFirst({
    where: {
      partnerId,
      dataOwnerId: primaryAdmin.id,
      role: 'partner',
      partner: { isActive: true, createdById: primaryAdmin.id },
    },
    include: { partner: true },
  });
}

export async function getLoginPartners() {
  const primaryAdmin = await getPrimaryAdmin();
  if (!primaryAdmin) {
    return [];
  }

  return prisma.partner.findMany({
    where: { createdById: primaryAdmin.id, isActive: true },
    orderBy: { name: 'asc' },
    // Public (no session): only what a sign-in picker needs.
    select: { id: true, name: true },
  });
}

const loginUserInclude = { partner: { select: { id: true, name: true, isActive: true } } } as const;

export async function findUserByEmailOrUsername(identifier: string) {
  const trimmed = identifier.trim();
  if (!trimmed) return null;

  // Exact email match
  let user = await prisma.user.findUnique({
    where: { email: trimmed },
    include: loginUserInclude,
  });

  if (user) return user;

  if (trimmed.includes('@')) {
    // Confirmed addresses are stored in lower case (lib/accountLinks.ts).
    return prisma.user.findUnique({ where: { email: trimmed.toLowerCase() }, include: loginUserInclude });
  }

  const primaryAdmin = await getPrimaryAdmin();

  if (primaryAdmin) {
    // Username → partner email e.g. "Mano" → mano@domain.com
    const guessedEmail = partnerEmail(trimmed, primaryAdmin.email);
    user = await prisma.user.findUnique({
      where: { email: guessedEmail },
      include: loginUserInclude,
    });
    if (user) return user;

    // Match by display name (case-insensitive)
    user = await prisma.user.findFirst({
      where: {
        name: { equals: trimmed, mode: 'insensitive' },
        role: { in: ['admin', 'partner'] },
      },
      include: loginUserInclude,
    });
    if (user) return user;

    // "manov" for "Mano V": worked through the made-up address above until the partner's real
    // email replaced it, so it keeps working. Ignored if it could mean two logins.
    const slug = slugOf(trimmed);
    if (slug) {
      const members = await prisma.user.findMany({
        where: { dataOwnerId: primaryAdmin.id, role: 'partner' },
        include: loginUserInclude,
      });
      const matches = members.filter((member) => slugOf(member.name) === slug);
      if (matches.length === 1) return matches[0];
    }
  }

  return user;
}

export { partnerEmail };
