import { NextResponse } from 'next/server';
import type { AuditContext } from './context';

/** Shortest reason accepted when deleting a money record (after trimming). */
export const DELETE_REASON_MIN = 5;

export const DELETE_REASON_REQUIRED_MESSAGE =
  `Please enter a reason for deleting this record (at least ${DELETE_REASON_MIN} characters).`;

/**
 * Deletes of money records (loan, repayment, contribution, auction, chit fund, member, partner,
 * user) must say why. The reason comes from the audit context (`x-audit-reason` header or
 * `?reason=` query parameter, see resolveReason). Returns a 400 response to send back when the
 * reason is missing or too short, otherwise null. Call it after auth and before any write.
 */
export function requireDeleteReason(ctx: Pick<AuditContext, 'reason'>): NextResponse | null {
  const reason = ctx.reason?.trim() ?? '';
  if (reason.length >= DELETE_REASON_MIN) return null;
  return NextResponse.json({ error: DELETE_REASON_REQUIRED_MESSAGE }, { status: 400 });
}
