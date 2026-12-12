/**
 * Financial utility functions for consistent profit calculations across the application
 */

import { Loan, Repayment, Contribution, Auction } from '@prisma/client';
import { calculateChitPayoutCommission, CommissionFund, ChitProfitFund, getCountedChitAuctions } from './chitCommission';
import { hasTopUps, termsForRepayment, type TopUpTermsLike } from './loanTerms';
import { reducingReplay } from './loanTopUp';

export type { ChitProfitFund };

/**
 * The loan fields calculateLoanProfit reads. `topUps` (with their stored terms, lib/loanTerms
 * topUpTermsQuery) and `disbursementDate` are optional: a loan without top-ups prices every
 * payment with its current terms, exactly as before top-ups existed.
 */
export type LoanProfitInput = Pick<Loan, 'amount' | 'interestRate' | 'interestPercentage' | 'documentCharge' | 'repaymentType' | 'loanType'> & {
  disbursementDate?: Date | string | null;
  installmentAmount?: number | null;
  topUps?: readonly TopUpTermsLike[] | null;
};

/**
 * Calculate profit for a loan based on its type and repayments
 * @param loan The loan object (with its top-ups, when it has any)
 * @param repayments Array of repayments for the loan
 * @returns The calculated profit
 *
 * Loans with top-ups (lib/loanTerms): a Monthly payment earns the monthly interest in effect on its
 * pricing date (min(due date of its period, paid date)), not the current one; a Reducing Balance
 * loan's interest is replayed with each top-up added to the principal on its own date (the
 * original amount before it), lib/loanTopUp reducingReplay.
 */
export function calculateLoanProfit(
  loan: LoanProfitInput,
  repayments: (Pick<Repayment, 'amount' | 'paymentType' | 'paidDate' | 'period'> & Partial<Pick<Repayment, 'principalComponent' | 'interestComponent'>>)[]
): number {
  // Document charge is always part of the profit
  const documentCharge = loan.documentCharge || 0;
  const recoveryReceipts = repayments.filter(r => r.paymentType === 'RECOVERY');
  const recoveryInterest = recoveryReceipts.reduce((sum, r) => sum + (r.interestComponent || 0), 0);
  const ordinaryRepayments = repayments.filter(r => r.paymentType !== 'RECOVERY');

  // Different calculation based on loan type
  const topUps = loan.topUps;
  if (loan.repaymentType === 'Monthly' && loan.loanType !== 'Reducing Balance') {
    // For monthly loans, profit comes from interest payments and document charge
    if (hasTopUps(topUps)) {
      // Each payment (interest-only or regular) earns the monthly interest in effect on its date.
      const interest = ordinaryRepayments.reduce((sum, r) => sum + termsForRepayment(loan, topUps, r).interestRate, 0);
      return interest + documentCharge + recoveryInterest;
    }

    // Count interest-only payments
    const interestOnlyPayments = ordinaryRepayments.filter(r => r.paymentType === 'interestOnly').length;
    const interestOnlyProfit = interestOnlyPayments * (loan.interestRate || 0);

    // Count regular payments (each includes interest)
    const regularPayments = ordinaryRepayments.filter(r => r.paymentType !== 'interestOnly').length;
    const regularPaymentsProfit = regularPayments * (loan.interestRate || 0);

    // Total profit is interest from all payments plus document charge
    const totalProfit = interestOnlyProfit + regularPaymentsProfit + documentCharge + recoveryInterest;

    return totalProfit;
  } else if (loan.repaymentType === 'Weekly') {
    // For weekly loans, profit is only from document charge and any excess payments
    const totalPaid = ordinaryRepayments.reduce((sum, r) => sum + (r.amount || 0), 0);
    const loanAmount = Math.max(0, (loan.amount || 0) - recoveryReceipts.reduce((sum, r) => sum + (r.principalComponent || 0), 0));

    // If total paid exceeds loan amount, the excess is profit
    const profitFromPayments = totalPaid > loanAmount ? totalPaid - loanAmount : 0;
    const totalProfit = profitFromPayments + documentCharge + recoveryInterest;

    return totalProfit;
  } else if (loan.loanType === 'Reducing Balance' || loan.repaymentType === 'Reducing Balance') {
    // For reducing balance loans, profit is the sum of calculated interest from each repayment
    if (hasTopUps(topUps)) {
      const original = (loan.amount || 0) - topUps.reduce((sum, t) => sum + (t.amount || 0), 0);
      return reducingReplay(original, loan.interestPercentage || 0, topUps, repayments).interest + documentCharge;
    }
    let totalInterestProfit = 0;
    let currentPrincipal = loan.amount || 0;
    const interestPercentage = (loan as any).interestPercentage || 0;
    const monthlyInterestRate = interestPercentage / 100 / 12;

    // Sort repayments by date or period to simulate correctly
    const sortedRepayments = [...repayments].sort((a, b) => {
      if (recoveryReceipts.length) return new Date(a.paidDate).getTime() - new Date(b.paidDate).getTime() || a.period - b.period;
      if (a.period && b.period) return a.period - b.period;
      return new Date(a.paidDate).getTime() - new Date(b.paidDate).getTime();
    });

    sortedRepayments.forEach(repayment => {
      if (repayment.paymentType === 'RECOVERY') {
        totalInterestProfit += repayment.interestComponent || 0;
        currentPrincipal = Math.max(0, currentPrincipal - (repayment.principalComponent || 0));
        return;
      }
      const interestForThisMonth = currentPrincipal * monthlyInterestRate;
      const principalPaid = (repayment.amount || 0) - interestForThisMonth;
      
      totalInterestProfit += interestForThisMonth;
      currentPrincipal = Math.max(0, currentPrincipal - principalPaid);
    });

    return totalInterestProfit + documentCharge;
  }

  // Default case
  return documentCharge;
}

