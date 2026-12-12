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

/** Shortest reason accepted when changing a money field (amount, document charge, a date that moves ledger entries). */
export const EDIT_REASON_MIN = DELETE_REASON_MIN;

export const editReasonRequiredMessage = (what = 'this amount') =>
  `Please enter a reason for changing ${what} (at least ${EDIT_REASON_MIN} characters).`;

/**
 * Money-field edits must say why (ledger plan decision D4): a changed loan amount, document charge
 * or disbursement date, a changed contribution or auction amount or date, and a loan top-up. Same
 * source as delete reasons (`x-audit-reason` header or `?reason=`, see resolveReason). Returns a 400
 * response when the reason is missing or too short, otherwise null. Call it once the request is
 * known to change a money field, before any write. Edits of other fields need no reason.
 */
export function requireEditReason(ctx: Pick<AuditContext, 'reason'>, what?: string): NextResponse | null {
  const reason = ctx.reason?.trim() ?? '';
  if (reason.length >= EDIT_REASON_MIN) return null;
  return NextResponse.json({ error: editReasonRequiredMessage(what) }, { status: 400 });
}
