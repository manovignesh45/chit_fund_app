// Run with: node tests/test-amount-flow-tally.js. No database connection or writes.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { computeAmountFlowTally, matchDocumentCharges, linkLoanEntries } = require('../lib/amountFlowTally');
const { calculateTotalFinancialMetrics, calculatePeriodFinancialMetrics, loanCashGiven } = require('../lib/centralizedFinancialCalculations');

const rowOf = (tally, key) => tally.rows.find((r) => r.key === key);
const day = '2026-03-19T00:00:00.000Z';

// A small book: invested 50,000; contributions 30,000; repayments 12,000;
// payouts 40,000; one loan of 20,000 with no document charge.
const base = {
  investedNet: 50000,
  records: { contributions: 30000, repayments: 12000, auctionPayouts: 40000, loanAmounts: 20000, documentCharges: 0 },
  ledgerByType: { CHIT_CONTRIBUTION: 30000, LOAN_REPAYMENT: 12000, AUCTION_PAYOUT: 40000, LOAN_DISBURSEMENT: 20000, PARTNER_TO_PARTNER: 9000 },
  ledgerBalance: 32000,
  runningBalance: 32000,
  loans: [{ id: 1, borrower: 'Asha', amount: 20000, documentCharge: 0, disbursementTransactionDate: day, ledgerDisbursed: 20000 }],
  documentCharges: [],
};

test('fully tallied: records, ledger and balance agree', () => {
  const t = computeAmountFlowTally(base);
  // 50,000 + 30,000 + 12,000 − 40,000 − 20,000
  assert.equal(t.recordsExpectedBalance, 32000);
  assert.equal(t.ledgerComputedBalance, 32000);
  assert.equal(t.ledgerBalance, 32000);
  assert.equal(t.difference, 0);
  assert.equal(t.tallied, true);
  assert.deepEqual(t.moneyIn, { records: 92000, ledger: 92000 });
  assert.deepEqual(t.moneyOut, { records: 60000, ledger: 60000 });
  assert.equal(t.ledgerComputedDifference, 0);
  assert.equal(t.runningBalanceDifference, 0);
  for (const r of t.rows) assert.equal(r.difference, 0, r.key);
  // Partner transfers do not move the total, so they get no row.
  assert.equal(t.rows.some((r) => r.key.includes('PARTNER_TO_PARTNER')), false);
  assert.deepEqual(rowOf(t, 'invested'), { key: 'invested', label: 'Invested (net)', direction: 'in', records: 50000, ledger: 50000, difference: 0 });
  assert.deepEqual(t.loanDetails, []);
  assert.deepEqual(t.unmatchedDocumentCharges, []);
});

test('double-counted document charge: disbursement = amount − doc plus a DOCUMENT_CHARGE entry', () => {
  // Loan 20,700 with doc 700: borrower got 20,000; the ledger also took 700 in as cash.
  const t = computeAmountFlowTally({
    ...base,
    records: { ...base.records, loanAmounts: 20700, documentCharges: 700 },
    ledgerByType: { ...base.ledgerByType, LOAN_DISBURSEMENT: 20000, DOCUMENT_CHARGE: 700 },
    ledgerBalance: 32700,
    runningBalance: 32700,
    loans: [{ id: 20, borrower: 'Sarath', amount: 20700, documentCharge: 700, disbursementTransactionDate: day, ledgerDisbursed: 20000 }],
    documentCharges: [{ id: 436, amount: 700, date: day, note: 'Document charge for loan to Sarath' }],
  });
  assert.equal(t.recordsExpectedBalance, 32000);
  assert.equal(t.ledgerBalance, 32700);
  assert.equal(t.difference, 700); // the ledger holds 700 the records never received
  assert.equal(t.tallied, false);
  // The gap shows on the disbursement row: the ledger paid out 20,000, not the gross 20,700.
  assert.deepEqual(rowOf(t, 'loanDisbursements'), {
    key: 'loanDisbursements', label: 'Loans disbursed (full amount)', direction: 'out', records: 20700, ledger: 20000, difference: 700,
  });
  assert.deepEqual(rowOf(t, 'documentCharges'), {
    key: 'documentCharges', label: 'Document charges (kept back from loans)', direction: 'in', records: 700, ledger: 700, difference: 0,
  });
  assert.equal(t.loanDetails.length, 1);
  assert.deepEqual(t.loanDetails[0], {
    id: 20, borrower: 'Sarath', amount: 20700, documentCharge: 700, cashGiven: 20000,
    ledgerDisbursed: 20000, ledgerDocumentCharge: 700, documentChargeTransactionId: 436, hasCorrections: false, difference: 700,
  });
  assert.deepEqual(t.unmatchedDocumentCharges, []);
});

