import { NextRequest, NextResponse } from 'next/server';
import prisma from '../../../lib/prisma';
import { compare, hash } from 'bcrypt';
import { SignJWT, jwtVerify } from 'jose';
import { isPrimaryAdmin, getActorUserId, getAuthPayload, getCurrentUserId, forgetSession } from '../../../lib/auth';
import { accountLinkUrl, consumeLink, createLink, findLink, isEmailAddress, LINK_HOURS, normaliseEmail } from '../../../lib/accountLinks';
import { emailTemplates, sendEmail } from '../../../lib/emailConfig';
import { accountKey, attemptKey, beginAttempt, clearAttempts, createDevice, DEVICE_COOKIE } from '../../../lib/loginThrottle';
import {
  challengeUserId, CHALLENGE_COOKIE, CHALLENGE_SECONDS, createChallenge, createTrustedDevice, enableTwoStep,
  isChallengeFor, isTrustedDevice, startTwoStep, TRUSTED_COOKIE, TRUSTED_DAYS, redeemTwoStepCode,
} from '../../../lib/twoStep';
import { ensurePartnerLoginUsers, findUserByEmailOrUsername, unusablePasswordHash } from '../../../lib/partnerLogins';
import { auditContext, type AuditContext } from '../../../lib/audit/context';
import { requireDeleteReason } from '../../../lib/audit/reason';
import { withAudit, recordEvent } from '../../../lib/audit/withAudit';

// Every failed sign-in (no such account, a role that may not sign in, an inactive partner,
// a wrong password, an account paused after too many of those) gets this same 401, so the
// response does not reveal which accounts exist or are paused.
const INVALID_CREDENTIALS = 'Wrong username or password. After several wrong tries, sign-in is paused for up to 15 minutes, even with the right password.';

// bcrypt hash (cost 10, like real passwords) of a random value nobody knows. When no account
// matches, the password is compared against this, so that case takes as long as a wrong password.
const DUMMY_PASSWORD_HASH = '$2b$10$4G/.YpXzF/JnsEzXJU5cmuVW5Rl4lp6X4x.rUCd9UryauT/Gnp2Je';

function invalidCredentials() {
  return NextResponse.json({ error: INVALID_CREDENTIALS }, { status: 401 });
}

/**
 * What a failed sign-in stores in the audit log. Never what was typed: a string that matched no
 * account may be a password typed into the wrong box. An unknown identifier stores only the
 * reason; one that matched an account stores that account's email as read from the database.
 */
function failedLoginDetails(user: { email: string } | null, reason: string): Record<string, unknown> {
  return user ? { email: user.email, reason } : { reason };
}

type LoginAuditUser = { id: number; name: string; dataOwnerId: number | null; partnerId: number | null };

/**
 * Audit context for a sign-in attempt. The request may carry no token (or a stale one), so the
 * identity comes from the account instead: on success the user who signed in is the actor; on
 * failure there is no actor, but when the identifier matched an account its org owns the event,
 * so that org can see attempts against its logins.
 */
async function loginAuditContext(
  req: NextRequest,
  action: string,
  user: LoginAuditUser | null,
  succeeded: boolean
): Promise<AuditContext> {
  const base = await auditContext(req, action);
  return {
    ...base,
    actorUserId: succeeded && user ? user.id : null,
    actorName: succeeded && user ? user.name : null,
    actorPartnerId: succeeded && user ? user.partnerId : null,
    dataOwnerId: user ? user.dataOwnerId ?? user.id : null,
  };
}

const AUTH_COOKIE = {
  name: 'auth_token',
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  path: '/',
  sameSite: 'strict',
} as const;

interface SessionUser {
  id: number;
  name: string;
  email: string;
  role: string;
  partnerId: number | null;
  dataOwnerId: number | null;
  sessionVersion: number;
  partner?: { id: number; name: string } | null;
}

