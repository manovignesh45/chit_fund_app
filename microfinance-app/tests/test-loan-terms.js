// node tests/test-loan-terms.js
// Loan terms by date (plan: ~/.claude/plans/ledger-corrections-plan.md, Phase 4b). A top-up changes a
// loan's terms from its own date and each LoanTopUp row stores the terms just before and after it;
// every past period / payment is priced with the terms in effect on its date (lib/loanTerms termsAt).
// Pure unit tests (no database): termsAt and its boundary, monthly / reducing-balance profit,
// overdue, schedule dues, expected collections and the top-up plan, with and without top-ups.
// Loans without top-ups must price exactly as before.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
// lib/paymentSchedule imports lib/prisma: point it at a throwaway name so nothing can reach a real DB
// (the client is never used here; the functions under test are pure).
process.env.DATABASE_URL = 'postgresql://nobody@localhost:55439/loan_terms_unused?host=/tmp/chit-recovery-pg-socket';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const terms = require('../lib/loanTerms');
const { calculateLoanProfit } = require('../lib/financialUtils');
const { computeOverdueFromRepayments } = require('../lib/paymentSchedule');
const { computeLoanDuePeriods } = require('../lib/duesTracker');
const agg = require('../lib/monthlyAggregations');
const math = require('../lib/loanTopUp');

const round2 = (n) => Math.round(n * 100) / 100;
const day = (iso) => new Date(`${iso}T00:00:00.000Z`);

// 30,000 @ ₹900 a month over 10 months, disbursed 2026-01-05 (periods due on the 5th, Feb–Nov).
// Periods 1–3 paid on time; a 10,000 top-up on 2026-04-20 sets ₹1,200 interest and a ₹5,628.57
// installment (remaining 21,000 + 10,000 = 31,000 spread over the 7 unpaid months, + ₹1,200).
const monthlyBase = { loanType: 'Monthly', repaymentType: 'Monthly', disbursementDate: day('2026-01-05'), duration: 10, documentCharge: 0, interestPercentage: null };
const topUp = { id: 1, amount: 10000, date: day('2026-04-20'), previousInterestRate: 900, previousInstallmentAmount: 3900, newInterestRate: 1200, newInstallmentAmount: 5628.57 };
const monthlyAfter = { ...monthlyBase, amount: 40000, interestRate: 1200, installmentAmount: 5628.57, topUps: [topUp] };
const pay = (period, amount, iso, paymentType = 'REGULAR') => ({ period, amount, paidDate: day(iso), paymentType });
const firstThree = [pay(1, 3900, '2026-02-05'), pay(2, 3900, '2026-03-05'), pay(3, 3900, '2026-04-05')];

test('termsAt: no top-ups = the loan\'s current fields', () => {
  const loan = { amount: 30000, interestRate: 900, installmentAmount: 3900 };
  for (const t of [undefined, null, []]) {
    assert.deepEqual(terms.termsAt(loan, t, day('2020-01-01')), { interestRate: 900, installmentAmount: 3900, principal: 30000, topUpsInEffect: 0 });
  }
});

test('termsAt: before / on / after the top-up day (boundary: the top-up applies from the next day)', () => {
  const at = (iso) => terms.termsAt(monthlyAfter, monthlyAfter.topUps, day(iso));
  assert.deepEqual(at('2026-04-05'), { interestRate: 900, installmentAmount: 3900, principal: 30000, topUpsInEffect: 0 }, 'before');
  assert.deepEqual(at('2026-04-20'), { interestRate: 900, installmentAmount: 3900, principal: 30000, topUpsInEffect: 0 }, 'ON the top-up day: old terms');
  assert.deepEqual(at('2026-04-21'), { interestRate: 1200, installmentAmount: 5628.57, principal: 40000, topUpsInEffect: 1 }, 'the day after: new terms');
  // IST calendar days: a due date stored at 00:00 IST (18:30Z the day before) is still that IST day.
  assert.equal(terms.termsAt(monthlyAfter, monthlyAfter.topUps, new Date('2026-04-20T18:30:00Z')).interestRate, 1200, '00:00 IST on the 21st');
  assert.equal(terms.termsAt(monthlyAfter, monthlyAfter.topUps, new Date('2026-04-20T18:29:00Z')).interestRate, 900, '23:59 IST on the 20th');
});

