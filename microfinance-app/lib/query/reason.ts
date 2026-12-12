/**
 * Query-string fragment carrying the reason for a delete: `&reason=<percent-encoded>`. Deletes of
 * money records (loan, repayment, contribution, auction, chit fund, member, partner, user) are
 * refused (400) without a reason of at least 5 characters; the server stores it in the audit log
 * (lib/audit/context.ts resolveReason, lib/audit/reason.ts requireDeleteReason).
 */
export function withReason(reason: string): string {
  return `&reason=${encodeURIComponent(reason.trim())}`;
}