/**
 * Calculate profit for a chit fund: Σ calculateChitPayoutCommission over the given auctions,
 * i.e. per payout getChitTermContribution(fund) − payout.amount (what the winner pays over the
 * whole term minus what they receive). Independent of membersCount and enrolment.
 * @param chitFund The chit fund (monthlyContribution, firstMonthContribution, duration)
 * @param contributions Unused; contributions are member cash, not income
 * @param auctions The auctions (payouts) to count
 * @returns The calculated profit
 */
export function calculateChitFundProfit(
  chitFund: CommissionFund,
  _contributions: Pick<Contribution, 'amount'>[] = [],
  auctions: (Pick<Auction, 'amount'> & { month?: number })[] = []
): number {
  return auctions.reduce((sum, auction) => sum + calculateChitPayoutCommission(chitFund, auction), 0);
}

/**
 * Calculate profit for a chit fund up to the current month only: calculateChitFundProfit over
 * auctions with month <= currentMonth and date <= now (term contribution − payout per auction).
 * @param chitFund The chit fund with duration, firstMonthContribution and currentMonth/startDate
 * @param contributions Array of contributions for the chit fund
 * @param auctions Array of auctions for the chit fund
 * @returns The calculated profit up to current month
 */
export function calculateChitFundProfitUpToCurrentMonth(
  chitFund: ChitProfitFund,
  contributions: { amount: number; month?: number }[] = [],
  auctions: { amount: number; month?: number; date?: Date | string }[] = []
): number {
  // The counted-auction filter is shared with calculateChitProfitReconciliation.
  const currentAuctions = getCountedChitAuctions(chitFund, auctions);
  return calculateChitFundProfit(chitFund, contributions, currentAuctions);
}

/**
 * Calculate total profit from multiple loans
 * @param loans Array of loans with their repayments
 * @returns The total profit from all loans
 */
export function calculateTotalLoanProfit(
  loans: Array<LoanProfitInput & {
    repayments: Pick<Repayment, 'amount' | 'paymentType' | 'paidDate' | 'period'>[]
  }>
): number {
  return loans.reduce((totalProfit, loan) => {
    const profit = calculateLoanProfit(loan, loan.repayments);
    return totalProfit + profit;
  }, 0);
}

/**
 * Calculate total profit from multiple chit funds (Σ calculateChitFundProfit, all auctions)
 * @param chitFunds Array of chit funds with their contributions and auctions
 * @returns The total profit from all chit funds
 */
export function calculateTotalChitFundProfit(
  chitFunds: Array<CommissionFund & {
    contributions: Pick<Contribution, 'amount'>[],
    auctions: Pick<Auction, 'amount'>[]
  }>
): number {
  return chitFunds.reduce((totalProfit, fund) => {
    const profit = calculateChitFundProfit(fund, fund.contributions, fund.auctions);
    return totalProfit + profit;
  }, 0);
}

/**
 * Calculate total profit from multiple chit funds up to current month only
 * (Σ calculateChitFundProfitUpToCurrentMonth: term contribution − payout per counted auction)
 * @param chitFunds Array of chit funds with their contributions and auctions
 * @returns The total profit from all chit funds up to current month
 */
export function calculateTotalChitFundProfitUpToCurrentMonth(
  chitFunds: Array<ChitProfitFund & {
    contributions: Pick<Contribution, 'amount' | 'month'>[],
    auctions: Pick<Auction, 'amount' | 'month'>[]
  }>
): number {
  return chitFunds.reduce((totalProfit, fund) => {
    const profit = calculateChitFundProfitUpToCurrentMonth(fund, fund.contributions, fund.auctions);
    return totalProfit + profit;
  }, 0);
}

/**
 * Calculate outside amount for a chit fund
 * @param chitFund The chit fund object
 * @param contributions Array of contributions
 * @param auctions Array of auctions
 * @returns Calculated outside amount
 */
export function calculateChitFundOutsideAmount(
  chitFund: {
    monthlyContribution: number;
    membersCount?: number;
    members?: any[];
  },
  contributions: Pick<Contribution, 'amount'>[] = [],
  auctions: Pick<Auction, 'amount'>[] = []
): number {
  if (!chitFund) return 0;

  // Calculate total inflow from contributions
  const totalInflow = contributions.reduce((sum, contribution) => sum + (contribution.amount || 0), 0);

  // Calculate total outflow from auctions
  const totalOutflow = auctions.reduce((sum, auction) => sum + (auction.amount || 0), 0);

  // Outside amount is when outflow exceeds inflow
  return totalOutflow > totalInflow ? totalOutflow - totalInflow : 0;
}
