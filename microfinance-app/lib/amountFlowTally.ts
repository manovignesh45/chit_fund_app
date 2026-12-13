/**
 * Amount flow tally: checks the cash identity
 *
 *   Invested (net) + Cash inflow  =  Cash outflow + Total balance
 *
 * by putting the business records (contributions, repayments, auction payouts, loans) next
 * to the cash ledger (Transaction rows), category by category. Pure: the dashboard route
 * runs the queries and passes the sums in, so this can be unit-tested without a database.
 *
 * Business rule: a loan's document charge is kept back from the loan. The borrower gets
 * `amount − documentCharge` in hand, never pays the charge separately and still owes the full
 * amount. The ledger records this gross: a LOAN_DISBURSEMENT of the full loan amount (out)
 * plus a DOCUMENT_CHARGE of the charge (in), which nets to the cash actually given. The records
 * side mirrors that: Σ loan.amount on the disbursement row, Σ loan.documentCharge on the
 * document-charge row, so a loan recorded this way shows no gap on either row.
 *
 * Each row's `difference` is its effect on the balance: (ledger − records) for money in,
 * (records − ledger) for money out. The rows' differences therefore add up to
 * `ledgerComputedBalance − recordsExpectedBalance`; positive means the ledger holds more
 * cash than the records explain.
 */
import { loanCashGiven } from './centralizedFinancialCalculations';
import { matchDocumentChargesToLoans } from './documentChargeMatch';

export type TallyDirection = 'in' | 'out';

export interface TallyRow {
  key: string;
  label: string;
  direction: TallyDirection;
  records: number;
  ledger: number;
  difference: number;
}

export interface TallyLoanInput {
  id: number;
  borrower: string;
  amount: number;
  documentCharge: number;
  /** Disbursement transaction date (for matching its document-charge entry); null without one. */
  disbursementTransactionDate: Date | string | null;
  /** Disbursement transaction createdAt and from_partner_id: link it to its document-charge entry. */
  disbursementCreatedAt?: Date | string | null;
  disbursementPartnerId?: number | null;
  /** Amount of the loan's linked disbursement transaction; null when it has none. */
  ledgerDisbursed: number | null;
  /** Id of that transaction (Loan.transactionId), so it is not counted twice with `loanEntries`. */
  disbursementTransactionId?: number | null;
}

/**
 * A LOAN_DISBURSEMENT ledger entry, for the per-loan detail: the original (Loan.transactionId),
 * top-ups, adjustments and reversals, linked to their loan by Transaction.loanId.
 */
export interface TallyLoanEntry {
  id: number;
  amount: number;
  loanId?: number | null;
  /** Set on a reversal: the entry it cancels. */
  reversesId?: number | null;
  entryKind?: string | null;
}

export interface TallyDocumentChargeInput {
  id: number;
  amount: number;
  date: Date | string;
  note: string | null;
  createdAt?: Date | string | null;
  /** to_partner_id */
  partnerId?: number | null;
  /** Transaction.loanId: linked entries count for that loan without the matcher. */
  loanId?: number | null;
  /** Set on a reversal: the entry it cancels (the pair goes with the original). */
  reversesId?: number | null;
  entryKind?: string | null;
}

export interface TallyLoanDetail {
  id: number;
  borrower: string;
  amount: number;
  documentCharge: number;
  /** amount − documentCharge: the cash the borrower got (gross disbursement − charge kept back). */
  cashGiven: number;
  /** Σ the loan's LOAN_DISBURSEMENT entries (original, top-ups, adjustments, reversals); null with none. */
  ledgerDisbursed: number | null;
  /** Σ the loan's DOCUMENT_CHARGE entries (linked by loanId, else the one matched); null with none. */
  ledgerDocumentCharge: number | null;
  documentChargeTransactionId: number | null;
  /** Some of them are reversals, adjustments or top-ups. */
  hasCorrections: boolean;
  /**
   * This loan's effect on the balance difference: cashGiven − ledgerDisbursed + ledgerDocumentCharge.
   * Zero for a loan recorded gross (disbursed = amount, document-charge entry = charge).
   */
  difference: number;
}

