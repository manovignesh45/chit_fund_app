/**
 * Loan top-up and amount-correction math (pure: no database, safe in the browser).
 *
 * Plan ~/.claude/plans/ledger-corrections-plan.md, decision D3: a top-up adds to the principal from
 * its own date. Payments made before it stay as they are; the remaining principal (old remaining +
 * top-up) is spread over the periods still unpaid, so the installment of every unpaid period is
 * worked out again:
 *   Monthly          installment = new remaining ÷ unpaid months + new monthly interest, where the
 *                    interest is pre-filled at the same rate: current interest × new amount ÷ old
 *                    amount (30,000 @ ₹900 -> 40,000 @ ₹1,200), editable.
 *   Reducing balance installment = new remaining ÷ unpaid months + new remaining × annual % ÷ 12
 *                    (interest keeps coming from the % on the remaining balance; no interest field).
 *   Weekly           installment = new remaining ÷ unpaid weeks (no interest). A weekly loan is paid
 *                    over duration − 1 weeks (installment = amount ÷ (duration − 1)), so the unpaid
 *                    weeks are (duration − 1) − weeks paid.
 *
 * The loan's schedule is not stored (app/api/loans/consolidated getPaymentSchedules builds it from
 * the loan's disbursement date, duration and installmentAmount), so the due dates stay the same and
 * unpaid periods simply show the new installment; paid periods keep what was paid.
 */

export type LoanKind = 'monthly' | 'weekly' | 'reducing';

export interface LoanTermsLike {
  loanType?: string | null;
  repaymentType?: string | null;
  amount: number;
  remainingAmount: number;
  interestRate?: number | null;
  interestPercentage?: number | null;
  installmentAmount?: number | null;
  duration: number;
}

export interface RepaymentLike {
  period: number;
  amount: number;
  paymentType?: string | null;
  paidDate?: Date | string | null;
  principalComponent?: number | null;
}

export interface TopUpLike {
  amount: number;
  date: Date | string;
}

/** A refused top-up, with the HTTP status the route answers with. */
export class TopUpError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = 'TopUpError';
  }
}

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** Which interest rule the loan follows (the same tests addRepayment uses). */
export function loanKind(loan: Pick<LoanTermsLike, 'loanType' | 'repaymentType'>): LoanKind {
  if (loan.loanType === 'Reducing Balance' || loan.repaymentType === 'Reducing Balance') return 'reducing';
  if (loan.loanType === 'Weekly' || loan.repaymentType === 'Weekly') return 'weekly';
  return 'monthly';
}

const isRecovery = (r: RepaymentLike) => (r.paymentType ?? '').startsWith('RECOVERY');
/** A repayment that settles its period (addRepayment's rule for loans without recovery history). */
const settles = (r: RepaymentLike) => r.paymentType !== 'interestOnly' && !isRecovery(r);

/** Number of payment periods of the loan: duration, or duration − 1 for weekly loans. */
export function paymentPeriods(loan: Pick<LoanTermsLike, 'loanType' | 'repaymentType' | 'duration'>): number {
  const duration = Math.max(0, Math.trunc(loan.duration || 0));
  return loanKind(loan) === 'weekly' ? Math.max(1, duration - 1) : duration;
}

/** Periods 1..paymentPeriods with a settling repayment recorded against them. */
export function settledPeriods(loan: Pick<LoanTermsLike, 'loanType' | 'repaymentType' | 'duration'>, repayments: readonly RepaymentLike[]): number {
  const last = paymentPeriods(loan);
  const paid = new Set<number>();
  for (const r of repayments) if (settles(r) && r.period >= 1 && r.period <= last) paid.add(r.period);
  return paid.size;
}

/** Periods still to be paid. */
export function unpaidPeriods(loan: Pick<LoanTermsLike, 'loanType' | 'repaymentType' | 'duration'>, repayments: readonly RepaymentLike[]): number {
  return Math.max(0, paymentPeriods(loan) - settledPeriods(loan, repayments));
}