test('termsAt: several top-ups, each interval priced with the previous terms of the top-up that ends it', () => {
  const loan = { amount: 45000, interestRate: 1400, installmentAmount: 7000 };
  const topUps = [
    { id: 2, amount: 5000, date: day('2026-06-10'), previousInterestRate: 1250, previousInstallmentAmount: 6000, newInterestRate: 1300, newInstallmentAmount: 6500 },
    { id: 1, amount: 10000, date: day('2026-04-20'), previousInterestRate: 900, previousInstallmentAmount: 3900, newInterestRate: 1200, newInstallmentAmount: 5500 },
  ];
  const at = (iso) => terms.termsAt(loan, topUps, day(iso));
  assert.deepEqual(at('2026-03-01'), { interestRate: 900, installmentAmount: 3900, principal: 30000, topUpsInEffect: 0 });
  // Between the two: top-up 2's previous terms (an edit after top-up 1 — 1,250 / 6,000 — wins over its new terms).
  assert.deepEqual(at('2026-05-05'), { interestRate: 1250, installmentAmount: 6000, principal: 40000, topUpsInEffect: 1 });
  // After the last: the loan's current fields (a later edit wins over the last top-up's new terms).
  assert.deepEqual(at('2026-07-05'), { interestRate: 1400, installmentAmount: 7000, principal: 45000, topUpsInEffect: 2 });
  // A row without stored terms falls back to the loan's current fields.
  assert.equal(terms.termsAt(loan, [{ amount: 5000, date: day('2026-06-10') }], day('2026-01-01')).installmentAmount, 7000);
});

test('repayment pricing date = min(due date of its period, paid date)', () => {
  const t = (r) => terms.termsForRepayment(monthlyAfter, monthlyAfter.topUps, r).interestRate;
  // Period 3 is due 2026-04-05 (before the top-up): old terms even when paid late, after the top-up.
  assert.equal(t(pay(3, 3900, '2026-06-01')), 900);
  // Period 5 is due 2026-06-05 (after): new terms; but paid early, before the top-up: old terms.
  assert.equal(t(pay(5, 5628.57, '2026-06-05')), 1200);
  assert.equal(t(pay(5, 3900, '2026-04-10')), 900);
  // Period 4 is due 2026-05-05: after the top-up.
  assert.equal(t(pay(4, 5628.57, '2026-05-05')), 1200);
  // No period: the paid date.
  assert.equal(t({ period: 0, paidDate: day('2026-04-20') }), 900);
  assert.equal(t({ period: 0, paidDate: day('2026-04-21') }), 1200);
});

test('monthly profit: 30,000 @ ₹900, 3 paid, top-up 10,000 -> ₹1,200: earlier payments ₹900, later ₹1,200', () => {
  const later = [pay(4, 5628.57, '2026-05-05'), pay(5, 5628.57, '2026-06-05')];
  assert.equal(calculateLoanProfit(monthlyAfter, firstThree), 2700, 'three payments before the top-up');
  assert.equal(calculateLoanProfit(monthlyAfter, [...firstThree, ...later]), 2700 + 2400);
  // Interest-only payments earn the interest in effect too.
  assert.equal(calculateLoanProfit(monthlyAfter, [...firstThree, pay(4, 1200, '2026-05-05', 'interestOnly')]), 2700 + 1200);
  // Document charge and recovery interest still add on.
  assert.equal(calculateLoanProfit({ ...monthlyAfter, documentCharge: 500 }, firstThree), 3200);
  // The old rule (count × current interest) would have said 3 × 1,200.
  assert.notEqual(calculateLoanProfit(monthlyAfter, firstThree), 3 * 1200);
});

