import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import type { Prisma } from '@prisma/client';
import prisma from './prisma';
import { appSecret, hmac, readSigned, signValue } from './signedValue';

/**
 * Two-step login: after the password, a 6-digit code from an authenticator app (TOTP, RFC 6238:
 * SHA-1, 30 seconds) or one of ten single-use backup codes. The superadmin turns it on in Settings
 * (app/api/user) and it is only turned off on the server (scripts/superadmin.ts), so a stolen
 * session cannot remove it.
 *
 * The secret is encrypted and the backup codes are hashed, both with keys made from JWT_SECRET:
 * after changing JWT_SECRET, two-step login must be turned off on the server and set up again.
 */
type Db = Prisma.TransactionClient;

const STEP_SECONDS = 30;
const BACKUP_CODE_COUNT = 10;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BACKUP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

export const CHALLENGE_COOKIE = 'login_challenge';
export const CHALLENGE_SECONDS = 5 * 60;
export const TRUSTED_COOKIE = 'trusted_device';
export const TRUSTED_DAYS = 30;

// ---- codes ----

export function base32(bytes: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

export function totp(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The time step a code belongs to: now, or one step either side for clock drift. Null when wrong. */
export function matchTotp(secret: Buffer, code: string, now = Date.now()): number | null {
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  for (const step of [current, current - 1, current + 1]) {
    if (timingSafeEqual(Buffer.from(totp(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

// ---- storage ----

const encryptionKey = () => Buffer.from(hkdfSync('sha256', appSecret(), '', 'two-step-secret', 32));

export function encryptSecret(secret: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decryptSecret(stored: string): Buffer {
  const raw = Buffer.from(stored, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
}

const hashBackupCode = (userId: number, code: string) => hmac('backup-code', `${userId}:${code}`);

/** Starts a setup (replacing an unfinished one). Null when two-step login is already on. */
export async function startTwoStep(userId: number, account: string): Promise<{ secret: string; uri: string } | null> {
  const secret = randomBytes(20);
  const data = { secret: encryptSecret(secret), lastStep: 0, backupCodes: [], createdAt: new Date() };
  const replaced = await prisma.twoStep.updateMany({ where: { userId, enabledAt: null }, data });
  if (!replaced.count) {
    if (await prisma.twoStep.findUnique({ where: { userId }, select: { userId: true } })) return null;
    await prisma.twoStep.create({ data: { userId, ...data } });
  }
  const key = base32(secret);
  const label = `AM Fincorp:${account}`;
  return { secret: key, uri: `otpauth://totp/${encodeURIComponent(label)}?secret=${key}&issuer=${encodeURIComponent('AM Fincorp')}` };
}

/** Finishes a setup with the first code. Returns the backup codes (shown once), or null. */
export async function enableTwoStep(userId: number, input: string, db: Db): Promise<string[] | null> {
  const row = await db.twoStep.findUnique({ where: { userId } });
  const code = input.replace(/\s/g, '');
  if (!row || row.enabledAt || !/^\d{6}$/.test(code)) return null;
  const step = matchTotp(decryptSecret(row.secret), code);
  if (step === null) return null;
  const codes = Array.from({ length: BACKUP_CODE_COUNT }, () =>
    Array.from({ length: 10 }, () => BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)]).join(''));
  const done = await db.twoStep.updateMany({
    where: { userId, enabledAt: null, secret: row.secret },
    data: { enabledAt: new Date(), lastStep: step, backupCodes: codes.map((c) => hashBackupCode(userId, c)) },
  });
  return done.count ? codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`) : null;
}

/**
 * Checks a code at sign-in and uses it up, so nobody can enter it again: an authenticator code
 * must be newer than the last one used, a backup code is removed.
 */
export async function redeemTwoStepCode(userId: number, input: string): Promise<'app' | 'backup' | null> {
  const code = input.replace(/[\s-]/g, '').toUpperCase();
  const row = await prisma.twoStep.findUnique({ where: { userId } });
  if (!row?.enabledAt) return null;
  if (/^\d{6}$/.test(code)) {
    const step = matchTotp(decryptSecret(row.secret), code);
    if (step === null) return null;
    const used = await prisma.twoStep.updateMany({ where: { userId, lastStep: { lt: step } }, data: { lastStep: step } });
    return used.count ? 'app' : null;
  }
  if (code.length !== 10) return null;
  const hash = hashBackupCode(userId, code);
  const used = await prisma.$executeRaw`UPDATE "TwoStep" SET "backupCodes" = array_remove("backupCodes", ${hash}) WHERE "userId" = ${userId} AND ${hash} = ANY("backupCodes")`;
  return used ? 'backup' : null;
}

// ---- cookies ----
// Neither is a session. Both stop working when the login is signed out everywhere (sessionVersion:
// password reset) or two-step login is set up again (enabledAt).

interface Login { id: number; sessionVersion: number }

const cookieValue = (user: Login, enabledAt: Date, seconds: number) =>
  `${user.id}.${user.sessionVersion}.${enabledAt.getTime()}.${Date.now() + seconds * 1000}`;

function readCookie(purpose: string, cookie: string | undefined) {
  const parts = readSigned(purpose, cookie)?.split('.').map(Number);
  if (!parts || parts.length !== 4 || !(parts[3] > Date.now())) return null;
  return { userId: parts[0], sessionVersion: parts[1], enabledAt: parts[2] };
}

const isFor = (read: ReturnType<typeof readCookie>, user: Login, enabledAt: Date) =>
  !!read && read.userId === user.id && read.sessionVersion === user.sessionVersion && read.enabledAt === enabledAt.getTime();

/** Given after the right password: allows entering a code for the next few minutes. */
export const createChallenge = (user: Login, enabledAt: Date) => signValue('login-challenge', cookieValue(user, enabledAt, CHALLENGE_SECONDS));
export const challengeUserId = (cookie: string | undefined): number | null => readCookie('login-challenge', cookie)?.userId ?? null;
export const isChallengeFor = (cookie: string | undefined, user: Login, enabledAt: Date) => isFor(readCookie('login-challenge', cookie), user, enabledAt);

/** Marks a browser that entered a code: it is not asked again for TRUSTED_DAYS. */
export const createTrustedDevice = (user: Login, enabledAt: Date) => signValue('trusted-device', cookieValue(user, enabledAt, TRUSTED_DAYS * 86400));
export const isTrustedDevice = (cookie: string | undefined, user: Login, enabledAt: Date) => isFor(readCookie('trusted-device', cookie), user, enabledAt);
