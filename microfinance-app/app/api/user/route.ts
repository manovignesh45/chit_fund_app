import { NextRequest, NextResponse } from 'next/server';
import prisma from '../../../lib/prisma';
import { compare, hash } from 'bcrypt';
import { SignJWT, jwtVerify } from 'jose';
import { isPrimaryAdmin, getActorUserId } from '../../../lib/auth';
import { ensurePartnerLoginUsers, findPartnerLoginUser, getLoginPartners, findUserByEmailOrUsername } from '../../../lib/partnerLogins';
import { auditContext, type AuditContext } from '../../../lib/audit/context';
import { requireDeleteReason } from '../../../lib/audit/reason';
import { withAudit, recordEvent } from '../../../lib/audit/withAudit';

// Every failed sign-in (no such account, a role that may not sign in, an inactive partner,
// a wrong password) gets this same 401, so the response does not reveal which accounts exist.
const INVALID_CREDENTIALS = 'Invalid credentials';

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

async function createAuthSession(user: {
  id: number;
  name: string;
  email: string;
  role: string;
  partnerId: number | null;
  dataOwnerId: number | null;
  partner?: { id: number; name: string } | null;
}) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET must be set in the .env file');
  }

  const dataOwnerId = user.dataOwnerId ?? user.id;
  const secret = new TextEncoder().encode(jwtSecret);
  const token = await new SignJWT({
    id: dataOwnerId,
    actorId: user.id,
    partnerId: user.partnerId,
    email: user.email,
    role: user.role,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1d')
    .sign(secret);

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

  response.cookies.set({
    ...AUTH_COOKIE,
    value: token,
    maxAge: 60 * 60 * 24,
  });

  return response;
}

// Handler functions for different actions
const handlers = {
  // Get partners handler
  async getPartners(req: NextRequest) {
    try {
      const token = req.cookies.get('auth_token')?.value;

      if (!token) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      try {
        const jwtSecret = process.env.JWT_SECRET;
        if (!jwtSecret) {
          throw new Error('JWT_SECRET must be set in the .env file');
        }

        const secret = new TextEncoder().encode(jwtSecret);
        const { payload } = await jwtVerify(token, secret);
      
        const partners = await prisma.partner.findMany({
          where: {
            createdById: payload.id,
            isActive: true,
          },
          orderBy: {
            name: 'asc',
          },
        });

        return NextResponse.json({ partners });
      } catch (error) {
        return NextResponse.json({ error: 'Invalid token' }, { status: 401 });
      }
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
      const passwordMatch = await compare(password, user?.password ?? DUMMY_PASSWORD_HASH);

      const roleAllowed = user?.role === 'admin' || user?.role === 'partner';
      // A deactivated partner's login no longer works.
      const inactivePartner = user?.role === 'partner' && !!user.partner && !user.partner.isActive;

      if (!user || !roleAllowed || inactivePartner || !passwordMatch) {
        // Awaited on every failure path alike (one INSERT), so timing does not depend on why.
        const reason = !user
          ? 'unknown-user'
          : !passwordMatch
            ? 'bad-password'
            : !roleAllowed
              ? 'role-not-allowed'
              : 'inactive-partner';
        await recordEvent(await loginAuditContext(req, 'auth.login.failed', user, false), 'auth.login.failed',
          failedLoginDetails(user, reason));
        return invalidCredentials();
      }

      await recordEvent(await loginAuditContext(req, 'auth.login', user, true), 'auth.login', {
        email: user.email,
        role: user.role,
      });

      return createAuthSession({
        ...user,
        partner: user.partner ? { id: user.partner.id, name: user.partner.name } : null,
      });
    } catch (error: any) {
      console.error('Login error:', error);
      return NextResponse.json(
        { error: 'An error occurred during login' },
        { status: 500 }
      );
    }
  },

  // Partner-specific login (select partner + password)
  async partnerLogin(req: NextRequest) {
    try {
      const body = await req.json().catch(() => null);
      const partnerId = parseInt(body?.partnerId);
      const password = body?.password;

      if (!body?.partnerId || typeof password !== 'string' || !password) {
        return NextResponse.json(
          { error: 'Partner and password are required' },
          { status: 400 }
        );
      }

      // Only active partners of the primary admin have a usable login (findPartnerLoginUser).
      const user = Number.isFinite(partnerId) ? await findPartnerLoginUser(partnerId) : null;
      const passwordMatch = await compare(password, user?.password ?? DUMMY_PASSWORD_HASH);
      if (!user || !passwordMatch) {
        await recordEvent(await loginAuditContext(req, 'auth.partner-login.failed', user, false), 'auth.partner-login.failed',
          failedLoginDetails(user, !user ? 'unknown-user' : 'bad-password'));
        return invalidCredentials();
      }

      await recordEvent(await loginAuditContext(req, 'auth.partner-login', user, true), 'auth.partner-login', {
        email: user.email,
        role: user.role,
      });

      return createAuthSession({
        ...user,
        partner: user.partner ? { id: user.partner.id, name: user.partner.name } : null,
      });
    } catch (error) {
      console.error('Partner login error:', error);
      return NextResponse.json(
        { error: 'An error occurred during login' },
        { status: 500 }
      );
    }
  },

  // Public: list partners available for login
  async getLoginPartnersList() {
    try {
      const partners = await getLoginPartners();
      return NextResponse.json({ partners });
    } catch (error) {
      console.error('Error fetching login partners:', error);
      return NextResponse.json({ error: 'Failed to load partners' }, { status: 500 });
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
      // Get the token from cookies
      const token = req.cookies.get('auth_token')?.value;

      if (!token) {
        return NextResponse.json(
          { error: 'Authentication required' },
          { status: 401 }
        );
      }

      // Get JWT secret from environment variable
      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        throw new Error('JWT_SECRET must be set in the .env file');
      }

      // Verify the token
      const secret = new TextEncoder().encode(jwtSecret);
      const { payload } = await jwtVerify(token, secret);

      const userId = Number(payload.actorId ?? payload.id);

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
        { error: 'Authentication failed' },
        { status: 401 }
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
      // until the admin sets one). Failure must not hide the list.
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
      const { name, email, password, partnerId, role = 'partner' } = body;

      if (!name || !email || !password) {
        return NextResponse.json({ error: 'Name, email, and password are required' }, { status: 400 });
      }

      if (password.length < 8) {
        return NextResponse.json({ error: 'Password must be at least 8 characters' }, { status: 400 });
      }

      if (role !== 'partner' && role !== 'admin') {
        return NextResponse.json({ error: 'Role must be partner or admin' }, { status: 400 });
      }

      const existingUser = await prisma.user.findUnique({ where: { email } });
      if (existingUser) {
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

      const hashedPassword = await hash(password, 10);
      const ctx = await auditContext(req, 'user.create');
      const newUser = await withAudit(ctx, (tx) => tx.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          role,
          partnerId: partnerId ? parseInt(partnerId) : null,
          dataOwnerId: role === 'partner' ? primaryAdminId : null,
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

      return NextResponse.json(newUser, { status: 201 });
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

      return NextResponse.json({ success: true });
    } catch (error) {
      console.error('Error deleting user:', error);
      return NextResponse.json({ error: 'Failed to delete user' }, { status: 500 });
    }
  },

  // Primary admin sets the password of another login in their organization
  async setUserPassword(req: NextRequest) {
    try {
      if (!(await isPrimaryAdmin(req))) {
        return NextResponse.json({ error: 'Only the primary admin can set passwords' }, { status: 403 });
      }

      const primaryAdminId = await getActorUserId(req);
      if (!primaryAdminId) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const body = await req.json().catch(() => null);
      const userId = parseInt(body?.userId);
      const newPassword = body?.newPassword;

      if (!userId || typeof newPassword !== 'string' || !newPassword) {
        return NextResponse.json({ error: 'User and new password are required' }, { status: 400 });
      }

      if (newPassword.length < 8) {
        return NextResponse.json({ error: 'New password must be at least 8 characters' }, { status: 400 });
      }

      const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, dataOwnerId: true } });
      if (!target) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 });
      }

      // Same organization rule as delete-user; the admin's own password goes through change-password.
      if (target.id === primaryAdminId || target.dataOwnerId !== primaryAdminId) {
        return NextResponse.json({ error: 'You can only set passwords for users in your organization' }, { status: 403 });
      }

      const hashedPassword = await hash(newPassword, 10);
      const ctx = await auditContext(req, 'user.set-password');
      await withAudit(ctx, (tx) => tx.user.update({ where: { id: target.id }, data: { password: hashedPassword } }));

      return NextResponse.json({ success: true });
    } catch (error) {
      console.error('Error setting user password:', error);
      return NextResponse.json({ error: 'Failed to set password' }, { status: 500 });
    }
  },

  // Change the logged-in user's own password
  async changePassword(req: NextRequest) {
    try {
      const actorId = await getActorUserId(req);
      if (!actorId) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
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
      await withAudit(ctx, (tx) => tx.user.update({
        where: { id: actorId },
        data: { password: hashedPassword },
      }));

      return NextResponse.json({ success: true });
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
      case 'partner-login':
        return handlers.partnerLogin(req);
      case 'logout':
        return handlers.logout(req);
      case 'create-user':
        return handlers.createUser(req);
      case 'delete-user':
        return handlers.deleteUser(req);
      case 'set-user-password':
        return handlers.setUserPassword(req);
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
      case 'list-users':
        return await handlers.listUsers(req);
      case 'login-partners':
        return await handlers.getLoginPartnersList();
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