test('old-style loan: disbursement = full amount, no document-charge entry', () => {
  // Loan 25,000 with doc 1,500: the borrower got 23,500 but the ledger paid out 25,000.
  const t = computeAmountFlowTally({
    ...base,
    records: { ...base.records, loanAmounts: 25000, documentCharges: 1500 },
    ledgerByType: { ...base.ledgerByType, LOAN_DISBURSEMENT: 25000 },
    ledgerBalance: 27000,
    runningBalance: 27000,
    loans: [{ id: 3, borrower: 'Arun', amount: 25000, documentCharge: 1500, disbursementTransactionDate: day, ledgerDisbursed: 25000 }],
  });
  assert.equal(t.recordsExpectedBalance, 28500); // 92,000 − 40,000 − 23,500
  assert.equal(t.difference, -1500);
  const out = rowOf(t, 'loanDisbursements');
  assert.equal(out.records, 25000);
  assert.equal(out.ledger, 25000);
  assert.equal(out.difference, 0); // the gross disbursement is right
  const doc = rowOf(t, 'documentCharges');
  assert.equal(doc.records, 1500);
  assert.equal(doc.ledger, 0);
  assert.equal(doc.difference, -1500); // in row: the charge kept back was never entered
  assert.equal(t.loanDetails.length, 1);
  assert.equal(t.loanDetails[0].difference, -1500);
  assert.equal(t.loanDetails[0].ledgerDocumentCharge, null);
});

test('gross-recorded loan: disbursement = full amount plus a DOCUMENT_CHARGE entry tallies', () => {
  // Loan 30,000 with doc 1,000: borrower got 29,000; ledger −30,000 + 1,000 = −29,000.
  const t = computeAmountFlowTally({
    ...base,
    records: { ...base.records, loanAmounts: 30000, documentCharges: 1000 },
    ledgerByType: { ...base.ledgerByType, LOAN_DISBURSEMENT: 30000, DOCUMENT_CHARGE: 1000 },
    ledgerBalance: 23000,
    runningBalance: 23000,
    loans: [{ id: 30, borrower: 'Kavin', amount: 30000, documentCharge: 1000, disbursementTransactionDate: day, ledgerDisbursed: 30000 }],
    documentCharges: [{ id: 501, amount: 1000, date: day, note: 'Document charge for loan to Kavin' }],
  });
  assert.equal(t.recordsExpectedBalance, 23000); // 92,000 + 1,000 − 40,000 − 30,000
  assert.equal(t.difference, 0);
  assert.equal(t.tallied, true);
  for (const r of t.rows) assert.equal(r.difference, 0, r.key);
  assert.deepEqual(t.loanDetails, []);
  assert.deepEqual(t.unmatchedDocumentCharges, []);
});

test('net-recorded loan with no charge entry is listed with a zero difference', () => {
  // Loan 10,500 with doc 500 entered as a single 10,000 disbursement: cash is right, shape is not.
  const t = computeAmountFlowTally({
    ...base,
    records: { ...base.records, loanAmounts: 10500, documentCharges: 500 },
    ledgerByType: { ...base.ledgerByType, LOAN_DISBURSEMENT: 10000 },
    ledgerBalance: 42000,
    runningBalance: 42000,
    loans: [{ id: 7, borrower: 'Devi', amount: 10500, documentCharge: 500, disbursementTransactionDate: day, ledgerDisbursed: 10000 }],
  });
  assert.equal(t.difference, 0);
  assert.equal(rowOf(t, 'loanDisbursements').difference, 500);
  assert.equal(rowOf(t, 'documentCharges').difference, -500);
  assert.deepEqual(t.loanDetails.map((l) => [l.id, l.difference]), [[7, 0]]);
});