/** Signs `user` in on the response: a new token at the login's current session version. */
async function setAuthCookie(response: NextResponse, user: SessionUser): Promise<void> {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET must be set in the .env file');
  }

  const secret = new TextEncoder().encode(jwtSecret);
  const token = await new SignJWT({
    id: user.dataOwnerId ?? user.id,
    actorId: user.id,
    partnerId: user.partnerId,
    email: user.email,
    role: user.role,
    sv: user.sessionVersion,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1d')
    .sign(secret);

  response.cookies.set({
    ...AUTH_COOKIE,
    value: token,
    maxAge: 60 * 60 * 24,
  });
}

async function createAuthSession(user: SessionUser) {
  const response = NextResponse.json({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    partnerId: user.partnerId,
    dataOwnerId: user.dataOwnerId,
    isPrimaryAdmin: user.role === 'admin' && !user.dataOwnerId,
    partnerLocked: !!user.partnerId,
    partner: user.partner ?? null,
  });
  await setAuthCookie(response, user);
  return response;
}

/** A cookie only the sign-in requests need. */
const LOGIN_COOKIE = { ...AUTH_COOKIE, path: '/api/user' } as const;

/** Every check has passed: records the sign-in and starts the session. */
async function completeSignIn(req: NextRequest, user: SessionUser, details: Record<string, unknown> = {}) {
  await recordEvent(await loginAuditContext(req, 'auth.login', user, true), 'auth.login', {
    email: user.email,
    role: user.role,
    ...details,
  });
  const response = await createAuthSession({
    ...user,
    partner: user.partner ? { id: user.partner.id, name: user.partner.name } : null,
  });
  // Kept after signing out; replaced at each sign-in.
  response.cookies.set({ ...LOGIN_COOKIE, name: DEVICE_COOKIE, value: createDevice(user.id), maxAge: 60 * 60 * 24 * 180 });
  return response;
}

const LINK_INVALID = 'This link is no longer valid. It may have expired, been used already or been replaced by a newer one. Ask your administrator for a new link.';

function invalidLink() {
  return NextResponse.json({ error: LINK_INVALID }, { status: 410 });
}

/** The partner login in the primary admin's organization that a link is for, or the error response. */
async function getManagedLogin(req: NextRequest, userId: unknown) {
  const adminId = (await isPrimaryAdmin(req)) ? await getActorUserId(req) : null;
  if (!adminId) {
    return { error: NextResponse.json({ error: 'Only the primary admin can manage logins' }, { status: 403 }) };
  }
  const id = Number(userId);
  const user = Number.isSafeInteger(id) && id > 0
    ? await prisma.user.findUnique({ where: { id }, include: { partner: { select: { isActive: true } } } })
    : null;
  if (!user || user.dataOwnerId !== adminId) {
    return { error: NextResponse.json({ error: 'Login not found' }, { status: 404 }) };
  }
  if (user.partner && !user.partner.isActive) {
    return { error: NextResponse.json({ error: 'This partner is inactive. Reactivate the partner first.' }, { status: 400 }) };
  }
  return { user };
}

/** Whether another login has, or is waiting to confirm, this address. */
async function isEmailTaken(email: string, exceptUserId?: number): Promise<boolean> {
  const users = await prisma.user.findMany({
    where: {
      ...(exceptUserId ? { id: { not: exceptUserId } } : {}),
      OR: [{ email: { equals: email, mode: 'insensitive' } }, { pendingEmail: email }],
    },
    select: { email: true, pendingEmail: true },
  });
  // Compared again here: the case-insensitive match treats "_" in an address as a wildcard.
  return users.some((user) => user.email.toLowerCase() === email || user.pendingEmail === email);
}

/** Mails a new verification link to `email`. False when the mail could not be sent. */
async function sendVerification(req: NextRequest, user: { id: number; name: string }, email: string): Promise<boolean> {
  try {
    const url = accountLinkUrl(await createLink(user.id, 'verify-email', email), req);
    if (!url) throw new Error('The site address is unknown: set APP_URL');
    await sendEmail({
      to: email,
      ...emailTemplates.accountLink(user.name, 'Verify your email',
        'Your administrator has set this address as the email of your login. Open the link below to confirm that it is yours.',
        'Verify email', url, LINK_HOURS),
    });
  } catch (error) {
    console.error('Error sending verification email:', error);
    return false;
  }
  await recordEvent(await auditContext(req, 'user.send-verification'), 'user.send-verification', { userId: user.id, name: user.name, email });
  return true;
}

// Handler functions for different actions
const handlers = {
  // Get partners handler
  async getPartners(req: NextRequest) {
    try {
      const ownerId = await getCurrentUserId(req);
      if (!ownerId) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const partners = await prisma.partner.findMany({
        where: {
          createdById: ownerId,
          isActive: true,
        },
        orderBy: {
          name: 'asc',
        },
      });

      return NextResponse.json({ partners });
    } catch (error) {
      console.error('Error fetching partners:', error);
      return NextResponse.json({ error: 'Failed to fetch partners' }, { status: 500 });
    }
  },

  // Login handler — accepts email or username (partner name)
  async login(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const email = body?.email;
      const password = body?.password;
      const identifier = typeof email === 'string' ? email.trim() : '';

      if (!identifier || typeof password !== 'string' || !password) {
        return NextResponse.json(
          { error: 'Username/email and password are required' },
          { status: 400 }
        );
      }

      const user = await findUserByEmailOrUsername(identifier);

      // Always run bcrypt, so an unknown account takes as long as a wrong password.
      // An attempt during a pause does the same work, then is refused.
      const key = user ? attemptKey(user.id, req.cookies.get(DEVICE_COOKIE)?.value) : null;
      const paused = !!key && !beginAttempt(key);
      const passwordMatch = await compare(password, user?.password ?? DUMMY_PASSWORD_HASH);

      const roleAllowed = user?.role === 'admin' || user?.role === 'partner';
      // A deactivated partner's login no longer works.
      const inactivePartner = user?.role === 'partner' && !!user.partner && !user.partner.isActive;

      if (!user || !key || paused || !roleAllowed || inactivePartner || !passwordMatch) {
        // Awaited on every failure path alike (one INSERT), so timing does not depend on why.
        const reason = !user
          ? 'unknown-user'
          : paused
            ? 'too-many-attempts'
            : !passwordMatch
              ? 'bad-password'
              : !roleAllowed
                ? 'role-not-allowed'
                : 'inactive-partner';
        await recordEvent(await loginAuditContext(req, 'auth.login.failed', user, false), 'auth.login.failed',
          failedLoginDetails(user, reason));
        return invalidCredentials();
      }

      clearAttempts(key);
      // The password alone is not enough where two-step login is on, unless this browser entered
      // a code in the last TRUSTED_DAYS days. No session yet: only leave to enter a code.
      const twoStep = await prisma.twoStep.findUnique({ where: { userId: user.id }, select: { enabledAt: true } });
      if (twoStep?.enabledAt && !isTrustedDevice(req.cookies.get(TRUSTED_COOKIE)?.value, user, twoStep.enabledAt)) {
        const response = NextResponse.json({ twoStepRequired: true });
        response.cookies.set({ ...LOGIN_COOKIE, name: CHALLENGE_COOKIE, value: createChallenge(user, twoStep.enabledAt), maxAge: CHALLENGE_SECONDS });
        return response;
      }

      return await completeSignIn(req, user);
    } catch (error: any) {
      console.error('Login error:', error);
      return NextResponse.json(
        { error: 'An error occurred during login' },
        { status: 500 }
      );
    }
  },

  // Second step of signing in: a code from the authenticator app, or a backup code
  async twoStepLogin(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const code = typeof body?.code === 'string' ? body.code.slice(0, 40) : '';
      const challenge = req.cookies.get(CHALLENGE_COOKIE)?.value;
      const userId = challengeUserId(challenge);
      const user = userId
        ? await prisma.user.findUnique({ where: { id: userId }, include: { twoStep: true, partner: { select: { id: true, name: true, isActive: true } } } })
        : null;
      const enabledAt = user?.twoStep?.enabledAt;
      if (!user || !enabledAt || !isChallengeFor(challenge, user, enabledAt) || (user.role === 'partner' && user.partner?.isActive === false)) {
        return NextResponse.json({ error: 'This took too long. Enter your password again.', restart: true }, { status: 401 });
      }

      // Codes have their own count, so guessing one is as limited as guessing a password.
      const key = `two-step:${attemptKey(user.id, req.cookies.get(DEVICE_COOKIE)?.value)}`;
      const paused = !beginAttempt(key);
      const used = paused ? null : await redeemTwoStepCode(user.id, code);
      if (!used) {
        await recordEvent(await loginAuditContext(req, 'auth.login.failed', user, false), 'auth.login.failed',
          failedLoginDetails(user, paused ? 'too-many-wrong-codes' : 'wrong-two-step-code'));
        return paused
          ? NextResponse.json({ error: 'Too many wrong codes. Wait up to 15 minutes, then try again.' }, { status: 429 })
          : NextResponse.json({ error: 'That code is not right, or has been used already. Wait for the next code and try again.' }, { status: 401 });
      }

      clearAttempts(key);
      const response = await completeSignIn(req, user, { twoStep: used === 'backup' ? 'backup-code' : 'app' });
      response.cookies.set({ ...LOGIN_COOKIE, name: CHALLENGE_COOKIE, value: '', maxAge: 0 });
      if (body?.remember === true) {
        response.cookies.set({ ...LOGIN_COOKIE, name: TRUSTED_COOKIE, value: createTrustedDevice(user, enabledAt), maxAge: TRUSTED_DAYS * 86400 });
      }
      return response;
    } catch (error) {
      console.error('Two-step login error:', error);
      return NextResponse.json({ error: 'An error occurred during login' }, { status: 500 });
    }
  },

  // Superadmin: whether two-step login is on
  async twoStepStatus(req: NextRequest) {
    const adminId = (await isPrimaryAdmin(req)) ? await getActorUserId(req) : null;
    if (!adminId) {
      return NextResponse.json({ error: 'Two-step login is only for the superadmin' }, { status: 403 });
    }
    const row = await prisma.twoStep.findUnique({ where: { userId: adminId }, select: { enabledAt: true, backupCodes: true } });
    return NextResponse.json({ enabledAt: row?.enabledAt ?? null, backupCodesLeft: row?.enabledAt ? row.backupCodes.length : 0 });
  },

  /**
   * Superadmin starts setting up two-step login. Asks for the password again: with only a stolen
   * session, somebody could otherwise add their own phone and lock the superadmin out.
   */
  async twoStepSetup(req: NextRequest) {
    try {
      const adminId = (await isPrimaryAdmin(req)) ? await getActorUserId(req) : null;
      if (!adminId) {
        return NextResponse.json({ error: 'Two-step login is only for the superadmin' }, { status: 403 });
      }
      const body = await req.json().catch(() => null);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: adminId } });
      const key = attemptKey(adminId, req.cookies.get(DEVICE_COOKIE)?.value);
      if (!beginAttempt(key)) {
        return NextResponse.json({ error: 'Too many wrong passwords. Wait up to 15 minutes, then try again.' }, { status: 429 });
      }
      if (typeof body?.password !== 'string' || !(await compare(body.password, user.password))) {
        return NextResponse.json({ error: 'The password is not right' }, { status: 400 });
      }
      clearAttempts(key);

      const setup = await startTwoStep(adminId, user.email);
      return setup
        ? NextResponse.json(setup)
        : NextResponse.json({ error: 'Two-step login is already on. It can only be turned off on the server.' }, { status: 409 });
    } catch (error) {
      console.error('Error starting two-step setup:', error);
      return NextResponse.json({ error: 'Failed to start the setup' }, { status: 500 });
    }
  },

  // Superadmin finishes the setup with a first code. Signs their other devices out.
  async twoStepEnable(req: NextRequest) {
    try {
      const adminId = (await isPrimaryAdmin(req)) ? await getActorUserId(req) : null;
      if (!adminId) {
        return NextResponse.json({ error: 'Two-step login is only for the superadmin' }, { status: 403 });
      }
      const body = await req.json().catch(() => null);
      const code = typeof body?.code === 'string' ? body.code : '';
      const result = await withAudit(await auditContext(req, 'user.two-step-on'), async (tx) => {
        const backupCodes = await enableTwoStep(adminId, code, tx);
        if (!backupCodes) return null;
        const user = await tx.user.update({ where: { id: adminId }, data: { sessionVersion: { increment: 1 } } });
        return { backupCodes, user };
      });
      if (!result) {
        return NextResponse.json({ error: 'That code is not right. Check the time on your phone, wait for the next code and try again.' }, { status: 400 });
      }
      forgetSession(adminId);
      const response = NextResponse.json({ backupCodes: result.backupCodes });
      await setAuthCookie(response, result.user);
      return response;
    } catch (error) {
      console.error('Error enabling two-step login:', error);
      return NextResponse.json({ error: 'Failed to turn on two-step login' }, { status: 500 });
    }
  },

  // Logout handler
  async logout(req: NextRequest) {
    try {
      // Who is signing out comes from the token, read before the cookie is cleared. A request
      // without a valid session has nobody to log out, so it is not recorded.
      const ctx = await auditContext(req, 'auth.logout');
      if (ctx.actorUserId != null) {
        await recordEvent(ctx, 'auth.logout');
      }

      // Create a response
      const response = NextResponse.json({ success: true });

      // Clear the auth token cookie (same attributes as when it was set, so the browser replaces it)
      response.cookies.set({
        ...AUTH_COOKIE,
        value: '',
        expires: new Date(0),
        maxAge: 0,
      });

      return response;
    } catch (error) {
      console.error('Logout error:', error);
      return NextResponse.json(
        { error: 'An error occurred during logout' },
        { status: 500 }
      );
    }
  },

  // Get current user handler
  async me(req: NextRequest) {
    try {
      const payload = await getAuthPayload(req);
      if (!payload) {
        return NextResponse.json(
          { error: 'Authentication required' },
          { status: 401 }
        );
      }

      const userId = payload.actorId ?? payload.id;

      // Get the user from the database (basic fields always available)
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          partnerId: true,
          dataOwnerId: true,
          partner: {
            select: { id: true, name: true },
          },
        },
      });

      if (!user) {
        return NextResponse.json(
          { error: 'User not found' },
          { status: 404 }
        );
      }

      // Return the user data
      return NextResponse.json({
        ...user,
        dataOwnerId: payload.id,
        isPrimaryAdmin: user.role === 'admin' && !user.dataOwnerId,
        partnerLocked: !!user.partnerId,
      });
    } catch (error) {
      console.error('Auth check error:', error);
      return NextResponse.json(
        { error: 'Failed to check the session' },
        { status: 500 }
      );
    }
  },

  async listUsers(req: NextRequest) {
    try {
      if (!(await isPrimaryAdmin(req))) {
        return NextResponse.json({ error: 'Only the primary admin can manage users' }, { status: 403 });
      }

      const token = req.cookies.get('auth_token')?.value;
      if (!token) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        throw new Error('JWT_SECRET must be set in the .env file');
      }

      const secret = new TextEncoder().encode(jwtSecret);
      const { payload } = await jwtVerify(token, secret);
      const actorId = (payload.actorId ?? payload.id) as number;

      // Partners that predate automatic login creation get theirs here (random password
      // until the partner chooses one through a link). Failure must not hide the list.
      try {
        // One audited transaction per created login, attributed to the org they belong to.
        await ensurePartnerLoginUsers(await auditContext(req, 'user.create'));
      } catch (error) {
        console.error('Error creating missing partner logins:', error);
      }

      const users = await prisma.user.findMany({
        where: {
          OR: [
            { id: actorId },
            { dataOwnerId: actorId },
          ],
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          partnerId: true,
          dataOwnerId: true,
          pendingEmail: true,
          emailVerifiedAt: true,
          createdAt: true,
          partner: {
            select: { id: true, name: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      return NextResponse.json({ users });
    } catch (error) {
      console.error('Error listing users:', error);
      return NextResponse.json({ error: 'Failed to list users' }, { status: 500 });
    }
  },

  async createUser(req: NextRequest) {
    try {
      if (!(await isPrimaryAdmin(req))) {
        return NextResponse.json({ error: 'Only the primary admin can create users' }, { status: 403 });
      }

      const token = req.cookies.get('auth_token')?.value;
      if (!token) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        throw new Error('JWT_SECRET must be set in the .env file');
      }

      const secret = new TextEncoder().encode(jwtSecret);
      const { payload } = await jwtVerify(token, secret);
      const primaryAdminId = (payload.actorId ?? payload.id) as number;

      const body = await req.json();
      const { partnerId, role = 'partner' } = body;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const email = normaliseEmail(body.email);

      if (!name || !isEmailAddress(email)) {
        return NextResponse.json({ error: 'A name and a valid email are required' }, { status: 400 });
      }

      // Only partner logins: there is one primary admin, and nobody else can create accounts.
      if (role !== 'partner') {
        return NextResponse.json({ error: 'Only partner logins can be created' }, { status: 400 });
      }

      if (await isEmailTaken(email)) {
        return NextResponse.json({ error: 'A user with this email already exists' }, { status: 409 });
      }

      if (partnerId) {
        const partner = await prisma.partner.findFirst({
          where: { id: parseInt(partnerId), createdById: primaryAdminId },
        });
        if (!partner) {
          return NextResponse.json({ error: 'Partner not found' }, { status: 400 });
        }

        const existingPartnerUser = await prisma.user.findFirst({
          where: { partnerId: partner.id },
        });
        if (existingPartnerUser) {
          return NextResponse.json({ error: 'This partner already has a login account' }, { status: 409 });
        }
      }

      // No password until the partner chooses one through a link.
      const hashedPassword = await unusablePasswordHash();
      const ctx = await auditContext(req, 'user.create');
      const newUser = await withAudit(ctx, (tx) => tx.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          role: 'partner',
          partnerId: partnerId ? parseInt(partnerId) : null,
          dataOwnerId: primaryAdminId,
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          partnerId: true,
          partner: { select: { id: true, name: true } },
        },
      }));

      const verificationSent = await sendVerification(req, newUser, email);
      return NextResponse.json({ ...newUser, verificationSent }, { status: 201 });
    } catch (error) {
      console.error('Error creating user:', error);
      return NextResponse.json({ error: 'Failed to create user' }, { status: 500 });
    }
  },

  async deleteUser(req: NextRequest) {
    try {
      if (!(await isPrimaryAdmin(req))) {
        return NextResponse.json({ error: 'Only the primary admin can delete users' }, { status: 403 });
      }

      const body = await req.json();
      const { userId } = body;

      if (!userId) {
        return NextResponse.json({ error: 'User id is required' }, { status: 400 });
      }

      const token = req.cookies.get('auth_token')?.value;
      if (!token) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        throw new Error('JWT_SECRET must be set in the .env file');
      }

      const secret = new TextEncoder().encode(jwtSecret);
      const { payload } = await jwtVerify(token, secret);
      const primaryAdminId = (payload.actorId ?? payload.id) as number;

      const userToDelete = await prisma.user.findUnique({
        where: { id: parseInt(userId) },
      });

      if (!userToDelete) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 });
      }

      if (userToDelete.id === primaryAdminId) {
        return NextResponse.json({ error: 'Cannot delete the primary admin account' }, { status: 400 });
      }

      if (userToDelete.dataOwnerId !== primaryAdminId) {
        return NextResponse.json({ error: 'You can only delete users in your organization' }, { status: 403 });
      }

      const ctx = await auditContext(req, 'user.delete');
      const missingReason = requireDeleteReason(ctx);
      if (missingReason) return missingReason;
      await withAudit(ctx, (tx) => tx.user.delete({ where: { id: userToDelete.id } }));
      forgetSession(userToDelete.id);

      return NextResponse.json({ success: true });
    } catch (error) {
      console.error('Error deleting user:', error);
      return NextResponse.json({ error: 'Failed to delete user' }, { status: 500 });
    }
  },

  /**
   * Primary admin sets a partner login's email. The address is only used once the partner has
   * confirmed it through the mailed link: until then the login keeps its present email. Sending
   * the address that is already waiting (or an unverified present one) mails a new link.
   */
  async changeEmail(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const { user, error } = await getManagedLogin(req, body?.userId);
      if (error) return error;

      const email = normaliseEmail(body?.email);
      if (!isEmailAddress(email)) {
        return NextResponse.json({ error: 'Enter a valid email address' }, { status: 400 });
      }

      const isCurrent = email === user.email.toLowerCase();
      if (isCurrent && user.emailVerifiedAt && !user.pendingEmail) {
        return NextResponse.json({ error: 'This email is already verified' }, { status: 400 });
      }
      if (await isEmailTaken(email, user.id)) {
        return NextResponse.json({ error: 'A user with this email already exists' }, { status: 409 });
      }

      const pendingEmail = isCurrent ? null : email;
      if (user.pendingEmail !== pendingEmail) {
        await withAudit(await auditContext(req, 'user.change-email'), (tx) =>
          tx.user.update({ where: { id: user.id }, data: { pendingEmail } }));
      }
      if (isCurrent && user.emailVerifiedAt) {
        // Back to the verified address: nothing to confirm.
        return NextResponse.json({ email, verified: true, verificationSent: false });
      }

      return NextResponse.json({ email, verified: false, verificationSent: await sendVerification(req, user, email) });
    } catch (error) {
      console.error('Error changing user email:', error);
      return NextResponse.json({ error: 'Failed to change the email' }, { status: 500 });
    }
  },

  /**
   * Primary admin sends a partner a link to choose a password: `delivery` 'email' mails it (to a
   * verified address only), 'copy' returns it to share another way. The present password keeps
   * working until the link is used.
   */
  async passwordLink(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const { user, error } = await getManagedLogin(req, body?.userId);
      if (error) return error;

      const delivery = body?.delivery;
      if (delivery !== 'email' && delivery !== 'copy') {
        return NextResponse.json({ error: 'Choose how to send the link' }, { status: 400 });
      }
      if (delivery === 'email' && !user.emailVerifiedAt) {
        return NextResponse.json({ error: 'The partner has not verified this email yet. Copy the link and share it instead.' }, { status: 400 });
      }

      const url = accountLinkUrl(await createLink(user.id, 'set-password', delivery === 'email' ? user.email : null), req);
      if (!url) throw new Error('The site address is unknown: set APP_URL');

      if (delivery === 'email') {
        try {
          await sendEmail({
            to: user.email,
            ...emailTemplates.accountLink(user.name, 'Choose your password',
              'Your administrator has sent you a link to choose a new password for your login.',
              'Choose password', url, LINK_HOURS),
          });
        } catch (sendError) {
          console.error('Error sending password link:', sendError);
          return NextResponse.json({ error: "The email couldn't be sent. Copy the link and share it instead." }, { status: 502 });
        }
      }

      await recordEvent(await auditContext(req, 'user.password-link'), 'user.password-link', {
        userId: user.id, name: user.name, delivery, ...(delivery === 'email' ? { email: user.email } : {}),
      });
      return NextResponse.json({ expiresInHours: LINK_HOURS, ...(delivery === 'copy' ? { url } : { email: user.email }) });
    } catch (error) {
      console.error('Error creating password link:', error);
      return NextResponse.json({ error: 'Failed to create the password link' }, { status: 500 });
    }
  },

  // Public (the token is the credential): what a link is for. Changes nothing.
  async linkInfo(req: NextRequest) {
    const body = await req.json().catch(() => null);
    const link = await findLink(body?.token);
    if (!link) return invalidLink();
    return NextResponse.json({ purpose: link.purpose, name: link.user.name, email: link.email ?? link.user.email });
  },

  // Public: the partner confirms the address the link was mailed to; it becomes the login email.
  async verifyEmail(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const link = await findLink(body?.token, 'verify-email');
      if (!link?.email) return invalidLink();
      const { user, email } = link;

      const ctx = await loginAuditContext(req, 'user.verify-email', user, true);
      const done = await withAudit(ctx, async (tx) => {
        if (!(await consumeLink(link.id, link.tokenHash, tx))) return false;
        await tx.user.update({ where: { id: user.id }, data: { email: email!, pendingEmail: null, emailVerifiedAt: new Date() } });
        return true;
      });
      return done ? NextResponse.json({ email }) : invalidLink();
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        return NextResponse.json({ error: 'Another login already uses this email. Ask your administrator.' }, { status: 409 });
      }
      console.error('Error verifying email:', error);
      return NextResponse.json({ error: 'Failed to verify the email' }, { status: 500 });
    }
  },

  // Public: the partner chooses a password through a link. Signs the login out everywhere.
  async setPassword(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const link = await findLink(body?.token, 'set-password');
      if (!link) return invalidLink();
      const { user } = link;

      const newPassword = body?.newPassword;
      if (typeof newPassword !== 'string' || newPassword.length < 8) {
        return NextResponse.json({ error: 'Password must be at least 8 characters' }, { status: 400 });
      }

      const password = await hash(newPassword, 10);
      const ctx = await loginAuditContext(req, 'user.reset-password', user, true);
      const done = await withAudit(ctx, async (tx) => {
        if (!(await consumeLink(link.id, link.tokenHash, tx))) return false;
        await tx.user.update({ where: { id: user.id }, data: { password, sessionVersion: { increment: 1 } } });
        return true;
      });
      if (!done) return invalidLink();
      forgetSession(user.id);
      clearAttempts(accountKey(user.id)); // the partner can sign in with it at once
      return NextResponse.json({ success: true });
    } catch (error) {
      console.error('Error setting password from a link:', error);
      return NextResponse.json({ error: 'Failed to set the password' }, { status: 500 });
    }
  },

  // Change the logged-in partner's own password. Not the superadmin's: that is only done on the
  // server (scripts/superadmin.ts), so a stolen session or password cannot lock them out.
  async changePassword(req: NextRequest) {
    try {
      const actorId = await getActorUserId(req);
      if (!actorId) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      if (await isPrimaryAdmin(req)) {
        return NextResponse.json({ error: "The superadmin's password can only be changed on the server" }, { status: 403 });
      }

      const body = await req.json();
      const { currentPassword, newPassword } = body;

      if (!currentPassword || !newPassword) {
        return NextResponse.json({ error: 'Current and new password are required' }, { status: 400 });
      }

      if (newPassword.length < 8) {
        return NextResponse.json({ error: 'New password must be at least 8 characters' }, { status: 400 });
      }

      const user = await prisma.user.findUnique({ where: { id: actorId } });
      if (!user) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 });
      }

      const passwordMatch = await compare(currentPassword, user.password);
      if (!passwordMatch) {
        return NextResponse.json({ error: 'Current password is incorrect' }, { status: 401 });
      }

      const hashedPassword = await hash(newPassword, 10);
      const ctx = await auditContext(req, 'user.change-password');
      const updated = await withAudit(ctx, async (tx) => {
        // An unused password link must not undo this change.
        await tx.accountLink.deleteMany({ where: { userId: actorId, purpose: 'set-password' } });
        return tx.user.update({
          where: { id: actorId },
          data: { password: hashedPassword, sessionVersion: { increment: 1 } },
        });
      });

      // Every other device is signed out; this one goes on with a new token.
      forgetSession(actorId);
      const response = NextResponse.json({ success: true });
      await setAuthCookie(response, updated);
      return response;
    } catch (error) {
      console.error('Error changing password:', error);
      return NextResponse.json({ error: 'Failed to change password' }, { status: 500 });
    }
  },
};