export interface TallyUnmatchedDocumentCharge {
  id: number;
  amount: number;
  date: string;
  note: string | null;
}

export interface AmountFlowTallyInput {
  /** Net RECORD_AMOUNT (credits to a partner − debits from a partner). */
  investedNet: number;
  records: {
    contributions: number;
    repayments: number;
    auctionPayouts: number;
    /** Σ loan.amount: the gross disbursements (the ledger's LOAN_DISBURSEMENT side). */
    loanAmounts: number;
    /** Σ loan.documentCharge: the charges kept back (the ledger's DOCUMENT_CHARGE side). */
    documentCharges: number;
  };
  /** Σ Transaction.amount per type (RECORD_AMOUNT excluded; it comes in as investedNet). */
  ledgerByType: Record<string, number>;
  /** The Total balance the dashboard's Partner-wise balance panel shows. */
  ledgerBalance: number;
  /** The running totalBalance stored on the latest transaction (null with no transactions). */
  runningBalance?: number | null;
  loans?: TallyLoanInput[];
  /**
   * The owner's LOAN_DISBURSEMENT entries (id, amount, loanId, reversesId). When given, a loan's
   * ledger disbursement is the sum of its linked entries; without it, `ledgerDisbursed` as passed.
   */
  loanEntries?: TallyLoanEntry[];
  /** The owner's DOCUMENT_CHARGE entries (all of them: linked and unlinked). */
  documentCharges?: TallyDocumentChargeInput[];
}

export interface AmountFlowTally {
  rows: TallyRow[];
  moneyIn: { records: number; ledger: number };
  moneyOut: { records: number; ledger: number };
  /** Σ in − Σ out over the records column. */
  recordsExpectedBalance: number;
  /** The panel's Total balance. */
  ledgerBalance: number;
  /** Σ in − Σ out over the ledger column; equals ledgerBalance when the ledger is consistent. */
  ledgerComputedBalance: number;
  /** ledgerBalance − recordsExpectedBalance. */
  difference: number;
  /** |difference| < 1. */
  tallied: boolean;
  /** ledgerComputedBalance − ledgerBalance (non-zero: entries the per-type sums and the panel see differently). */
  ledgerComputedDifference: number;
  /** Latest stored running totalBalance. */
  runningBalance: number | null;
  /** runningBalance − ledgerBalance; non-zero means the stored running balances are stale. */
  runningBalanceDifference: number | null;
  loanDetails: TallyLoanDetail[];
  unmatchedDocumentCharges: TallyUnmatchedDocumentCharge[];
}

/**
 * How each transaction type moves the total balance (same as lib/balanceCalculator.ts
 * calculateTransactionBalance). Transfers and unknown types do not move it.
 */
export const LEDGER_TYPE_EFFECT: Readonly<Record<string, 1 | -1 | 0>> = {
  CHIT_CONTRIBUTION: 1,
  LOAN_REPAYMENT: 1,
  loan_repaid: 1,
  DOCUMENT_CHARGE: 1,
  collection: 1,
  balance_adjustment: 1,
  AUCTION_PAYOUT: -1,
  LOAN_DISBURSEMENT: -1,
  loan_given: -1,
  expense: -1,
  transfer: 0,
  PARTNER_TO_PARTNER: 0,
};

/** Types with their own row; everything else that moves the balance is an "other" row. */
const CATEGORY_TYPES = new Set(['CHIT_CONTRIBUTION', 'LOAN_REPAYMENT', 'loan_repaid', 'AUCTION_PAYOUT', 'LOAN_DISBURSEMENT', 'loan_given', 'DOCUMENT_CHARGE', 'RECORD_AMOUNT']);

const OTHER_LABELS: Readonly<Record<string, string>> = {
  collection: 'Collections (manual entries)',
  expense: 'Expenses',
  balance_adjustment: 'Balance adjustments',
};

const round2 = (n: number) => Math.round(n * 100) / 100;