test('other ledger entries (expense) get their own row with no records', () => {
  const t = computeAmountFlowTally({
    ...base,
    ledgerByType: { ...base.ledgerByType, expense: 2500, transfer: 4000, mystery: 99 },
    ledgerBalance: 29500,
    runningBalance: 29500,
  });
  const expense = rowOf(t, 'other:expense');
  assert.deepEqual(expense, { key: 'other:expense', label: 'Expenses', direction: 'out', records: 0, ledger: 2500, difference: -2500 });
  // Transfers and unknown types do not move the total balance.
  assert.equal(rowOf(t, 'other:transfer'), undefined);
  assert.equal(rowOf(t, 'other:mystery'), undefined);
  assert.equal(t.ledgerComputedBalance, 29500);
  assert.equal(t.difference, -2500);
  assert.equal(t.rows.reduce((s, r) => s + r.difference, 0), t.difference, 'row differences add up to the headline');
});

test('stale running balance is reported separately from the records difference', () => {
  const t = computeAmountFlowTally({ ...base, runningBalance: 35400 });
  assert.equal(t.tallied, true);
  assert.equal(t.runningBalance, 35400);
  assert.equal(t.runningBalanceDifference, 3400);
  // A partner-balance total that the per-type sums do not explain (e.g. an entry with no partner).
  const u = computeAmountFlowTally({ ...base, ledgerBalance: 31000, runningBalance: 31000 });
  assert.equal(u.ledgerComputedBalance, 32000);
  assert.equal(u.ledgerComputedDifference, 1000);
  assert.equal(u.difference, -1000);
  assert.equal(computeAmountFlowTally({ ...base, runningBalance: null }).runningBalanceDifference, null);
});

test('the user\'s book: −2,300 from two double-counted and four old-style loans', () => {
  const loans = [
    { id: 3, borrower: 'Arunkumar', amount: 25000, documentCharge: 1500, disbursementTransactionDate: '2024-11-11', ledgerDisbursed: 25000 },
    { id: 5, borrower: 'Bhuvanesh', amount: 26000, documentCharge: 1000, disbursementTransactionDate: '2025-01-12', ledgerDisbursed: 26000 },
    { id: 8, borrower: 'Sarath', amount: 15000, documentCharge: 500, disbursementTransactionDate: '2025-01-11', ledgerDisbursed: 15000 },
    { id: 10, borrower: 'Sarath', amount: 20000, documentCharge: 1000, disbursementTransactionDate: '2025-05-06', ledgerDisbursed: 20000 },
    { id: 16, borrower: 'Arunkumar', amount: 30000, documentCharge: 1000, disbursementTransactionDate: '2025-12-04', ledgerDisbursed: 29000 },
    { id: 20, borrower: 'Sarath', amount: 20700, documentCharge: 700, disbursementTransactionDate: '2026-03-19', ledgerDisbursed: 20000 },
    { id: 9, borrower: 'Mano', amount: 40000, documentCharge: 0, disbursementTransactionDate: '2025-04-15', ledgerDisbursed: 40000 },
  ];
  const t = computeAmountFlowTally({
    investedNet: 94624,
    records: { contributions: 1451150, repayments: 357000, auctionPayouts: 1462800, loanAmounts: 389700, documentCharges: 5700 },
    ledgerByType: { CHIT_CONTRIBUTION: 1451150, LOAN_REPAYMENT: 357000, AUCTION_PAYOUT: 1462800, LOAN_DISBURSEMENT: 388000, DOCUMENT_CHARGE: 1700, PARTNER_TO_PARTNER: 1553260 },
    ledgerBalance: 53674,
    runningBalance: 53674,
    loans,
    documentCharges: [
      { id: 291, amount: 1000, date: '2025-12-04', note: 'Document charge for loan to Arunkumar' },
      { id: 436, amount: 700, date: '2026-03-19', note: 'Document charge for loan to Sarath' },
    ],
  });
  assert.equal(t.recordsExpectedBalance, 55974);
  assert.equal(t.ledgerComputedBalance, 53674);
  assert.equal(t.difference, -2300);
  // Records: 389,700 gross out (176,700 from the loans above + 213,000 from loans without a
  // charge, not listed), 5,700 kept back: net 384,000 cash given.
  assert.equal(rowOf(t, 'loanDisbursements').difference, 1700); // 16 and 20 were entered net
  assert.equal(rowOf(t, 'documentCharges').difference, -4000); // 3, 5, 8, 10 have no charge entry
  assert.deepEqual(t.loanDetails.map((l) => [l.id, l.difference]), [[3, -1500], [5, -1000], [8, -500], [10, -1000], [16, 1000], [20, 700]]);
  assert.equal(t.loanDetails.reduce((s, l) => s + l.difference, 0), -2300);
});