// Main handler function
export async function POST(req: NextRequest) {
  // Get the action from the query parameter
  try {
    const { searchParams } = new URL(req.url);
    const action = searchParams.get('action');

    // Route to the appropriate handler based on action
    switch (action) {
      case 'login':
        return handlers.login(req);
      case 'two-step-login':
        return handlers.twoStepLogin(req);
      case 'two-step-setup':
        return handlers.twoStepSetup(req);
      case 'two-step-enable':
        return handlers.twoStepEnable(req);
      case 'logout':
        return handlers.logout(req);
      case 'create-user':
        return handlers.createUser(req);
      case 'delete-user':
        return handlers.deleteUser(req);
      case 'change-email':
        return handlers.changeEmail(req);
      case 'password-link':
        return handlers.passwordLink(req);
      case 'link-info':
        return await handlers.linkInfo(req);
      case 'verify-email':
        return handlers.verifyEmail(req);
      case 'set-password':
        return handlers.setPassword(req);
      case 'change-password':
        return handlers.changePassword(req);
      default:
        return NextResponse.json(
          { error: 'Invalid action' },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error('Error in user API:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }

}

// GET handler for user info
// Main route handler
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const action = searchParams.get('action');

    switch (action) {
      case 'me':
        return await handlers.me(req);
      case 'partners':
        return await handlers.getPartners(req);
      case 'two-step':
        return await handlers.twoStepStatus(req);
      case 'list-users':
        return await handlers.listUsers(req);
      default:
        return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }
  } catch (error) {
    console.error('Error in user API:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }
}


