// Run with: node tests/test-monthly-aggregations.js. No database connection or writes.
// Monthly expected vs collected for past months (dashboard Trends and Monthly collections):
// loans that have since been completed or marked Non-Recoverable still count in the months
// their instalments were due, and the 6-month trend agrees with the single-month figures.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');
const { NextRequest } = require('next/server');
const { trailingMonths, parseEndMonth } = require('../lib/monthWindow');
const { calculateChitCommissionTrends } = require('../lib/chitCommission');

const day = (iso) => new Date(`${iso}T00:00:00.000Z`);
let db = { loans: [], repayments: [], funds: [], contributions: [] };
let GET;
const originalLoad = Module._load;
try {
  Module._load = function (request, parent, isMain) {
    if (request.endsWith('/lib/auth')) return { getCurrentUserId: async () => 42 };
    if (request.endsWith('/lib/prisma')) return { __esModule: true, default: {
      loan: { findMany: async ({ where }) => {
        assert.equal(where.createdById, 42);
        return db.loans.filter((l) => where.status.in.includes(l.status) && l.disbursementDate <= where.disbursementDate.lte);
      } },
      repayment: { findMany: async ({ where }) => db.repayments.filter((r) => where.loanId.in.includes(r.loanId)) },
      chitFund: { findMany: async () => db.funds ?? [] },
      contribution: { findMany: async () => db.contributions ?? [] },
    } };
    return originalLoad.call(this, request, parent, isMain);
  };
  GET = require('../app/api/transactions/aggregations/route').GET;
} finally { Module._load = originalLoad; }

const get = async (query) => {
  const response = await GET(new NextRequest(`http://localhost/api/transactions/aggregations?${query}`));
  return { status: response.status, body: await response.json() };
};
const pad = (n) => String(n).padStart(2, '0');
const month = async (m, lastDay) => (await get(`startDate=2026-${pad(m)}-01&endDate=2026-${pad(m)}-${lastDay}`)).body;
const figures = (a) => [a.expectedLoanRepayment, a.actualLoanRepayment, a.closedLoanShortfall];

// ₹1,000 a month due on the 10th: period 1 = Feb … period 6 = Jul 2026.
const loan = (over) => ({
  id: 1, status: 'Active', loanType: 'Monthly', repaymentType: 'Monthly', disbursementDate: day('2026-01-10'), duration: 6,
  installmentAmount: 1000, amount: 6000, interestRate: 0, remainingAmount: 0, interestPercentage: null, nonRecoverableAt: null, topUps: [], ...over,
});
const pay = (period, amount, paidDate, loanId = 1) => ({ loanId, period, amount, paidDate: day(paidDate) });

test('a completed loan counts in the month its instalment was due, even if paid in another month', async () => {
  db = { loans: [loan({ status: 'Completed' })], repayments: [
    pay(1, 1000, '2026-02-10'), pay(2, 1000, '2026-04-02'), pay(3, 1000, '2026-04-10'),
    pay(4, 1000, '2026-05-10'), pay(5, 1000, '2026-06-10'), pay(6, 1000, '2026-06-11'),
  ] };
  assert.deepEqual(figures(await month(3, 31)), [1000, 1000, 0], 'March, paid on 2 April');
  assert.deepEqual(figures(await month(7, 31)), [1000, 1000, 0], 'July, paid in June');
  assert.deepEqual(figures(await month(8, 31)), [0, 0, 0], 'after the term');
});

test('a loan paid off early owes nothing after its last payment', async () => {
  db = { loans: [loan({ status: 'Completed' })], repayments: [pay(1, 1000, '2026-02-10'), pay(3, 5000, '2026-04-10')] };
  assert.deepEqual(figures(await month(3, 31)), [1000, 0, 1000], 'missed before the pay-off');
  assert.deepEqual(figures(await month(4, 30)), [1000, 5000, 0]);
  assert.deepEqual(figures(await month(5, 31)), [0, 0, 0], 'never owed');
});

test('a Non-Recoverable loan counts up to the day it was marked', async () => {
  db = { loans: [loan({ status: 'Non-Recoverable', remainingAmount: 4000, nonRecoverableAt: new Date('2026-04-20T08:00:00Z') })],
    // Recovery receipts (period 0) are not instalments.
    repayments: [pay(1, 1000, '2026-02-10'), pay(2, 400, '2026-03-10'), pay(0, 700, '2026-05-15')] };
  assert.deepEqual(figures(await month(2, 28)), [1000, 1000, 0]);
  assert.deepEqual(figures(await month(3, 31)), [1000, 400, 600]);
  assert.deepEqual(figures(await month(4, 30)), [1000, 0, 1000]);
  assert.deepEqual(figures(await month(5, 31)), [0, 0, 0]);
});