test('document-charge matching needs date, amount and borrower; leftovers are listed', () => {
  const loans = [{ id: 1, borrower: 'Sarath', amount: 20700, documentCharge: 700, disbursementTransactionDate: day, ledgerDisbursed: 20000 }];
  const charges = [
    { id: 10, amount: 700, date: '2026-03-20', note: 'Document charge for loan to Sarath' }, // other day
    { id: 11, amount: 700, date: day, note: 'Document charge for loan to Arun' }, // other borrower
    { id: 12, amount: 700, date: day, note: 'Document charge for loan to Sarath' },
  ];
  const { byLoan, unmatched } = matchDocumentCharges(loans, charges);
  assert.equal(byLoan.get(1).id, 12);
  assert.deepEqual(unmatched.map((c) => c.id), [10, 11]);
});

test('document-charge matching survives a renamed borrower when the entry is linked to the disbursement', () => {
  const at = (ms) => new Date(Date.parse('2026-03-19T10:00:00.000Z') + ms);
  const loans = [
    { id: 1, borrower: 'Sarath Kumar', amount: 20700, documentCharge: 700, disbursementTransactionDate: day, disbursementCreatedAt: at(0), disbursementPartnerId: 1, ledgerDisbursed: 20700 },
    { id: 2, borrower: 'Arun', amount: 20700, documentCharge: 700, disbursementTransactionDate: day, disbursementCreatedAt: at(60000), disbursementPartnerId: 1, ledgerDisbursed: 20700 },
  ];
  const charges = [
    { id: 12, amount: 700, date: day, createdAt: at(60004), partnerId: 1, note: 'Document charge for loan to Arun' },
    { id: 11, amount: 700, date: day, createdAt: at(3), partnerId: 1, note: 'Document charge for loan to Sarath' }, // old name
  ];
  const { byLoan, unmatched } = matchDocumentCharges(loans, charges);
  assert.deepEqual([byLoan.get(1).id, byLoan.get(2).id, unmatched.length], [11, 12, 0]);
});

// ---------------------------------------------------------------------------
// Ledger corrections (lib/ledger): entries linked to their loan by Transaction.loanId
// ---------------------------------------------------------------------------

// Loan #50 for Kavin: 30,000 disbursed (entry #100, linked), document charge 1,000 (entry #200).
const kavin = (extra = {}) => ({
  id: 50, borrower: 'Kavin', amount: 30000, documentCharge: 1000, disbursementTransactionDate: day,
  disbursementTransactionId: 100, ledgerDisbursed: 30000, ...extra,
});
const disb = (id, amount, extra = {}) => ({ id, amount, loanId: 50, reversesId: null, entryKind: null, ...extra });
const charge = (id, amount, extra = {}) => ({ id, amount, date: day, note: 'Document charge for loan to Kavin', loanId: 50, reversesId: null, entryKind: null, ...extra });
// Book around one loan: invested 50,000; balance = 50,000 − disbursed + charges.
const book = (loan, loanEntries, documentCharges) => {
  const disbursed = loanEntries.reduce((s, e) => s + e.amount, 0);
  const charges = documentCharges.reduce((s, c) => s + c.amount, 0);
  return computeAmountFlowTally({
    investedNet: 50000,
    records: { contributions: 0, repayments: 0, auctionPayouts: 0, loanAmounts: loan.amount, documentCharges: loan.documentCharge },
    ledgerByType: { LOAN_DISBURSEMENT: disbursed, DOCUMENT_CHARGE: charges },
    ledgerBalance: 50000 - disbursed + charges,
    runningBalance: 50000 - disbursed + charges,
    loans: [loan],
    loanEntries,
    documentCharges,
  });
};

