/**
 * How one ledger entry moves the running balances.
 *
 * The rules are those of app/api/recalculate-balances (the reference replay the stored running
 * balances come from; recalculateBalancesAfterDeletion in lib/balanceCalculator.ts uses the same
 * ones). They are linear in `amount`, so an entry with the negated amount (a reversal) exactly
 * cancels the original's effect on the total and on every partner.
 *
 * Which partner's balance a row stores ("stored partner"): to_partner_id when set, else
 * from_partner_id, else none (the row then stores 0). The stored value is that partner's running
 * balance after the row, whether or not the row itself moved that partner.
 */

export interface LedgerRow {
  type: string;
  amount: number;
  from_partner_id: number | null;
  to_partner_id: number | null;
}

export interface LedgerEffect {
  /** Change to the all-partner running total. */
  total: number;
  /** Change per partner id. */
  partners: Map<number, number>;
}

/** Money in: the total and to_partner_id go up by `amount`. */
const INFLOW_TYPES = ['collection', 'CHIT_CONTRIBUTION', 'LOAN_REPAYMENT', 'DOCUMENT_CHARGE', 'balance_adjustment'] as const;
/** Money out: the total and from_partner_id go down by `amount`. */
const OUTFLOW_TYPES = ['expense', 'LOAN_DISBURSEMENT', 'AUCTION_PAYOUT'] as const;
/** Between partners: from_partner_id down, to_partner_id up, the total unchanged. */
const TRANSFER_TYPES = ['transfer', 'PARTNER_TO_PARTNER'] as const;

/**
 * Entry types the ledger helpers post. Other types (legacy 'loan_given' / 'loan_repaid', unknown
 * values) are treated differently by the different balance code paths, so they are refused.
 */
export const LEDGER_TYPES: ReadonlySet<string> = new Set<string>([
  ...INFLOW_TYPES, ...OUTFLOW_TYPES, ...TRANSFER_TYPES, 'RECORD_AMOUNT',
]);

/** The partner whose running balance a row stores: to_partner_id, else from_partner_id, else null. */
export function storedPartnerId(row: Pick<LedgerRow, 'from_partner_id' | 'to_partner_id'>): number | null {
  return row.to_partner_id || row.from_partner_id || null;
}

/** The change one entry makes to the total and to each partner (same rules as the reference replay). */
export function ledgerEffect(row: LedgerRow): LedgerEffect {
  const partners = new Map<number, number>();
  const { amount, from_partner_id: from, to_partner_id: to } = row;
  if ((INFLOW_TYPES as readonly string[]).includes(row.type)) {
    if (to) partners.set(to, amount);
    return { total: amount, partners };
  }
  if ((OUTFLOW_TYPES as readonly string[]).includes(row.type)) {
    if (from) partners.set(from, -amount);
    return { total: -amount, partners };
  }
  if ((TRANSFER_TYPES as readonly string[]).includes(row.type)) {
    if (from) partners.set(from, -amount);
    if (to) partners.set(to, amount);
    return { total: 0, partners };
  }
  if (row.type === 'RECORD_AMOUNT') {
    if (to) {
      partners.set(to, amount);
      return { total: amount, partners };
    }
    if (from) {
      partners.set(from, -amount);
      return { total: -amount, partners };
    }
  }
  return { total: 0, partners };
}
