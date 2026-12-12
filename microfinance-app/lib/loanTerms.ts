/**
 * The terms of a loan in effect on a date (pure: no database, safe in the browser).
 *
 * A top-up (lib/loanTopUp.ts, decision D3) changes a loan's terms from its own date: a Monthly
 * loan gets a new fixed monthly interest (Loan.interestRate) and installment, a Weekly or Reducing
 * Balance loan a new installment. The loan row only holds the CURRENT terms, so every LoanTopUp
 * row stores the terms just before it (previousInterestRate / previousInstallmentAmount) and just
 * after it (newInterestRate / newInstallmentAmount). Anything that prices a PAST period or payment
 * (profit, overdue, schedule rows, the principal part of a repayment) asks termsAt for the terms on
 * that period's date instead of reading the loan's current fields.
 *
 * Rule (termsAt):
 *   - No top-ups: the loan's current fields (so loans without top-ups price exactly as before).
 *   - A date on or before the first top-up's day: that top-up's previous terms.
 *   - A date after top-up k's day and on or before top-up k+1's day: top-up k+1's previous terms
 *     (the terms in effect just before k+1, i.e. k's new terms, plus any edit made in between).
 *   - A date after the last top-up's day: the loan's current fields (the last top-up's new terms,
 *     plus any later edit of the loan).
 *   A top-up row without stored previous terms (written before these columns existed) falls back
 *   to the loan's current fields.
 *
 * Boundary: a top-up applies from the day AFTER it is given. A period due ON the top-up's day uses
 * the OLD terms (the installment was already due under the old deal, typically collected on the
 * same visit the extra money is handed over); the first period priced with the new terms is the
 * first one due after the top-up's day. Days are IST calendar days (lib/fiscalPeriods: dates are
 * stored as the chosen day at 00:00 UTC, a few rows at 00:00 IST, both land on the intended day).
 *
 * A repayment is priced on min(its period's due date, its paid date): a payment for a period due
 * before the top-up keeps the old terms even if paid late, and a payment made before the top-up
 * keeps the old terms even if it paid a later period early.
 */
import { IST_OFFSET_MS } from './fiscalPeriods';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TopUpTermsLike {
  id?: number;
  amount: number;
  date: Date | string;
  previousInterestRate?: number | null;
  previousInstallmentAmount?: number | null;
  newInterestRate?: number | null;
  newInstallmentAmount?: number | null;
}

/** The loan fields termsAt reads (the CURRENT terms; amount = original + every top-up). */
export interface LoanTermsSource {
  amount?: number | null;
  interestRate?: number | null;
  installmentAmount?: number | null;
}

export interface LoanTermsAt {
  /** Monthly loans: the fixed ₹ interest per month in effect. Other loans: Loan.interestRate as stored. */
  interestRate: number;
  /** The installment in effect. */
  installmentAmount: number;
  /** The amount lent as of the date: the original amount plus the top-ups already in effect. */
  principal: number;
  /** How many top-ups are in effect on the date (0 = the loan's original terms). */
  topUpsInEffect: number;
}

/**
 * Prisma include / select for a loan's top-ups with the fields termsAt needs, oldest first.
 * Use as `topUps: topUpTermsQuery()` in a loan query.
 */
export function topUpTermsQuery() {
  return {
    select: {
      id: true,
      amount: true,
      date: true,
      previousInterestRate: true,
      previousInstallmentAmount: true,
      newInterestRate: true,
      newInstallmentAmount: true,
    },
    orderBy: [{ date: 'asc' as const }, { id: 'asc' as const }],
  };
}

/** The IST calendar day a date falls on, as a day number (for on / before / after comparisons). */
export function businessDay(date: Date | string): number {
  return Math.floor((new Date(date).getTime() + IST_OFFSET_MS) / DAY_MS);
}