function row(key: string, label: string, direction: TallyDirection, records: number, ledger: number): TallyRow {
  const r = round2(records);
  const l = round2(ledger);
  return { key, label, direction, records: r, ledger: l, difference: round2(direction === 'in' ? l - r : r - l) };
}

/**
 * Pair each DOCUMENT_CHARGE entry with its loan. There is no foreign key; the rule (shared with
 * loan deletion) is in lib/documentChargeMatch.ts: linked to the disbursement by date, amount,
 * partner and createdAt, with the note's borrower name as the fallback. Loans whose entry cannot
 * be told apart from another loan's are left unmatched (they show as a missing charge).
 */
export function matchDocumentCharges(
  loans: TallyLoanInput[],
  charges: TallyDocumentChargeInput[]
): { byLoan: Map<number, TallyDocumentChargeInput>; unmatched: TallyDocumentChargeInput[] } {
  const { byLoan, unmatched } = matchDocumentChargesToLoans(
    loans.map((loan) => ({
      id: loan.id,
      documentCharge: loan.documentCharge,
      borrowerName: loan.borrower,
      disbursement: loan.disbursementTransactionDate
        ? { date: loan.disbursementTransactionDate, createdAt: loan.disbursementCreatedAt ?? null, partnerId: loan.disbursementPartnerId ?? null }
        : null,
    })),
    charges
  );
  return { byLoan, unmatched };
}

export interface LinkedLoanEntries {
  /** Loan id → Σ its LOAN_DISBURSEMENT entries and the ids counted. */
  disbursed: Map<number, { amount: number | null; ids: number[]; corrections: boolean }>;
  /** Loan id → Σ its linked DOCUMENT_CHARGE entries (reversal pairs included) and the ids. */
  documentCharges: Map<number, { amount: number; ids: number[]; firstId: number; corrections: boolean }>;
  /** DOCUMENT_CHARGE entries linked to no loan, minus reversals and reversed originals (for the matcher). */
  unlinkedCharges: TallyDocumentChargeInput[];
}

const isCorrection = (e: { reversesId?: number | null; entryKind?: string | null }) =>
  (e.reversesId !== null && e.reversesId !== undefined) || !!e.entryKind;

/**
 * Group ledger entries by loan. Disbursed = Σ every LOAN_DISBURSEMENT entry linked by loanId,
 * plus the loan's original entry (Loan.transactionId) when it is not linked, plus the reversals
 * of any of those; a loan with none falls back to `ledgerDisbursed`. Document charges linked by
 * loanId (and the reversals of linked ones, either way round) are summed per loan; the rest go to
 * the matcher, minus reversals and reversed originals (a pair nets to zero and belongs to no loan).
 */
