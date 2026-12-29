/**
 * Login accounts (the /users page, primary admin only).
 *
 *   const { data } = useUsers(enabled);       // GET /api/user?action=list-users
 *   await userWrites.create(body);            // POST /api/user?action=create-user
 *   await userWrites.remove(userId, reason);  // POST /api/user?action=delete-user&reason=…
 *   await userWrites.changeEmail(userId, email);        // POST /api/user?action=change-email
 *   await userWrites.passwordLink(userId, 'copy');      // POST /api/user?action=password-link
 *
 * The writes are plain fetch calls with exactly the headers and bodies the page always
 * sent (credentials are involved: nothing is added). The server enforces who may call them.
 */
import useSWR from 'swr';
import { ApiError } from './fetcher';
import { withReason } from './reason';
import { invalidate } from './invalidate';
import { queryKeys, registerEndpoint, type QueryKey } from './keys';
import { PARTNERS } from './dashboard';

export const USERS = 'users';

registerEndpoint(USERS, (action) => `/user?action=${action === 'list' ? 'list-users' : action}`);

export interface UserPartner {
  id: number;
  name: string;
}

export interface AppUser {
  id: number;
  name: string;
  email: string;
  role: string;
  partnerId?: number | null;
  dataOwnerId?: number | null;
  /** New address waiting for the partner to confirm it. */
  pendingEmail?: string | null;
  /** When `email` was confirmed; null for a made-up or unconfirmed address. */
  emailVerifiedAt?: string | null;
  createdAt?: string;
  partner?: UserPartner | null;
}

/** Create-user body, in the key order the page has always sent. */
export interface CreateUserBody {
  name: string;
  email: string;
  partnerId: number | null;
  role: string;
}

export const userKeys = {
  list: (): QueryKey => queryKeys.list(USERS),
  partners: (): QueryKey => queryKeys.list(PARTNERS),
};

export function useUsers(enabled: boolean) {
  return useSWR<{ users: AppUser[] }>(enabled ? userKeys.list() : null);
}

/** GET /api/partners (id, name, …) for the "Linked partner" choice. */
export function usePartnerOptions(enabled: boolean) {
  return useSWR<{ partners: UserPartner[] }>(enabled ? userKeys.partners() : null);
}

async function post<T>(action: string, body: unknown, fallback: string): Promise<T> {
  const response = await fetch(`/api/user?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && typeof data.error === 'string' && data.error ? data.error : fallback;
    throw new ApiError(message, response.status, data);
  }
  return data as T;
}

export const userWrites = {
  create: (body: CreateUserBody) => post<AppUser & { verificationSent: boolean }>('create-user', body, 'Failed to create user'),
  /** `reason` (required, 5+ characters) is sent as `&reason=` and kept in the audit log. */
  remove: (userId: number, reason: string) =>
    post<{ success: boolean }>(`delete-user${withReason(reason)}`, { userId }, 'Failed to delete user'),
  /** Sets the address (used once the partner confirms it) and mails the verification link. */
  changeEmail: (userId: number, email: string) =>
    post<{ email: string; verified: boolean; verificationSent: boolean }>('change-email', { userId, email }, 'Failed to change the email'),
  /** A link for the partner to choose a password: mailed, or returned as `url` to share. */
  passwordLink: (userId: number, delivery: 'email' | 'copy') =>
    post<{ expiresInHours: number; url?: string; email?: string }>('password-link', { userId, delivery }, 'Failed to create the password link'),
};

/** After a create or delete: the account list and the partner list (which partners have a login). */
export function invalidateUsers(): Promise<void> {
  return invalidate([USERS, 'list'], [PARTNERS, 'list']);
}
