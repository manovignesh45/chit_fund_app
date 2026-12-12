/**
 * Read-side helpers for ledger correction entries (lib/ledger posts them):
 *   - REVERSAL: same type and partners as the original, NEGATIVE amount, reversesId → original.
 *   - ADJUSTMENT: the signed difference of a corrected money field, same type as the original.
 *   - TOPUP: more money given on a loan later (a LOAN_DISBURSEMENT on its own date).
 * Such rows carry their sign: per-type totals must add them as they are (a reversal nets its
 * original to zero), never as a fresh inflow or outflow. Pure: no Prisma, no React.
 */

export const ENTRY_KIND_LABELS = { REVERSAL: 'Reversal', ADJUSTMENT: 'Adjustment', TOPUP: 'Top-up' } as const;
export type EntryKindValue = keyof typeof ENTRY_KIND_LABELS;

export interface LedgerAmountRow {
  amount: number | null | undefined;
  entryKind?: string | null;
  reversesId?: number | null;
}

export function isEntryKind(value: unknown): value is EntryKindValue {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ENTRY_KIND_LABELS, value);
}

/** "Reversal" / "Adjustment" / "Top-up", or null for a normal entry. */
export function entryKindLabel(kind: string | null | undefined): string | null {
  return isEntryKind(kind) ? ENTRY_KIND_LABELS[kind] : null;
}

/** True for a reversal, adjustment or top-up (rows whose amount is signed). */
export function isCorrectionEntry(row: Pick<LedgerAmountRow, 'entryKind' | 'reversesId'>): boolean {
  return isEntryKind(row.entryKind) || (row.reversesId !== null && row.reversesId !== undefined);
}

/**
 * The amount a row adds to its type's total in the transaction summaries. Correction entries
 * keep their sign, so a reversal (or a downward adjustment) reduces its type's total. Other rows
 * keep the summaries' old rule (absolute value), which older entries rely on.
 */
export function summaryAmount(row: LedgerAmountRow): number {
  const amount = typeof row.amount === 'number' && Number.isFinite(row.amount) ? row.amount : 0;
  return isCorrectionEntry(row) ? amount : Math.abs(amount);
}

/** "LOAN_DISBURSEMENT" → "Loan disbursement". */
export function ledgerTypeLabel(type: string | null | undefined): string {
  const text = String(type ?? '').toLowerCase().replace(/_/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : 'Entry';
}

/** `hideReversed` query value: "1" / "true" hide both entries of every reversal pair. */
export function parseHideReversed(value: string | null | undefined): boolean {
  return value === '1' || value === 'true';
}

/**
 * Prisma `where` fragment that leaves out both entries of every reversal pair: the reversal
 * (reversesId set) and the original it cancels (has a reversedBy). Adjustments and top-ups stay.
 */
export function withoutReversedPairs(): { reversesId: null; reversedBy: { is: null } } {
  return { reversesId: null, reversedBy: { is: null } };
}