test('loans without top-ups: profit exactly as before (count × current interest, reducing replay by period)', () => {
  const monthly = { ...monthlyBase, amount: 30000, interestRate: 900, installmentAmount: 3900, documentCharge: 300 };
  const reps = [...firstThree, pay(4, 900, '2026-05-05', 'interestOnly'), { period: 0, amount: 1000, paidDate: day('2026-06-01'), paymentType: 'RECOVERY', interestComponent: 250, principalComponent: 750 }];
  for (const t of [undefined, null, []]) {
    assert.equal(calculateLoanProfit({ ...monthly, topUps: t }, reps), 4 * 900 + 300 + 250);
  }
  const reducing = { loanType: 'Reducing Balance', repaymentType: 'Monthly', amount: 12000, interestRate: 0, interestPercentage: 12, documentCharge: 0, disbursementDate: day('2026-01-05') };
  const rReps = [pay(1, 1120, '2026-02-05'), pay(2, 1110, '2026-03-05')];
  // 12,000 × 1% = 120; 11,000 × 1% = 110.
  assert.equal(round2(calculateLoanProfit(reducing, rReps)), 230);
  assert.equal(round2(calculateLoanProfit({ ...reducing, topUps: [] }, rReps)), 230);
  const weekly = { loanType: 'Weekly', repaymentType: 'Weekly', amount: 10000, interestRate: 0, documentCharge: 200, disbursementDate: day('2026-01-05') };
  assert.equal(calculateLoanProfit(weekly, [pay(1, 6000, '2026-01-12'), pay(2, 5000, '2026-01-19')]), 1000 + 200);
});

test('reducing balance profit: a top-up adds to the principal from its own date', () => {
  // 12,000 @ 12 % a year; payment 1,120 on Feb 5 (interest 120) -> 11,000; top-up 6,000 on Feb 20 ->
  // 17,000; payment on Mar 5 earns 170 (not 18,000-based 180 on Feb 5's payment).
  const loan = { loanType: 'Reducing Balance', repaymentType: 'Monthly', amount: 18000, interestRate: 0, interestPercentage: 12, documentCharge: 0, disbursementDate: day('2026-01-05'),
    topUps: [{ amount: 6000, date: day('2026-02-20') }] };
  const reps = [pay(1, 1120, '2026-02-05'), pay(2, 1715.45, '2026-03-05')];
  assert.equal(round2(calculateLoanProfit(loan, reps)), 290);
  assert.equal(round2(calculateLoanProfit(loan, reps.slice(0, 1))), 120, 'the payment before the top-up: interest on 12,000');
  // Without the top-up date the old replay started from 18,000: 180 + ... (wrong for past periods).
  assert.equal(round2(calculateLoanProfit({ ...loan, topUps: undefined }, reps.slice(0, 1))), 180);
  const replay = math.reducingReplay(12000, 12, loan.topUps, reps);
  assert.deepEqual([replay.remaining, round2(replay.interest)], [15454.55, 290]);
});