/** True when the list has at least one top-up. */
export function hasTopUps(topUps: readonly unknown[] | null | undefined): topUps is readonly TopUpTermsLike[] {
  return Array.isArray(topUps) && topUps.length > 0;
}

/** Top-ups oldest first (date, then id); does not change the input. */
export function sortTopUps<T extends TopUpTermsLike>(topUps: readonly T[]): T[] {
  return [...topUps].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime() || (a.id ?? 0) - (b.id ?? 0));
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** The terms in effect on `date` (see the rule at the top of this file). */
export function termsAt(loan: LoanTermsSource, topUps: readonly TopUpTermsLike[] | null | undefined, date: Date | string): LoanTermsAt {
  const current = { interestRate: loan.interestRate || 0, installmentAmount: loan.installmentAmount || 0 };
  const amount = loan.amount || 0;
  if (!hasTopUps(topUps)) return { ...current, principal: amount, topUpsInEffect: 0 };
  const list = sortTopUps(topUps);
  const day = businessDay(date);
  // The first top-up not yet in effect on `day` (given on `day` or later).
  const next = list.findIndex((t) => day <= businessDay(t.date));
  if (next === -1) return { ...current, principal: amount, topUpsInEffect: list.length };
  const later = list.slice(next).reduce((sum, t) => sum + (t.amount || 0), 0);
  const t = list[next];
  return {
    interestRate: t.previousInterestRate ?? current.interestRate,
    installmentAmount: t.previousInstallmentAmount ?? current.installmentAmount,
    principal: round2(Math.max(0, amount - later)),
    topUpsInEffect: next,
  };
}

/**
 * Due date of a loan period, the rule every schedule uses: Weekly = disbursement + 7 days per
 * period, otherwise (Monthly, Reducing Balance) = disbursement + one month per period.
 */
export function loanPeriodDueDate(disbursementDate: Date | string, repaymentType: string | null | undefined, period: number): Date {
  const d = new Date(disbursementDate);
  if (repaymentType === 'Weekly') d.setDate(d.getDate() + period * 7);
  else d.setMonth(d.getMonth() + period);
  return d;
}

export interface LoanScheduleSource extends LoanTermsSource {
  disbursementDate?: Date | string | null;
  repaymentType?: string | null;
}

/** The terms of a period: termsAt its due date. */
export function termsForPeriod(loan: LoanScheduleSource, topUps: readonly TopUpTermsLike[] | null | undefined, period: number): LoanTermsAt {
  if (!hasTopUps(topUps) || !loan.disbursementDate) return termsAt(loan, topUps, new Date(8.64e15));
  return termsAt(loan, topUps, loanPeriodDueDate(loan.disbursementDate, loan.repaymentType, period));
}

/**
 * The date a repayment is priced on: the earlier of its period's due date and its paid date (a
 * repayment without a period, or a loan without a disbursement date, uses the paid date).
 */
export function repaymentPricingDate(
  loan: Pick<LoanScheduleSource, 'disbursementDate' | 'repaymentType'>,
  repayment: { period?: number | null; paidDate?: Date | string | null }
): Date {
  const paid = repayment.paidDate ? new Date(repayment.paidDate) : null;
  const due = loan.disbursementDate && repayment.period && repayment.period > 0
    ? loanPeriodDueDate(loan.disbursementDate, loan.repaymentType, repayment.period)
    : null;
  if (paid && due) return paid.getTime() < due.getTime() ? paid : due;
  return paid ?? due ?? new Date(8.64e15);
}

/** The terms a repayment is priced with (termsAt its pricing date). */
export function termsForRepayment(
  loan: LoanScheduleSource,
  topUps: readonly TopUpTermsLike[] | null | undefined,
  repayment: { period?: number | null; paidDate?: Date | string | null }
): LoanTermsAt {
  if (!hasTopUps(topUps)) return termsAt(loan, topUps, new Date(8.64e15));
  return termsAt(loan, topUps, repaymentPricingDate(loan, repayment));
}
