/**
 * Pure helpers for working out what members owe and when.
 *
 * Used by the pending-loans / pending-chits APIs (month view) and the dues
 * API (overdue + upcoming view), so every screen agrees on the numbers.
 */
import {
  getFundMonthCalendarDate,
  getMemberContributionForMonth,
  getMonthlyLoanInstallment,
} from './monthlyAggregations';
import { hasTopUps, loanPeriodDueDate, type TopUpTermsLike } from './loanTerms';

const DAY_MS = 24 * 60 * 60 * 1000;

export type DueStatus = 'overdue' | 'due-today' | 'upcoming';
export type AgingBucket = '1-30' | '31-60' | '61-90' | '90+';
export const AGING_BUCKETS: AgingBucket[] = ['1-30', '31-60', '61-90', '90+'];

export interface DuePeriod {
  period: number;
  dueDate: string; // ISO
  expected: number;
  paid: number;
  outstanding: number;
  daysOverdue: number; // 0 when due today or in the future
  status: DueStatus;
}

export interface DateRange {
  start: Date;
  end: Date;
}

export interface LoanLike {
  status?: string;
  disbursementDate: Date | string;
  duration: number;
  repaymentType: string;
  loanType?: string | null;
  installmentAmount?: number | null;
  remainingAmount?: number | null;
  interestPercentage?: number | null;
  repayments: { period: number; amount: number; paymentType?: string; paidDate?: Date | string | null }[];
  /** With top-ups (lib/loanTerms topUpTermsQuery) each period expects the installment on its due date. */
  amount?: number | null;
  interestRate?: number | null;
  topUps?: readonly TopUpTermsLike[] | null;
}

export interface ChitFundLike {
  startDate: Date | string;
  duration: number;
  monthlyContribution?: number | null;
  firstMonthContribution?: number | null;
}