export function linkLoanEntries(
  loans: TallyLoanInput[],
  loanEntries: TallyLoanEntry[] | undefined,
  charges: TallyDocumentChargeInput[]
): LinkedLoanEntries {
  const loanIds = new Set(loans.map((l) => l.id));
  const disbursed = new Map<number, { amount: number | null; ids: number[]; corrections: boolean }>();

  for (const loan of loans) {
    if (!loanEntries) {
      disbursed.set(loan.id, { amount: loan.ledgerDisbursed, ids: loan.disbursementTransactionId ? [loan.disbursementTransactionId] : [], corrections: false });
      continue;
    }
    const picked = new Map<number, TallyLoanEntry>();
    for (const e of loanEntries) if (e.loanId === loan.id) picked.set(e.id, e);
    const originalId = loan.disbursementTransactionId ?? null;
    const original = originalId !== null ? loanEntries.find((e) => e.id === originalId) : undefined;
    if (original) picked.set(original.id, original);
    // Reversals of a picked entry belong to the loan even when they carry no link.
    for (const e of loanEntries) if (e.reversesId != null && picked.has(e.reversesId)) picked.set(e.id, e);
    const entries = [...picked.values()];
    // The original entry is not in the list (another type, or not passed): add the amount given.
    const fallback = (originalId !== null && !original) || (originalId === null && entries.length === 0) ? loan.ledgerDisbursed : null;
    if (!entries.length && fallback === null) {
      disbursed.set(loan.id, { amount: null, ids: [], corrections: false });
      continue;
    }
    disbursed.set(loan.id, {
      amount: entries.reduce((sum, e) => sum + (e.amount || 0), 0) + (fallback ?? 0),
      ids: [...entries.map((e) => e.id), ...(fallback !== null && originalId !== null ? [originalId] : [])].sort((a, b) => a - b),
      corrections: entries.some(isCorrection),
    });
  }

  // Document charges: an entry's loan is its loanId (when that loan is in the list); a reversal and
  // its original share the loan of whichever of the two is linked.
  const owner = new Map<number, number | null>();
  for (const c of charges) owner.set(c.id, c.loanId != null && loanIds.has(c.loanId) ? c.loanId : null);
  for (const c of charges) {
    if (c.reversesId == null || !owner.has(c.reversesId)) continue;
    const mine = owner.get(c.id) ?? null;
    const theirs = owner.get(c.reversesId) ?? null;
    if (mine === null && theirs !== null) owner.set(c.id, theirs);
    else if (theirs === null && mine !== null) owner.set(c.reversesId, mine);
  }
  const documentCharges = new Map<number, { amount: number; ids: number[]; firstId: number; corrections: boolean }>();
  const unlinked: TallyDocumentChargeInput[] = [];
  for (const c of charges) {
    const loanId = owner.get(c.id) ?? null;
    if (loanId === null) {
      unlinked.push(c);
      continue;
    }
    const acc = documentCharges.get(loanId) ?? { amount: 0, ids: [], firstId: c.id, corrections: false };
    acc.amount += c.amount || 0;
    acc.ids.push(c.id);
    if (isCorrection(c)) acc.corrections = true;
    documentCharges.set(loanId, acc);
  }
  // The entry to show: the earliest original (not a correction), else the earliest entry.
  for (const acc of documentCharges.values()) {
    const originals = charges.filter((c) => acc.ids.includes(c.id) && !isCorrection(c)).map((c) => c.id);
    acc.firstId = originals.length ? Math.min(...originals) : Math.min(...acc.ids);
    acc.ids.sort((a, b) => a - b);
  }

  // Reversals and reversed originals never go to the matcher: a pair nets to zero and belongs
  // to no loan (the same rule as lib/documentChargeMatch's candidates on deletion).
  const reversedIds = new Set(charges.filter((c) => c.reversesId != null).map((c) => c.reversesId as number));
  return {
    disbursed,
    documentCharges,
    unlinkedCharges: unlinked.filter((c) => c.reversesId == null && !reversedIds.has(c.id)),
  };
}

