import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

/**
 * Pauses sign-in to an account after repeated wrong passwords, whatever address they come from
 * (middleware.ts limits each address). After FREE_ATTEMPTS wrong passwords in a row the account
 * is paused for a minute, then for twice as long after each further one, up to MAX_PAUSE_MS.
 * Attempts made during a pause are refused without counting, so a pause always ends by itself.
 *
 * A browser that has signed in to the account before carries a signed cookie and is counted on
 * its own, so somebody typing wrong passwords elsewhere cannot keep the real user out. The cookie
 * is not a session: it only decides which count applies.
 *
 * Kept in memory, per server instance, like the limits in middleware.ts.
 */
const MINUTE = 60_000;
export const FREE_ATTEMPTS = 5;
export const MAX_PAUSE_MS = 15 * MINUTE;
const FORGET_MS = 60 * MINUTE; // after this long without an attempt, start again
const PRUNE_SIZE = 1000;

export const DEVICE_COOKIE = 'known_device';

interface Attempts {
  failures: number;
  pausedUntil: number;
  last: number;
}

const store = globalThis as unknown as { __loginAttempts?: Map<string, Attempts> };
const attempts = (store.__loginAttempts ??= new Map());

/**
 * Counts an attempt before its password is checked (so simultaneous attempts cannot slip past
 * the limit) and says whether it may go on. Call clearAttempts when the password was right.
 */
export function beginAttempt(key: string, now = Date.now()): boolean {
  if (attempts.size >= PRUNE_SIZE) {
    for (const [k, entry] of attempts) if (now - entry.last > FORGET_MS) attempts.delete(k);
  }
  const previous = attempts.get(key);
  if (previous && now < previous.pausedUntil) return false;
  const failures = previous && now - previous.last <= FORGET_MS ? previous.failures + 1 : 1;
  const pause = failures < FREE_ATTEMPTS ? 0 : Math.min(MINUTE * 2 ** (failures - FREE_ATTEMPTS), MAX_PAUSE_MS);
  attempts.set(key, { failures, pausedUntil: now + pause, last: now });
  return true;
}

export function clearAttempts(key: string): void {
  attempts.delete(key);
}

/** The count shared by every browser that has not signed in to the account before. */
export const accountKey = (userId: number): string => `account:${userId}`;

function sign(value: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET must be set in the .env file');
  return createHmac('sha256', secret).update(`known-device:${value}`).digest('base64url');
}

/** Cookie value that marks a browser as known for the account. */
export function createDevice(userId: number): string {
  const value = `${userId}.${randomUUID()}`;
  return `${value}.${sign(value)}`;
}

/** Which count an attempt on `userId` belongs to, given the browser's device cookie. */
export function attemptKey(userId: number, device: string | undefined): string {
  const [id, deviceId, signature] = device?.split('.') ?? [];
  if (id === String(userId) && deviceId && signature) {
    const expected = Buffer.from(sign(`${id}.${deviceId}`));
    const given = Buffer.from(signature);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return `device:${id}.${deviceId}`;
  }
  return accountKey(userId);
}
