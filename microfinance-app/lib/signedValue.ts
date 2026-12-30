import { createHmac, timingSafeEqual } from 'crypto';

/** The app secret (JWT_SECRET). */
export function appSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET must be set in the .env file');
  return secret;
}

export const hmac = (purpose: string, value: string): string =>
  createHmac('sha256', appSecret()).update(`${purpose}:${value}`).digest('base64url');

/** `value` with a signature that only holds for `purpose`. Not secret: the value stays readable. */
export const signValue = (purpose: string, value: string): string => `${value}.${hmac(purpose, value)}`;

/** The value of a signed string, or null when it was not signed for `purpose`. */
export function readSigned(purpose: string, signed: string | undefined): string | null {
  const dot = signed?.lastIndexOf('.') ?? -1;
  if (!signed || dot < 1) return null;
  const value = signed.slice(0, dot);
  const given = Buffer.from(signed.slice(dot + 1));
  const expected = Buffer.from(hmac(purpose, value));
  return given.length === expected.length && timingSafeEqual(given, expected) ? value : null;
}