test('top-up: the loan amount is original + top-ups, and so is the linked ledger disbursement', () => {
  const t = book(kavin({ amount: 40000 }), [disb(100, 30000), disb(101, 10000, { entryKind: 'TOPUP' })], [charge(200, 1000)]);
  assert.equal(t.tallied, true);
  assert.equal(rowOf(t, 'loanDisbursements').difference, 0);
  assert.deepEqual(t.loanDetails, []);

  // Without the top-up entry (an edit that changed only the record), the loan shows the gap.
  const gap = book(kavin({ amount: 40000 }), [disb(100, 30000)], [charge(200, 1000)]);
  assert.equal(rowOf(gap, 'loanDisbursements').difference, 10000);
  assert.deepEqual(gap.loanDetails.map((l) => [l.id, l.ledgerDisbursed, l.difference, l.hasCorrections]), [[50, 30000, 10000, false]]);
});

test('adjustments up and down are summed into the loan\'s disbursement and document charge', () => {
  const up = book(kavin({ amount: 40000, documentCharge: 1500 }),
    [disb(100, 30000), disb(102, 10000, { entryKind: 'ADJUSTMENT' })],
    [charge(200, 1000), charge(201, 500, { entryKind: 'ADJUSTMENT' })]);
  assert.equal(up.tallied, true);
  assert.deepEqual(up.loanDetails, []);

  const down = book(kavin({ amount: 25000, documentCharge: 800 }),
    [disb(100, 30000), disb(102, -5000, { entryKind: 'ADJUSTMENT' })],
    [charge(200, 1000), charge(201, -200, { entryKind: 'ADJUSTMENT' })]);
  assert.equal(down.tallied, true);
  assert.deepEqual(down.loanDetails, []);
  assert.equal(rowOf(down, 'loanDisbursements').ledger, 25000);
  assert.equal(rowOf(down, 'documentCharges').ledger, 800);
});

test('reversal pairs net to zero; a re-posted disbursement counts once', () => {
  // Disbursement date changed: #100 reversed by #103, then posted again as #104.
  const entries = [disb(100, 30000), disb(103, -30000, { reversesId: 100, entryKind: 'REVERSAL' }), disb(104, 30000)];
  const t = book(kavin(), entries, [charge(200, 1000)]);
  assert.equal(t.tallied, true);
  assert.deepEqual(t.loanDetails, []);
  assert.deepEqual(linkLoanEntries([kavin()], entries, []).disbursed.get(50), { amount: 30000, ids: [100, 103, 104], corrections: true });

  // Same, with an original that was never linked (no loanId): found through Loan.transactionId,
  // and its reversal through reversesId.
  const unlinked = [disb(100, 30000, { loanId: null }), disb(103, -30000, { loanId: null, reversesId: 100, entryKind: 'REVERSAL' }), disb(104, 30000)];
  assert.equal(linkLoanEntries([kavin()], unlinked, []).disbursed.get(50).amount, 30000);

  // Document charge reversed and entered again at the corrected amount.
  const charges = [charge(200, 1000), charge(205, -1000, { reversesId: 200, entryKind: 'REVERSAL' }), charge(206, 1200)];
  const t2 = book(kavin({ documentCharge: 1200 }), [disb(100, 30000)], charges);
  assert.equal(t2.tallied, true);
  assert.deepEqual(t2.loanDetails, []);
  assert.deepEqual(t2.unmatchedDocumentCharges, []);
});

test('a fully reversed loan entry shows a mismatch with a zero ledger amount, not "no entry"', () => {
  const t = book(kavin(), [disb(100, 30000), disb(103, -30000, { reversesId: 100, entryKind: 'REVERSAL' })], [charge(200, 1000)]);
  assert.deepEqual(t.loanDetails.map((l) => [l.ledgerDisbursed, l.ledgerDocumentCharge, l.difference, l.hasCorrections]), [[0, 1000, 30000, true]]);
});

test('a linked document charge that differs from the loan\'s charge is listed', () => {
  const t = book(kavin(), [disb(100, 30000)], [charge(200, 500)]);
  assert.deepEqual(t.loanDetails.map((l) => [l.id, l.ledgerDocumentCharge, l.documentChargeTransactionId, l.difference]), [[50, 500, 200, -500]]);
});