/**
 * Principal still owed on a weekly loan that has top-ups: amount (original + top-ups) − every
 * settling payment (weekly loans charge no interest, so a payment is all principal) − the principal
 * part of recovery receipts. Loans without top-ups keep addRepayment's period-ratio rule.
 */
export function weeklyRemainingFromPayments(amount: number, repayments: readonly RepaymentLike[]): number {
  let paid = 0;
  for (const r of repayments) {
    if (isRecovery(r)) paid += r.principalComponent || 0;
    else if (r.paymentType !== 'interestOnly') paid += r.amount || 0;
  }
  return round2(Math.max(0, amount - paid));
}

/**
 * Principal still owed on a reducing-balance loan with top-ups, by replaying its history in date
 * order: the original amount, each top-up added on its date, each payment taking first the month's
 * interest (principal × annual % ÷ 12) and the rest off the principal (addRepayment's rule).
 */
export function reducingRemainingByReplay(
  originalAmount: number,
  interestPercentage: number,
  topUps: readonly TopUpLike[],
  repayments: readonly RepaymentLike[]
): number {
  const rate = (interestPercentage || 0) / 100 / 12;
  const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : 0);
  type Event = { at: number; order: number; topUp?: number; payment?: RepaymentLike };
  const events: Event[] = [
    ...topUps.map((t) => ({ at: time(t.date), order: 0, topUp: t.amount })),
    ...repayments.map((r) => ({ at: time(r.paidDate), order: 1 + (r.period || 0), payment: r })),
  ].sort((a, b) => a.at - b.at || a.order - b.order);
  let principal = originalAmount;
  for (const e of events) {
    if (e.topUp !== undefined) principal += e.topUp;
    else if (e.payment) {
      const p = e.payment;
      if (isRecovery(p)) principal -= p.principalComponent || 0;
      else principal -= (p.amount || 0) - principal * rate;
      principal = Math.max(0, principal);
    }
  }
  return round2(Math.max(0, principal));
}

/**
 * The monthly interest pre-filled for a top-up: the same rate on the new amount, in whole rupees
 * (the loan form takes the interest amount in whole rupees).
 */
export function prefillTopUpInterest(currentInterest: number, oldAmount: number, newAmount: number): number {
  if (!(oldAmount > 0)) return round2(currentInterest || 0);
  return Math.round(((currentInterest || 0) * newAmount) / oldAmount);
}

export interface TopUpPlanInput {
  loan: LoanTermsLike;
  repayments: readonly RepaymentLike[];
  topUpAmount: number;
  /** Monthly loans: the new monthly interest (defaults to the pre-filled one). Ignored otherwise. */
  interestRate?: number | null;
  /** The new installment (defaults to the suggested one). */
  installmentAmount?: number | null;
}

export interface TopUpPlan {
  kind: LoanKind;
  newAmount: number;
  newRemaining: number;
  unpaidPeriods: number;
  /** Monthly: the new monthly interest. Weekly / reducing: the loan's interestRate unchanged. */
  interestRate: number;
  /** Monthly: the pre-filled interest. */
  suggestedInterestRate: number;
  suggestedInstallment: number;
  installmentAmount: number;
}