export interface ContributionLike {
  month: number;
  amount: number;
  paidDate?: Date | string | null;
  balancePaymentStatus?: string | null;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Whole days `dueDate` is behind `asOf` (0 if not yet late). */
export function daysOverdue(dueDate: Date, asOf: Date): number {
  const diff = Math.round((startOfDay(asOf).getTime() - startOfDay(dueDate).getTime()) / DAY_MS);
  return Math.max(0, diff);
}

export function dueStatus(dueDate: Date, asOf: Date): DueStatus {
  const a = startOfDay(asOf).getTime();
  const d = startOfDay(dueDate).getTime();
  if (d < a) return 'overdue';
  if (d === a) return 'due-today';
  return 'upcoming';
}

export function agingBucket(days: number): AgingBucket {
  if (days <= 30) return '1-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The loan's installment: the current one, or (with `dueDate`) the one in effect on that date. */
export function getLoanInstallment(loan: Omit<LoanLike, 'repayments' | 'disbursementDate' | 'duration' | 'repaymentType'> & Partial<LoanLike>, dueDate?: Date): number {
  return getMonthlyLoanInstallment(loan, dueDate);
}

export function getLoanDueDate(disbursementDate: Date | string, repaymentType: string, period: number): Date {
  return loanPeriodDueDate(disbursementDate, repaymentType, period);
}

function buildPeriod(period: number, dueDate: Date, expected: number, paid: number, asOf: Date): DuePeriod {
  return {
    period,
    dueDate: dueDate.toISOString(),
    expected: round2(expected),
    paid: round2(paid),
    outstanding: round2(Math.max(0, expected - paid)),
    daysOverdue: daysOverdue(dueDate, asOf),
    status: dueStatus(dueDate, asOf),
  };
}

/** Unpaid (or partly paid) loan installments whose due date falls in `range`. */
export function computeLoanDuePeriods(loan: LoanLike, range: DateRange, asOf: Date = new Date()): DuePeriod[] {
  if (loan.status === 'Non-Recoverable') return [];
  const installment = getLoanInstallment(loan);
  if (installment <= 0) return [];

  const paid = new Map<number, number>();
  for (const r of loan.repayments) {
    if (r.paidDate) paid.set(r.period, (paid.get(r.period) || 0) + r.amount);
  }

  // On restoration, unscheduled recoveries credit the oldest unpaid installments.
  // Consume the credit before applying the requested range so month views agree.
  let recoveryCredit = Math.max(0, loan.repayments.reduce((sum, r) =>
    sum + (r.paidDate && r.paymentType?.startsWith('RECOVERY') ? r.amount : 0), 0));
  const result: DuePeriod[] = [];
  const topUps = hasTopUps(loan.topUps);
  for (let period = 1; period <= loan.duration; period++) {
    const dueDate = getLoanDueDate(loan.disbursementDate, loan.repaymentType, period);
    // A loan with top-ups expects the installment in effect on the period's due date (lib/loanTerms).
    const expected = topUps ? getLoanInstallment(loan, dueDate) : installment;
    const scheduledPaid = paid.get(period) || 0;
    const credit = Math.min(recoveryCredit, Math.max(0, expected - scheduledPaid));
    recoveryCredit -= credit;
    if (dueDate < range.start || dueDate > range.end) continue;
    const p = buildPeriod(period, dueDate, expected, scheduledPaid + credit, asOf);
    if (p.outstanding > 0) result.push(p);
  }
  return result;
}

export function getChitExpectedContribution(
  chitFund: Pick<ChitFundLike, 'monthlyContribution' | 'firstMonthContribution'>,
  month: number
): number {
  return getMemberContributionForMonth(chitFund, month);
}

/** Unpaid (or partly paid) chit contributions for one member whose due date falls in `range`. */
export function computeChitMemberDuePeriods(
  chitFund: ChitFundLike,
  contributions: ContributionLike[],
  range: DateRange,
  asOf: Date = new Date()
): DuePeriod[] {
  const paid = new Map<number, number>();
  const settled = new Set<number>();
  for (const c of contributions) {
    if (!c.paidDate) continue;
    paid.set(c.month, (paid.get(c.month) || 0) + c.amount);
    if (c.balancePaymentStatus === 'Paid') settled.add(c.month);
  }

  const result: DuePeriod[] = [];
  for (let month = 1; month <= chitFund.duration; month++) {
    const dueDate = getFundMonthCalendarDate(chitFund.startDate, month);
    if (dueDate < range.start || dueDate > range.end) continue;
    if (settled.has(month)) continue;
    const p = buildPeriod(month, dueDate, getChitExpectedContribution(chitFund, month), paid.get(month) || 0, asOf);
    if (p.outstanding > 0) result.push(p);
  }
  return result;
}

export interface DueAccountSummary {
  totalOutstanding: number;
  overdueAmount: number;
  /** Everything not overdue: due today plus not yet due (the Dues Tracker's "upcoming" filter). */
  upcomingAmount: number;
  /** Pending now: overdue plus due today. What the member owes as of today. */
  dueNowAmount: number;
  /** Due after today, within the requested range: not pending yet. */
  notYetDueAmount: number;
  notYetDuePeriods: number;
  nextDueDate: string | null;
  overduePeriods: number;
  oldestDueDate: string | null;
  maxDaysOverdue: number;
}

export function summarizePeriods(periods: DuePeriod[]): DueAccountSummary {
  let totalOutstanding = 0;
  let overdueAmount = 0;
  let notYetDueAmount = 0;
  let notYetDuePeriods = 0;
  let nextDue: string | null = null;
  let overduePeriods = 0;
  let maxDays = 0;
  let oldest: string | null = null;
  for (const p of periods) {
    totalOutstanding += p.outstanding;
    if (p.status === 'overdue') {
      overdueAmount += p.outstanding;
      overduePeriods++;
      maxDays = Math.max(maxDays, p.daysOverdue);
    } else if (p.status === 'upcoming') {
      notYetDueAmount += p.outstanding;
      notYetDuePeriods++;
      if (!nextDue || p.dueDate < nextDue) nextDue = p.dueDate;
    }
    if (!oldest || p.dueDate < oldest) oldest = p.dueDate;
  }
  return {
    totalOutstanding: round2(totalOutstanding),
    overdueAmount: round2(overdueAmount),
    upcomingAmount: round2(totalOutstanding - overdueAmount),
    dueNowAmount: round2(totalOutstanding - notYetDueAmount),
    notYetDueAmount: round2(notYetDueAmount),
    notYetDuePeriods,
    nextDueDate: nextDue,
    overduePeriods,
    oldestDueDate: oldest,
    maxDaysOverdue: maxDays,
  };
}

export function emptyAging(): Record<AgingBucket, number> {
  return { '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
}

/** Sum overdue outstanding into aging buckets. */
export function addToAging(aging: Record<AgingBucket, number>, periods: DuePeriod[]): Record<AgingBucket, number> {
  for (const p of periods) {
    if (p.status === 'overdue') aging[agingBucket(p.daysOverdue)] = round2(aging[agingBucket(p.daysOverdue)] + p.outstanding);
  }
  return aging;
}