export function computeAmountFlowTally(input: AmountFlowTallyInput): AmountFlowTally {
  const ledger = (type: string) => input.ledgerByType[type] ?? 0;

  const rows: TallyRow[] = [
    row('invested', 'Invested (net)', 'in', input.investedNet, input.investedNet),
    row('contributions', 'Chit contributions', 'in', input.records.contributions, ledger('CHIT_CONTRIBUTION')),
    row('repayments', 'Loan repayments', 'in', input.records.repayments, ledger('LOAN_REPAYMENT') + ledger('loan_repaid')),
    row('documentCharges', 'Document charges (kept back from loans)', 'in', input.records.documentCharges, ledger('DOCUMENT_CHARGE')),
    row('auctionPayouts', 'Auction payouts', 'out', input.records.auctionPayouts, ledger('AUCTION_PAYOUT')),
    row('loanDisbursements', 'Loans disbursed (full amount)', 'out', input.records.loanAmounts, ledger('LOAN_DISBURSEMENT') + ledger('loan_given')),
  ];

  // Other entries that move the total balance (manual collections, expenses, adjustments).
  const otherTypes = Object.keys(input.ledgerByType)
    .filter((type) => !CATEGORY_TYPES.has(type) && (LEDGER_TYPE_EFFECT[type] ?? 0) !== 0 && ledger(type) !== 0)
    .sort();
  for (const type of otherTypes) {
    const direction: TallyDirection = LEDGER_TYPE_EFFECT[type] === 1 ? 'in' : 'out';
    rows.push(row(`other:${type}`, OTHER_LABELS[type] ?? `Other ledger entries (${type})`, direction, 0, ledger(type)));
  }

  const sum = (dir: TallyDirection, col: 'records' | 'ledger') =>
    round2(rows.filter((r) => r.direction === dir).reduce((s, r) => s + r[col], 0));
  const moneyIn = { records: sum('in', 'records'), ledger: sum('in', 'ledger') };
  const moneyOut = { records: sum('out', 'records'), ledger: sum('out', 'ledger') };

  const recordsExpectedBalance = round2(moneyIn.records - moneyOut.records);
  const ledgerComputedBalance = round2(moneyIn.ledger - moneyOut.ledger);
  const ledgerBalance = round2(input.ledgerBalance);
  const difference = round2(ledgerBalance - recordsExpectedBalance);
  const runningBalance = input.runningBalance === undefined || input.runningBalance === null ? null : round2(input.runningBalance);

  // Per-loan drill-down: loans whose ledger entries are not the gross pair (disbursed = amount,
  // plus a document-charge entry when there is a charge). `difference` is the balance effect;
  // a loan recorded net with no charge entry is listed with a zero difference.
  const loans = input.loans ?? [];
  const linked = linkLoanEntries(loans, input.loanEntries, input.documentCharges ?? []);
  // The matcher only sees the unlinked entries, and only loans with no linked charge entry.
  const { byLoan, unmatched } = matchDocumentCharges(
    loans.filter((loan) => !linked.documentCharges.has(loan.id)),
    linked.unlinkedCharges
  );
  const loanDetails: TallyLoanDetail[] = [];
  for (const loan of loans) {
    const cashGiven = round2(loanCashGiven(loan));
    const disbursement = linked.disbursed.get(loan.id) ?? { amount: loan.ledgerDisbursed, ids: [], corrections: false };
    const ledgerDisbursed = disbursement.amount === null ? null : round2(disbursement.amount);
    const linkedDoc = linked.documentCharges.get(loan.id) ?? null;
    const matchedDoc = linkedDoc ? null : byLoan.get(loan.id) ?? null;
    const ledgerDocumentCharge = linkedDoc ? round2(linkedDoc.amount) : matchedDoc ? round2(matchedDoc.amount) : null;
    const charge = loan.documentCharge || 0;
    const diff = round2(cashGiven - (ledgerDisbursed ?? 0) + (ledgerDocumentCharge ?? 0));
    const disbursementMismatch = ledgerDisbursed === null || Math.abs(ledgerDisbursed - loan.amount) >= 0.005;
    const documentChargeMismatch = ledgerDocumentCharge === null ? charge > 0 : Math.abs(ledgerDocumentCharge - charge) >= 0.005;
    if (!disbursementMismatch && !documentChargeMismatch && Math.abs(diff) < 0.005) continue;
    loanDetails.push({
      id: loan.id,
      borrower: loan.borrower,
      amount: round2(loan.amount),
      documentCharge: round2(charge),
      cashGiven,
      ledgerDisbursed,
      ledgerDocumentCharge,
      documentChargeTransactionId: linkedDoc ? linkedDoc.firstId : matchedDoc ? matchedDoc.id : null,
      hasCorrections: disbursement.corrections || !!linkedDoc?.corrections,
      difference: diff,
    });
  }

  return {
    rows,
    moneyIn,
    moneyOut,
    recordsExpectedBalance,
    ledgerBalance,
    ledgerComputedBalance,
    difference,
    tallied: Math.abs(difference) < 1,
    ledgerComputedDifference: round2(ledgerComputedBalance - ledgerBalance),
    runningBalance,
    runningBalanceDifference: runningBalance === null ? null : round2(runningBalance - ledgerBalance),
    loanDetails,
    unmatchedDocumentCharges: unmatched.map((c) => ({ id: c.id, amount: round2(c.amount), date: new Date(c.date).toISOString(), note: c.note })),
  };
}