test('overdue: a missed period before the top-up is overdue at the old installment', () => {
  const asOf = day('2026-06-10'); // periods 1–5 due by now (Feb..Jun 5)
  const loan = { ...monthlyAfter, status: 'Active' };
  // Periods 1–3 paid; period 4 (due May 5) and 5 (due Jun 5) unpaid; top-up on Apr 20.
  // Period 4 is due after the top-up here, so both at the new installment:
  assert.deepEqual(computeOverdueFromRepayments(loan, firstThree, asOf), { overdueAmount: round2(2 * 5628.57), missedPayments: 2 });
  // Move the top-up after period 4's due date (May 10): period 4 keeps ₹3,900.
  const late = { ...loan, topUps: [{ ...topUp, date: day('2026-05-10') }] };
  const r = computeOverdueFromRepayments(late, firstThree, asOf);
  assert.deepEqual([round2(r.overdueAmount), r.missedPayments], [round2(3900 + 5628.57), 2]);
  // Interest-only on a pre-top-up period: the principal then (amount then ÷ duration = 3,000);
  // after the top-up: installment − interest.
  const io = computeOverdueFromRepayments(late, [...firstThree, pay(4, 900, '2026-05-05', 'interestOnly'), pay(5, 1200, '2026-06-05', 'interestOnly')], asOf);
  assert.deepEqual([round2(io.overdueAmount), io.missedPayments], [round2(3000 + 4428.57), 2]);
});

test('overdue without top-ups: exactly the old rule', () => {
  const loan = { ...monthlyBase, status: 'Active', amount: 30000, interestRate: 900, installmentAmount: 4000 };
  const asOf = day('2026-06-10');
  const reps = [...firstThree, pay(4, 900, '2026-05-05', 'interestOnly')];
  // Period 4 interest-only: amount ÷ duration = 3,000; period 5 missed: the full 4,000.
  for (const t of [undefined, []]) assert.deepEqual(computeOverdueFromRepayments({ ...loan, topUps: t }, reps, asOf), { overdueAmount: 7000, missedPayments: 2 });
});

test('weekly: a missed week before the top-up keeps the old installment; later weeks the new one', () => {
  // 10,000 over 11 weeks (1,000 a week), disbursed Mon 2026-01-05; weeks due Jan 12, 19, 26, Feb 2, 9.
  // Week 1 paid; top-up 5,000 on Jan 28 (after week 3's due date): installment 1,375.
  const loan = { loanType: 'Weekly', repaymentType: 'Weekly', disbursementDate: day('2026-01-05'), duration: 11, status: 'Active', amount: 15000, interestRate: 0, installmentAmount: 1375,
    topUps: [{ amount: 5000, date: day('2026-01-28'), previousInterestRate: 0, previousInstallmentAmount: 1000, newInterestRate: 0, newInstallmentAmount: 1375 }] };
  const reps = [pay(1, 1000, '2026-01-12')];
  const asOf = day('2026-02-10');
  // Weeks 2, 3 (before) at 1,000; weeks 4, 5 (after) at 1,375.
  assert.deepEqual(computeOverdueFromRepayments(loan, reps, asOf), { overdueAmount: 2000 + 2750, missedPayments: 4 });
  const periods = computeLoanDuePeriods({ ...loan, repayments: reps }, { start: new Date(0), end: asOf }, asOf);
  assert.deepEqual(periods.map((p) => [p.period, p.expected]), [[2, 1000], [3, 1000], [4, 1375], [5, 1375]]);
  // The plan for this top-up: weeks 2 and 3 carry 1,000 of principal each, the rest is spread over
  // the 7 weeks due after the top-up: (14,000 − 2,000) ÷ 7 (weekly remaining = 15,000 − 1,000 paid).
  const plan = math.planTopUp({ loan: { ...loan, amount: 10000, remainingAmount: 9000, installmentAmount: 1000 }, repayments: reps, topUpAmount: 5000, date: day('2026-01-28') });
  assert.deepEqual([plan.unpaidPeriods, plan.periodsBeforeTopUp, plan.carriedPrincipal, plan.installmentAmount], [7, 2, 2000, round2(12000 / 7)]);
});