/** Suggested installment for `remaining` spread over `periods` unpaid periods. */
export function installmentFor(kind: LoanKind, remaining: number, periods: number, interest: { rate?: number | null; percentage?: number | null }): number {
  const principal = periods > 0 ? remaining / periods : remaining;
  if (kind === 'monthly') return round2(principal + (interest.rate || 0));
  if (kind === 'reducing') return round2(principal + remaining * ((interest.percentage || 0) / 100 / 12));
  return round2(principal);
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Work out a top-up (decision D3). Throws TopUpError for an amount that is not a positive number,
 * a loan with nothing left to pay over (every period paid), or an interest / installment override
 * that is not a valid number.
 */
export function planTopUp(input: TopUpPlanInput): TopUpPlan {
  const { loan, repayments } = input;
  const amount = input.topUpAmount;
  if (!finite(amount) || amount <= 0) throw new TopUpError('Enter a top-up amount greater than zero.');
  if (Math.abs(amount - round2(amount)) > 1e-9) throw new TopUpError('The top-up amount can have at most two decimal places.');
  const kind = loanKind(loan);
  const periods = unpaidPeriods(loan, repayments);
  if (periods <= 0) {
    throw new TopUpError('Every period of this loan is already paid, so a top-up has no installments left to go into. Record the extra money as a new loan.', 409);
  }
  const newAmount = round2(loan.amount + amount);
  const newRemaining = kind === 'weekly'
    ? weeklyRemainingFromPayments(newAmount, repayments)
    : round2(Math.max(0, loan.remainingAmount) + amount);

  const suggestedInterestRate = kind === 'monthly' ? prefillTopUpInterest(loan.interestRate || 0, loan.amount, newAmount) : round2(loan.interestRate || 0);
  let interestRate = suggestedInterestRate;
  if (kind === 'monthly' && input.interestRate !== undefined && input.interestRate !== null) {
    if (!finite(input.interestRate) || input.interestRate < 0) throw new TopUpError('Enter a valid monthly interest amount (zero or more).');
    interestRate = round2(input.interestRate);
  }
  const suggestedInstallment = installmentFor(kind, newRemaining, periods, { rate: interestRate, percentage: loan.interestPercentage });
  let installmentAmount = suggestedInstallment;
  if (input.installmentAmount !== undefined && input.installmentAmount !== null) {
    if (!finite(input.installmentAmount) || input.installmentAmount <= 0) throw new TopUpError('Enter a valid installment amount greater than zero.');
    installmentAmount = round2(input.installmentAmount);
  }
  return { kind, newAmount, newRemaining, unpaidPeriods: periods, interestRate, suggestedInterestRate, suggestedInstallment, installmentAmount };
}

/**
 * The remaining principal after a "Correct amount" (the loan was typed wrong: the new amount
 * applies from day one). Monthly / reducing: remaining moves by the same difference (never below
 * 0). Weekly: addRepayment's rule on the corrected amount (period ratio, or the payments themselves
 * when the loan has top-ups).
 */
export function remainingAfterAmountCorrection(
  loan: LoanTermsLike,
  newAmount: number,
  repayments: readonly RepaymentLike[],
  hasTopUps: boolean
): number {
  if (loanKind(loan) === 'weekly') {
    if (hasTopUps) return weeklyRemainingFromPayments(newAmount, repayments);
    const completed = new Set(repayments.filter((r) => r.paymentType !== 'interestOnly').map((r) => r.period)).size;
    const ratio = completed / Math.max(1, loan.duration - 1);
    return round2(Math.max(0, newAmount - ratio * newAmount));
  }
  return round2(Math.max(0, loan.remainingAmount + (newAmount - loan.amount)));
}

/** The installment as the loan form works it out for the whole term (used to pre-fill "Correct amount"). */
export function fullTermInstallment(loan: Pick<LoanTermsLike, 'loanType' | 'repaymentType' | 'duration' | 'interestRate' | 'interestPercentage'>, amount: number): number {
  const kind = loanKind(loan);
  const duration = Math.max(1, Math.trunc(loan.duration || 1));
  if (kind === 'monthly') return round2(amount / duration + (loan.interestRate || 0));
  if (kind === 'reducing') return round2(amount / duration + amount * ((loan.interestPercentage || 0) / 100 / 12));
  return round2(amount / Math.max(1, duration - 1));
}

/**
 * The installment suggested after a "Correct amount": the corrected remaining principal spread
 * over the periods still unpaid, with the loan's interest rule. For a loan with no payments this
 * is the loan form's full-term installment.
 */
export function correctedInstallment(
  loan: LoanTermsLike,
  newAmount: number,
  repayments: readonly RepaymentLike[],
  hasTopUps: boolean
): number {
  const kind = loanKind(loan);
  const remaining = remainingAfterAmountCorrection(loan, newAmount, repayments, hasTopUps);
  const periods = unpaidPeriods(loan, repayments);
  if (periods <= 0) return round2(loan.installmentAmount || 0);
  return installmentFor(kind, remaining, periods, { rate: loan.interestRate, percentage: loan.interestPercentage });
}