test('without linked entries the loan falls back to Loan.transaction and the matcher', () => {
  // Older data: no loanId anywhere; the disbursement entry is not in loanEntries (another type).
  const loan = kavin({ disbursementTransactionId: 99 });
  const t = book(loan, [], [charge(200, 1000, { loanId: null })]);
  // ledgerByType from the helper is 0 here; the loan detail still uses Loan.transaction's amount.
  assert.deepEqual(t.loanDetails, []);
  assert.deepEqual(t.unmatchedDocumentCharges, []);
  const linked = linkLoanEntries([loan], [], [charge(200, 1000, { loanId: null })]);
  assert.deepEqual(linked.disbursed.get(50), { amount: 30000, ids: [99], corrections: false });
  assert.equal(linked.documentCharges.size, 0);
  assert.deepEqual(linked.unlinkedCharges.map((c) => c.id), [200]);
});

test('unlinked reversal pairs never reach the matcher; linked loans are left out of matching', () => {
  const loans = [
    kavin({ id: 1, borrower: 'Sarath', disbursementTransactionId: 11, documentCharge: 0, amount: 20000 }),
    kavin({ id: 2, borrower: 'Sarath', disbursementTransactionId: 12, documentCharge: 700, amount: 20700 }),
    kavin({ id: 3, borrower: 'Sarath', disbursementTransactionId: 13, documentCharge: 700, amount: 20700 }),
  ];
  const charges = [
    // A hand-entered charge and its reversal: they net to zero and belong to no loan.
    { id: 30, amount: 700, date: day, note: 'Document charge for loan to Sarath', loanId: null, reversesId: null },
    { id: 31, amount: -700, date: day, note: 'Reversal of #30: duplicate', loanId: null, reversesId: 30, entryKind: 'REVERSAL' },
    // Loan 3's charge is linked; loan 2's is not, and would be ambiguous with loan 3 by name alone.
    { id: 32, amount: 700, date: day, note: 'Document charge for loan to Sarath', loanId: 3, reversesId: null },
    { id: 33, amount: 700, date: day, note: 'Document charge for loan to Sarath', loanId: null, reversesId: null },
  ];
  const linked = linkLoanEntries(loans, [disb(11, 20000, { loanId: 1 }), disb(12, 20700, { loanId: 2 }), disb(13, 20700, { loanId: 3 })], charges);
  assert.deepEqual([...linked.documentCharges.keys()], [3]);
  assert.deepEqual(linked.unlinkedCharges.map((c) => c.id), [33]);
  const t = computeAmountFlowTally({
    investedNet: 100000,
    records: { contributions: 0, repayments: 0, auctionPayouts: 0, loanAmounts: 61400, documentCharges: 1400 },
    ledgerByType: { LOAN_DISBURSEMENT: 61400, DOCUMENT_CHARGE: 1400 },
    ledgerBalance: 40000,
    loans,
    loanEntries: [disb(11, 20000, { loanId: 1 }), disb(12, 20700, { loanId: 2 }), disb(13, 20700, { loanId: 3 })],
    documentCharges: charges,
  });
  assert.equal(t.tallied, true);
  assert.deepEqual(t.loanDetails, []);
  assert.deepEqual(t.unmatchedDocumentCharges, []);
});

test('cash outflow counts the cash given (amount − document charge); profit still counts the charge', () => {
  const loan = { id: 1, amount: 10000, documentCharge: 500, loanType: 'Monthly', repaymentType: 'Monthly',
    interestRate: 0, remainingAmount: 10000, disbursementDate: new Date('2026-08-01'), repayments: [] };
  assert.equal(loanCashGiven(loan), 9500);
  const total = calculateTotalFinancialMetrics([loan], []);
  assert.equal(total.loanOutflow, 9500);
  assert.equal(total.loanPrincipalDisbursed, 10000);
  assert.equal(total.totalCashOutflow, 9500);
  assert.equal(total.documentCharges, 500);
  assert.equal(total.loanProfit, 500);
  assert.equal(total.loanRemainingAmount, 10000);
  const period = calculatePeriodFinancialMetrics([loan], [], [{ id: 1, amount: 10000, documentCharge: 500 }], {
    startDate: new Date('2026-08-01'), endDate: new Date('2026-08-31'),
  });
  assert.equal(period.loanOutflow, 9500);
  assert.equal(period.loanPrincipalDisbursed, 10000);
  assert.equal(period.totalCashOutflow, 9500);
  assert.equal(period.documentCharges, 500);
});