test('schedule dues and expected collections: priced per due date with top-ups, unchanged without', () => {
  const loan = { ...monthlyAfter, status: 'Active', remainingAmount: 31000, topUps: [{ ...topUp, date: day('2026-05-10') }] };
  const asOf = day('2026-06-10');
  const due = computeLoanDuePeriods({ ...loan, repayments: firstThree }, { start: new Date(0), end: asOf }, asOf);
  assert.deepEqual(due.map((p) => [p.period, p.expected]), [[4, 3900], [5, 5628.57]]);
  const noTopUps = { ...loan, topUps: [] };
  // Without top-ups every period expects the current installment (periods 1–3 then look part-paid).
  assert.deepEqual(computeLoanDuePeriods({ ...noTopUps, repayments: firstThree }, { start: new Date(0), end: asOf }, asOf).map((p) => [p.period, p.expected, p.outstanding]),
    [[1, 5628.57, 1728.57], [2, 5628.57, 1728.57], [3, 5628.57, 1728.57], [4, 5628.57, 5628.57], [5, 5628.57, 5628.57]]);
  // Expected collections Feb–Jun: 3 periods before the top-up at 3,900 + May (due 05-05, before May 10) 3,900 + June 5,628.57.
  assert.equal(round2(agg.computeExpectedLoanRepayment([loan], day('2026-01-31'), day('2026-06-30'))), round2(4 * 3900 + 5628.57));
  assert.equal(round2(agg.computeExpectedLoanRepayment([noTopUps], day('2026-01-31'), day('2026-06-30'))), round2(5 * 5628.57));
  // Reducing balance without a fixed installment: interest on what was outstanding then.
  const reducing = { loanType: 'Reducing Balance', repaymentType: 'Monthly', installmentAmount: 0, remainingAmount: 17000, interestPercentage: 12, topUps: [{ amount: 6000, date: day('2026-02-20') }] };
  assert.equal(agg.getMonthlyLoanInstallment(reducing, day('2026-02-05')), 110, 'before the top-up: 11,000 × 1 %');
  assert.equal(agg.getMonthlyLoanInstallment(reducing, day('2026-03-05')), 170);
  assert.equal(agg.getMonthlyLoanInstallment(reducing), 170, 'no date: current');
  assert.equal(agg.getMonthlyLoanInstallment({ ...reducing, topUps: [] }, day('2026-02-05')), 170, 'no top-ups: current');
});

test('top-up plan with a date: unpaid periods due on or before it keep the current installment', () => {
  // 30,000 @ ₹900 over 10 months (3,900), periods 1–3 paid, period 4 (due May 5) missed.
  const loan = { ...monthlyBase, amount: 30000, remainingAmount: 21000, interestRate: 900, installmentAmount: 3900 };
  // Top-up on May 10: period 4 keeps 3,900 (3,000 principal); (31,000 − 3,000) ÷ 6 + 1,200.
  const plan = math.planTopUp({ loan, repayments: firstThree, topUpAmount: 10000, date: day('2026-05-10') });
  assert.deepEqual([plan.unpaidPeriods, plan.periodsBeforeTopUp, plan.carriedPrincipal, plan.interestRate, plan.installmentAmount], [6, 1, 3000, 1200, 5866.67]);
  // On period 4's due date itself: still "on or before" -> kept.
  assert.equal(math.planTopUp({ loan, repayments: firstThree, topUpAmount: 10000, date: day('2026-05-05') }).periodsBeforeTopUp, 1);
  // The day before: every unpaid period is after it -> the D3 spread over 7.
  const early = math.planTopUp({ loan, repayments: firstThree, topUpAmount: 10000, date: day('2026-05-04') });
  assert.deepEqual([early.unpaidPeriods, early.periodsBeforeTopUp, early.installmentAmount], [7, 0, round2(31000 / 7 + 1200)]);
  // No date: the D3 spread over every unpaid period (unchanged).
  assert.equal(math.planTopUp({ loan, repayments: firstThree, topUpAmount: 10000 }).installmentAmount, round2(31000 / 7 + 1200));
  // Every unpaid period already due: refused.
  assert.throws(() => math.planTopUp({ loan, repayments: firstThree, topUpAmount: 10000, date: day('2026-12-01') }), (e) => e instanceof math.TopUpError && e.status === 409);
});