test('an active loan is unchanged: every instalment counts, none as closed', async () => {
  db = { loans: [loan({ remainingAmount: 5000 })], repayments: [pay(1, 1000, '2026-02-10')] };
  assert.deepEqual(figures(await month(2, 28)), [1000, 1000, 0]);
  assert.deepEqual(figures(await month(6, 30)), [1000, 0, 0]);
});

test('a paid-off reducing balance loan expects what was paid (no balance left to price it on)', async () => {
  db = { loans: [loan({ status: 'Completed', loanType: 'Reducing Balance', installmentAmount: 0, interestPercentage: 12 })],
    repayments: [pay(1, 60, '2026-02-10'), pay(2, 6060, '2026-03-10')] };
  assert.deepEqual(figures(await month(2, 28)), [60, 60, 0]);
});

test('an instalment due on the last day, whatever its time, is in the month', async () => {
  db = { loans: [loan({ disbursementDate: new Date('2026-01-30T09:30:00Z') })], repayments: [] };
  assert.equal((await month(4, 30)).expectedLoanRepayment, 1000);
});

test('the 6-month trend ends with endMonth and agrees with the single months', async () => {
  db = { loans: [
    loan({ status: 'Completed' }),
    loan({ id: 2, status: 'Non-Recoverable', nonRecoverableAt: day('2026-04-20') }),
    loan({ id: 3 }),
  ], repayments: [pay(1, 1000, '2026-02-10'), pay(2, 1000, '2026-04-02'), pay(3, 4000, '2026-04-10'), pay(1, 1000, '2026-02-10', 2), pay(1, 500, '2026-02-12', 3)] };
  const { months } = (await get('months=6&endMonth=2026-07')).body;
  assert.equal(months.length, 6);
  const single = [];
  for (const [m, last] of [[2, 28], [3, 31], [4, 30], [5, 31], [6, 30], [7, 31]]) single.push(figures(await month(m, last)));
  assert.deepEqual(months.map(figures), single);
  for (const bad of ['2026-13', '2026-7', 'abc']) assert.equal((await get(`months=6&endMonth=${bad}`)).status, 400);
});

test('unpaid contributions of a completed fund are reported apart from an active one', async () => {
  const fund = (id, status) => ({ id, status, startDate: day('2026-02-05'), duration: 5, monthlyContribution: 500, firstMonthContribution: null, members: [{ id: 1 }, { id: 2 }] });
  db = { loans: [], repayments: [], funds: [fund(1, 'Active'), fund(2, 'Completed')],
    contributions: [{ chitFundId: 1, month: 2, amount: 500 }, { chitFundId: 2, month: 2, amount: 800 }] };
  const march = await month(3, 31);
  assert.deepEqual([march.expectedChitContribution, march.actualChitContribution, march.closedChitShortfall], [2000, 1300, 200]);
});

test('month windows cross years and mark only the real current month', () => {
  const now = new Date(2026, 11, 29);
  assert.deepEqual(trailingMonths(3, '2026-01', now).map((m) => [m.key, m.isCurrent]), [['2025-11', false], ['2025-12', false], ['2026-01', false]]);
  assert.deepEqual(trailingMonths(2, null, now).map((m) => [m.key, m.isCurrent]), [['2026-11', false], ['2026-12', true]]);
  assert.equal(trailingMonths(1, '2028-02', now)[0].end.getDate(), 29);
  assert.equal(parseEndMonth(null), null);
  assert.equal(parseEndMonth('2026-00'), undefined);
});

test('commission for a past window moves the months, not the all-time summary', () => {
  const fund = { monthlyContribution: 1000, duration: 3, chitFundType: 'Fixed', currentMonth: 2, status: 'Active',
    fixedAmounts: [1, 2, 3].map((m) => ({ month: m, amount: 2500 })), contributions: [], members: [{ id: 1 }, { id: 2 }, { id: 3 }], auctionBookings: [],
    auctions: [{ amount: 2500, month: 1, date: '2026-03-15', winnerId: 1 }, { amount: 2800, month: 2, date: '2026-09-15', winnerId: 2 }] };
  const now = new Date(2026, 9, 8);
  const current = calculateChitCommissionTrends([fund], 6, now);
  const past = calculateChitCommissionTrends([fund], 6, now, '2026-04');
  assert.deepEqual(past.summary, current.summary);
  assert.deepEqual([past.months[0].key, past.months[5].key], ['2025-11', '2026-04']);
  assert.deepEqual([past.months[4].commission, past.months.reduce((s, m) => s + m.auctionCount, 0)], [500, 1]);
  assert.equal(past.months[5].label, 'Apr');
  assert.equal(current.months[5].label, 'This month');
});
