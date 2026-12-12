// node tests/test-ledger-edits.js [--integration]   (AUDIT_TEST_DB=<throwaway db>)
// Money edits post adjustments (plan: ~/.claude/plans/ledger-corrections-plan.md, Phase 3). A posted
// ledger entry is never changed: a loan top-up is a TOPUP entry from the active partner plus a
// LoanTopUp row; "Correct amount", a document charge or contribution / auction amount change posts
// an ADJUSTMENT for the difference; a date change reverses the original entries and appends them
// again on the new date. Money edits need a reason (decision D4).
//
// Without --integration only the pure top-up math (lib/loanTopUp.ts) runs. With it, every case
// calls the real route handlers (signed auth cookie) and checks:
//   - the per-record ledger sum equals the record amount (the tally identity);
//   - the stored running balances equal an entry-order replay (no drift);
//   - the audit rows carry the action and the reason, and no ledger row is updated or deleted.
// Integration only targets the disposable local PostgreSQL instance (AUDIT_TEST_DB, made by
// ~/.cache/chit-fund-ui-standard/make-test-db.sh); it never uses the application DATABASE_URL.
// Raw-client fixture writes are source='db' rows on purpose, so run-audit-suite.sh runs it after
// test-audit-no-db-source.js.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');

if (integration) {
  const DB_NAME = process.env.AUDIT_TEST_DB || 'ledger_edits';
  if (!/^[a-z0-9_]+$/.test(DB_NAME) || ['chit_recovery', 'ui_baseline', 'postgres', 'microfinance'].includes(DB_NAME) || DB_NAME.includes('prod')) {
    console.error(`test-ledger-edits: refusing database ${JSON.stringify(DB_NAME)}`);
    process.exit(1);
  }
  process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
  process.env.JWT_SECRET = 'ledger-edits-test-secret';
}
require('ts-node/register/transpile-only');

const math = require('../lib/loanTopUp');
const round2 = (n) => Math.round(n * 100) / 100;

// ------------------------------------------------------------------------------- pure math

test('top-up math: monthly (D3 example: 30,000 @ ₹900 -> 40,000 @ ₹1,200)', () => {
  assert.equal(math.prefillTopUpInterest(900, 30000, 40000), 1200);
  assert.equal(math.prefillTopUpInterest(850, 30000, 35000), 992, 'whole rupees');
  assert.equal(math.prefillTopUpInterest(500, 0, 1000), 500, 'no old amount: interest unchanged');
  const loan = { loanType: 'Monthly', repaymentType: 'Monthly', amount: 30000, remainingAmount: 24000, interestRate: 900, duration: 10, installmentAmount: 3900 };
  const repayments = [{ period: 1, amount: 3900, paymentType: 'REGULAR' }, { period: 2, amount: 3900, paymentType: 'REGULAR' }, { period: 2, amount: 100, paymentType: 'REGULAR' }];
  const plan = math.planTopUp({ loan, repayments, topUpAmount: 10000 });
  assert.deepEqual(
    [plan.kind, plan.newAmount, plan.newRemaining, plan.unpaidPeriods, plan.interestRate, plan.suggestedInstallment, plan.installmentAmount],
    ['monthly', 40000, 34000, 8, 1200, 5450, 5450]);
  const custom = math.planTopUp({ loan, repayments, topUpAmount: 10000, interestRate: 1000, installmentAmount: 5300 });
  assert.deepEqual([custom.interestRate, custom.suggestedInstallment, custom.installmentAmount], [1000, 5250, 5300], 'overrides kept; suggestion uses the typed interest');
  // Interest-only payments do not settle a period.
  assert.equal(math.unpaidPeriods(loan, [{ period: 1, amount: 900, paymentType: 'interestOnly' }]), 10);
});

test('top-up math: weekly (no interest, paid over duration − 1 weeks)', () => {
  const loan = { loanType: 'Weekly', repaymentType: 'Weekly', amount: 10000, remainingAmount: 8000, interestRate: 0, duration: 11, installmentAmount: 1000 };
  const repayments = [{ period: 1, amount: 1000, paymentType: 'REGULAR' }, { period: 2, amount: 1000, paymentType: 'REGULAR' }];
  assert.equal(math.paymentPeriods(loan), 10);
  const plan = math.planTopUp({ loan, repayments, topUpAmount: 5000, interestRate: 999 });
  assert.deepEqual([plan.kind, plan.newAmount, plan.newRemaining, plan.unpaidPeriods, plan.interestRate, plan.installmentAmount], ['weekly', 15000, 13000, 8, 0, 1625]);
  assert.equal(math.weeklyRemainingFromPayments(15000, [...repayments, { period: 3, amount: 1625 }, { period: 0, amount: 999, paymentType: 'RECOVERY', principalComponent: 400 }]), 10975);
});

test('top-up math: reducing balance (interest from the % on the remaining balance)', () => {
  const loan = { loanType: 'Reducing Balance', repaymentType: 'Reducing Balance', amount: 12000, remainingAmount: 11000, interestRate: 0, interestPercentage: 12, duration: 12 };
  const plan = math.planTopUp({ loan, repayments: [{ period: 1, amount: 1120, paymentType: 'REGULAR' }], topUpAmount: 6000, interestRate: 5 });
  assert.deepEqual([plan.kind, plan.newAmount, plan.newRemaining, plan.unpaidPeriods, plan.interestRate, plan.installmentAmount], ['reducing', 18000, 17000, 11, 0, 1715.45]);
  // Replay: 12,000; payment 1,120 on Feb 1 (interest 120) -> 11,000; top-up 6,000 on Mar 1 -> 17,000; payment 1,715.45 (interest 170) -> 15,454.55.
  const topUps = [{ amount: 6000, date: '2026-03-01' }];
  const pays = [{ period: 1, amount: 1120, paidDate: '2026-02-01' }, { period: 2, amount: 1715.45, paidDate: '2026-04-01' }];
  assert.equal(math.reducingRemainingByReplay(12000, 12, topUps, pays), 15454.55);
  assert.equal(math.reducingRemainingByReplay(12000, 12, topUps, pays.slice(1)), 16464.55, 'first payment deleted');
});

test('top-up math: refusals and corrections', () => {
  const loan = { loanType: 'Monthly', repaymentType: 'Monthly', amount: 6000, remainingAmount: 0, interestRate: 100, duration: 2 };
  const paid = [{ period: 1, amount: 3100 }, { period: 2, amount: 3100 }];
  assert.throws(() => math.planTopUp({ loan, repayments: paid, topUpAmount: 1000 }), (e) => e instanceof math.TopUpError && e.status === 409);
  for (const bad of [0, -5, NaN, 10.123]) assert.throws(() => math.planTopUp({ loan, repayments: [], topUpAmount: bad }), math.TopUpError, String(bad));
  assert.throws(() => math.planTopUp({ loan, repayments: [], topUpAmount: 100, installmentAmount: 0 }), math.TopUpError);
  assert.throws(() => math.planTopUp({ loan, repayments: [], topUpAmount: 100, interestRate: -1 }), math.TopUpError);
  const monthly = { loanType: 'Monthly', repaymentType: 'Monthly', amount: 20000, remainingAmount: 16000, interestRate: 500, duration: 5 };
  assert.equal(math.remainingAfterAmountCorrection(monthly, 25000, [], false), 21000);
  assert.equal(math.remainingAfterAmountCorrection(monthly, 3000, [], false), 0, 'never below zero');
  const weekly = { loanType: 'Weekly', repaymentType: 'Weekly', amount: 10000, remainingAmount: 8000, duration: 11 };
  assert.equal(math.remainingAfterAmountCorrection(weekly, 20000, [{ period: 1, amount: 1000 }, { period: 2, amount: 1000 }], false), 16000, 'weekly: period ratio');
  assert.equal(math.fullTermInstallment(monthly, 25000), 5500);
  const fresh = { ...monthly, remainingAmount: 20000, installmentAmount: 4500 };
  assert.equal(math.correctedInstallment(fresh, 25000, [], false), 5500, 'no payments: the full-term installment');
  assert.equal(math.correctedInstallment(monthly, 25000, [{ period: 1, amount: 4500 }], false), round2(21000 / 4 + 500), 'spread over the unpaid months');
  assert.equal(math.fullTermInstallment(weekly, 20000), 2000);
  assert.equal(math.loanKind({ loanType: 'Monthly', repaymentType: 'Reducing Balance' }), 'reducing');
});

if (!integration) {
  console.log('test-ledger-edits: pure math only; run with --integration for the route tests');
  return;
}

// ------------------------------------------------------------------------------- integration

const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const prisma = require('../lib/prisma').default;
const { clearActorNameCache } = require('../lib/audit/context');
const { ledgerEffect, storedPartnerId } = require('../lib/ledger');
const routes = {
  loans: require('../app/api/loans/consolidated/route'),
  chits: require('../app/api/chit-funds/consolidated/route'),
  recalculate: require('../app/api/recalculate-balances/route'),
};

after(() => prisma.$disconnect());

const tag = randomUUID().slice(0, 8);
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
};
const maxAuditId = async () => (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;

async function makeOrg(label) {
  const owner = await prisma.user.create({ data: { name: `Edits owner ${label} ${tag}`, email: `edits-${label}-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
  const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
  const kavi = await prisma.partner.create({ data: { name: 'Kavi', createdById: owner.id } });
  clearActorNameCache();
  const token = jwt.sign({ id: owner.id, email: 'x@test.invalid', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const req = (path, { method = 'GET', body, partner = 'Me', reason } = {}) => new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      cookie: `auth_token=${token}`, 'x-active-partner': partner, 'user-agent': 'LedgerEditsTest/1.0',
      ...(reason ? { 'x-audit-reason': encodeURIComponent(reason) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const call = async (fn) => {
    const mark = await maxAuditId();
    const res = await quiet(fn);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    const rows = await prisma.auditLog.findMany({ where: { id: { gt: mark } }, orderBy: { id: 'asc' } });
    return { status: res.status, json, rows };
  };
  const ledger = () => prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return { owner, me, kavi, req, call, ledger };
}

const monthsAgo = (n, day = 4) => {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - n);
  d.setUTCDate(day);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};
const today = () => `${new Date().toISOString().slice(0, 10)}`;
const isoDay = (d) => d.toISOString().slice(0, 10);
const daysAfter = (d, n) => new Date(d.getTime() + n * 86400000);

async function createLoan(org, { amount = 30000, documentCharge = 0, interestRate = 900, duration = 10, loanType = 'Monthly', interestPercentage, installmentAmount, disbursementDate = monthsAgo(3), partner = 'Me' } = {}) {
  const repaymentType = loanType;
  const installment = installmentAmount ?? math.fullTermInstallment({ loanType, repaymentType, duration, interestRate, interestPercentage }, amount);
  const r = await org.call(() => routes.loans.POST(org.req('/api/loans/consolidated?action=create', { method: 'POST', partner, body: {
    borrowerName: `Borrower ${randomUUID().slice(0, 6)}`, contact: '9000000001',
    amount, documentCharge, interestRate, interestPercentage, loanType, repaymentType, installmentAmount: installment,
    duration, disbursementDate: disbursementDate.toISOString(), purpose: 'test',
  } })));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

async function repay(org, loanId, period, amount, paidDate = new Date()) {
  const r = await org.call(() => routes.loans.POST(org.req(`/api/loans/consolidated?action=add-repayment&id=${loanId}`, { method: 'POST',
    body: { amount, paidDate: paidDate.toISOString(), paymentType: 'REGULAR', scheduleId: period, collected_by: org.kavi.id } })));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.loan;
}

const topUp = (org, loanId, body, { partner = 'Kavi', reason } = {}) =>
  org.call(() => routes.loans.POST(org.req(`/api/loans/consolidated?action=topup&id=${loanId}`, { method: 'POST', partner, body, reason })));
const updateLoan = (org, loanId, body, reason) =>
  org.call(() => routes.loans.PUT(org.req(`/api/loans/consolidated?action=update&id=${loanId}`, { method: 'PUT', body: { id: loanId, ...body }, reason })));

/** Stored running balances = the entry-order replay, row by row. Returns the replayed balances. */
async function assertNoDrift(org, label) {
  const rows = await org.ledger();
  let total = 0;
  const partners = new Map();
  for (const row of rows) {
    const e = ledgerEffect(row);
    total += e.total;
    for (const [id, c] of e.partners) partners.set(id, (partners.get(id) || 0) + c);
    const stored = storedPartnerId(row);
    assert.equal(round2(row.totalBalance), round2(total), `${label}: entry #${row.id} totalBalance`);
    assert.equal(round2(row.partnerBalance), round2(stored ? partners.get(stored) || 0 : 0), `${label}: entry #${row.id} partnerBalance`);
  }
  return { total, partners };
}

/** Live (not reversed, not a reversal) entries of a record, summed per type. */
async function liveSums(where) {
  const rows = await prisma.transaction.findMany({ where: { ...where, reversesId: null, reversedBy: { is: null } } });
  const sums = {};
  for (const r of rows) sums[r.type] = round2((sums[r.type] || 0) + r.amount);
  return sums;
}
/** Every entry of a record (originals, corrections, reversals), summed per type. */
async function allSums(where) {
  const rows = await prisma.transaction.findMany({ where });
  const sums = {};
  for (const r of rows) sums[r.type] = round2((sums[r.type] || 0) + r.amount);
  return sums;
}

/** The loan's ledger holds its amount and document charge (tally identity). */
async function assertLoanTally(loanId, label) {
  const loan = await prisma.loan.findUnique({ where: { id: loanId } });
  const sums = await allSums({ loanId });
  assert.equal(sums.LOAN_DISBURSEMENT || 0, round2(loan.amount), `${label}: Σ LOAN_DISBURSEMENT = loan amount`);
  assert.equal(sums.DOCUMENT_CHARGE || 0, round2(loan.documentCharge || 0), `${label}: Σ DOCUMENT_CHARGE = document charge`);
  const topUps = await prisma.loanTopUp.findMany({ where: { loanId } });
  const topUpEntries = await prisma.transaction.findMany({ where: { loanId, entryKind: 'TOPUP' } });
  assert.equal(round2(topUps.reduce((s, t) => s + t.amount, 0)), round2(topUpEntries.reduce((s, t) => s + t.amount, 0)), `${label}: top-up rows = TOPUP entries`);
  return loan;
}

/** One attributed transaction with the action and the reason on every row; no ledger row updated (money) or deleted. */
function assertAudit(result, { label, action, reason }) {
  assert.deepEqual(result.rows.filter((r) => r.source === 'db').map((r) => `${r.tableName} ${r.operation}`), [], `${label}: no unattributed rows`);
  const app = result.rows.filter((r) => r.source === 'app');
  assert.ok(app.length > 0, `${label}: audited`);
  assert.ok(app.every((r) => r.action === action), `${label}: action ${action} (${[...new Set(app.map((r) => r.action))]})`);
  if (reason) assert.ok(app.every((r) => r.reason === reason), `${label}: reason on every row`);
  assert.equal(new Set(app.map((r) => String(r.txId))).size, 1, `${label}: one transaction`);
  assert.equal(app.filter((r) => r.tableName === 'Transaction' && r.operation === 'DELETE').length, 0, `${label}: no ledger row deleted`);
  for (const r of app.filter((x) => x.tableName === 'Transaction' && x.operation === 'UPDATE')) {
    assert.deepEqual(r.changedFields, ['loanId'], `${label}: only a link may be set on an existing entry`);
  }
  return app;
}

async function assertNothingWritten(org, result, label, status) {
  assert.equal(result.status, status, `${label}: ${result.status} ${JSON.stringify(result.json)}`);
  assert.ok(result.json && typeof result.json.error === 'string', `${label}: error message`);
  assert.deepEqual(result.rows.filter((r) => r.source !== 'system'), [], `${label}: nothing written`);
}

test('loan top-ups (D3): monthly, weekly, reducing balance', async (t) => {
  const org = await makeOrg('topup');

  await t.test('monthly: pre-filled interest, installment for the unpaid months, TOPUP entry from the active partner', async () => {
    const loan = await createLoan(org, { amount: 30000, interestRate: 900, duration: 10, documentCharge: 500 });
    assert.equal(loan.installmentAmount, 3900);
    await repay(org, loan.id, 1, 3900, monthsAgo(2, 5));
    await repay(org, loan.id, 2, 3900, monthsAgo(1, 5));
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 24000);
    const before = await assertNoDrift(org, 'before top-up');
    const kaviBefore = before.partners.get(org.kavi.id) || 0;

    // Refusals write nothing.
    await assertNothingWritten(org, await topUp(org, loan.id, { amount: 10000, date: today() }), 'no note', 400);
    await assertNothingWritten(org, await topUp(org, loan.id, { amount: 10000, date: today(), note: 'More money' }, { partner: 'Nobody' }), 'unknown partner', 400);
    await assertNothingWritten(org, await topUp(org, loan.id, { amount: 10000, date: monthsAgo(4).toISOString(), note: 'More money' }), 'before disbursement', 400);
    await assertNothingWritten(org, await topUp(org, loan.id, { amount: -5, date: today(), note: 'More money' }), 'negative amount', 400);

    const note = 'Borrower needed 10,000 more for the shop';
    // Dated after period 2's due date and before period 3's, so every unpaid period is due after it
    // (an unpaid period due on or before a top-up keeps the old installment, lib/loanTerms).
    const r = await topUp(org, loan.id, { amount: 10000, date: isoDay(monthsAgo(1, 10)), note });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const app = assertAudit(r, { label: 'monthly top-up', action: 'loan.topup', reason: note });
    assert.ok(app.some((x) => x.tableName === 'LoanTopUp' && x.operation === 'INSERT'), 'LoanTopUp insert logged');
    assert.ok(app.some((x) => x.tableName === 'Loan' && x.operation === 'UPDATE' && x.changedFields.includes('amount')), 'loan update logged');

    const updated = await assertLoanTally(loan.id, 'monthly top-up');
    assert.deepEqual([updated.amount, updated.remainingAmount, updated.interestRate, updated.installmentAmount, updated.status], [40000, 34000, 1200, 5450, 'Active']);
    assert.equal(updated.disbursementDate.getTime(), new Date(loan.disbursementDate).getTime(), 'schedule dates unchanged');
    const [row] = await prisma.loanTopUp.findMany({ where: { loanId: loan.id } });
    assert.deepEqual([row.amount, row.partnerId, row.note, row.createdById], [10000, org.kavi.id, note, org.owner.id]);
    const entry = await prisma.transaction.findUnique({ where: { id: row.transactionId } });
    assert.deepEqual([entry.type, entry.amount, entry.entryKind, entry.from_partner_id, entry.to_partner_id, entry.loanId, entry.entered_by],
      ['LOAN_DISBURSEMENT', 10000, 'TOPUP', org.kavi.id, null, loan.id, 'Kavi']);
    assert.deepEqual(r.json.ledgerEntryIds, [entry.id]);
    assert.equal(r.json.loan.amount, 40000);
    const afterBalances = await assertNoDrift(org, 'after top-up');
    assert.equal(round2((afterBalances.partners.get(org.kavi.id) || 0) - kaviBefore), -10000, 'the paying partner gave 10,000');
    // Payments before the top-up are untouched.
    assert.deepEqual((await prisma.repayment.findMany({ where: { loanId: loan.id }, orderBy: { period: 'asc' } })).map((p) => p.amount), [3900, 3900]);

    // The next repayment follows the new terms: principal = payment − new interest.
    await repay(org, loan.id, 3, 5450);
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 29750);
    // Deleting a repayment after the top-up gives back its principal at the interest in effect for it (new terms).
    const p3 = await prisma.repayment.findFirst({ where: { loanId: loan.id, period: 3 } });
    const del = await org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete-repayment&id=${loan.id}`, { method: 'DELETE', body: { repaymentId: p3.id }, reason: 'Entered on the wrong day' })));
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 34000);

    // Typed interest and installment are kept.
    const r2 = await topUp(org, loan.id, { amount: 5000, date: today(), note: 'Second top-up', interestRate: 1300, installmentAmount: 6000 });
    assert.equal(r2.status, 201, JSON.stringify(r2.json));
    const again = await assertLoanTally(loan.id, 'second top-up');
    assert.deepEqual([again.amount, again.remainingAmount, again.interestRate, again.installmentAmount], [45000, 39000, 1300, 6000]);
    await assertNoDrift(org, 'second top-up');
  });

  await t.test('weekly: no interest, installment = remaining ÷ unpaid weeks', async () => {
    const loan = await createLoan(org, { loanType: 'Weekly', amount: 10000, interestRate: 0, duration: 11, disbursementDate: monthsAgo(1) });
    assert.equal(loan.installmentAmount, 1000);
    await repay(org, loan.id, 1, 1000);
    await repay(org, loan.id, 2, 1000);
    // Dated after week 2's due date (disbursement + 14 days): weeks 3.. are due after it.
    const r = await topUp(org, loan.id, { amount: 5000, date: isoDay(daysAfter(monthsAgo(1), 15)), note: 'Extra stock money', interestRate: 777 });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assertAudit(r, { label: 'weekly top-up', action: 'loan.topup', reason: 'Extra stock money' });
    const updated = await assertLoanTally(loan.id, 'weekly top-up');
    assert.deepEqual([updated.amount, updated.remainingAmount, updated.interestRate, updated.installmentAmount], [15000, 13000, 0, 1625]);
    await repay(org, loan.id, 3, 1625);
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 11375, 'weekly with top-ups: every payment is principal');
    await assertNoDrift(org, 'weekly');
  });

  await t.test('reducing balance: no interest field, installment from the % on the new remaining', async () => {
    const loan = await createLoan(org, { loanType: 'Reducing Balance', amount: 12000, interestRate: 0, interestPercentage: 12, duration: 12, disbursementDate: monthsAgo(2) });
    await repay(org, loan.id, 1, 1120, monthsAgo(1));
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 11000);
    // Dated after month 1's due date and before month 2's.
    const r = await topUp(org, loan.id, { amount: 6000, date: isoDay(monthsAgo(1, 10)), note: 'Medical expenses', interestRate: 50 });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const updated = await assertLoanTally(loan.id, 'reducing top-up');
    assert.deepEqual([updated.amount, updated.remainingAmount, updated.interestRate, updated.installmentAmount], [18000, 17000, 0, 1715.45]);
    // Deleting the payment made before the top-up: the history is replayed.
    const p1 = await prisma.repayment.findFirst({ where: { loanId: loan.id, period: 1 } });
    const del = await org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete-repayment&id=${loan.id}`, { method: 'DELETE', body: { repaymentId: p1.id }, reason: 'Duplicate receipt' })));
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 18000);
    await assertNoDrift(org, 'reducing');
  });

  await t.test('terms in effect on each date: stored previous / new terms, missed period before the top-up, delete after it (Phase 4b)', async () => {
    // 30,000 @ ₹900 over 10 months, due on the 1st: periods 1–3 paid, period 4 missed, then a
    // 10,000 top-up after period 4's due date. Period 4 keeps the old terms (₹3,900, ₹900
    // interest); periods 5–10 get the new ones: (31,000 − 3,000 still owed by period 4) ÷ 6 + ₹1,200.
    const loan = await createLoan(org, { amount: 30000, interestRate: 900, duration: 10, disbursementDate: monthsAgo(5, 1) });
    for (const period of [1, 2, 3]) await repay(org, loan.id, period, 3900, daysAfter(monthsAgo(5 - period, 1), 1));
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 21000);

    const r = await topUp(org, loan.id, { amount: 10000, date: isoDay(monthsAgo(1, 10)), note: 'Top-up after a missed month' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual([r.json.plan.unpaidPeriods, r.json.plan.periodsBeforeTopUp, r.json.plan.carriedPrincipal], [6, 1, 3000]);
    const updated = await prisma.loan.findUnique({ where: { id: loan.id } });
    assert.deepEqual([updated.amount, updated.remainingAmount, updated.interestRate, updated.installmentAmount], [40000, 31000, 1200, 5866.67]);
    const [row] = await prisma.loanTopUp.findMany({ where: { loanId: loan.id } });
    assert.deepEqual([row.previousInterestRate, row.previousInstallmentAmount, row.newInterestRate, row.newInstallmentAmount], [900, 3900, 1200, 5866.67], 'terms before / after stored');
    // Overdue at the top-up: period 4 at the old installment + period 5 (due this month on the 1st) at the new one.
    assert.equal(round2(updated.overdueAmount), round2(3900 + 5866.67));
    assert.equal(updated.missedPayments, 2);

    // Schedule rows (Record Payment list): period 4 old terms, period 5 new terms.
    const sched = await quiet(() => routes.loans.GET(org.req(`/api/loans/consolidated?action=payment-schedules&id=${loan.id}&includeAll=true`)));
    const rows = await sched.json();
    const byPeriod = new Map(rows.map((x) => [x.period, x]));
    assert.deepEqual([byPeriod.get(4).amount, byPeriod.get(4).interestAmount], [3900, 900], 'period 4: old terms');
    assert.deepEqual([byPeriod.get(5).amount, byPeriod.get(5).interestAmount], [5866.67, 1200], 'period 5: new terms');

    // A later top-up cannot be dated before this one (each stores the terms just before it).
    await assertNothingWritten(org, await topUp(org, loan.id, { amount: 1000, date: isoDay(monthsAgo(1, 5)), note: 'Backdated top-up' }), 'before the latest top-up', 400);

    // Period 4 paid late (today): its interest is the old ₹900, so ₹3,000 of principal.
    await repay(org, loan.id, 4, 3900);
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 28000);
    await repay(org, loan.id, 5, 5866.67);
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 23333.33);
    const overdue = await quiet(() => routes.loans.POST(org.req(`/api/loans/consolidated?action=update-overdue&id=${loan.id}`, { method: 'POST', body: {} })));
    assert.equal(overdue.status, 200);
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).overdueAmount, 0, 'all due periods paid');

    // Profit (loan detail): 4 payments at ₹900 + 1 at ₹1,200.
    const detail = await quiet(() => routes.loans.GET(org.req(`/api/loans/consolidated?action=detail&id=${loan.id}`)));
    const detailJson = await detail.json();
    assert.equal(detailJson.totalProfit, 4 * 900 + 1200);
    assert.equal(detailJson.topUps[0].previousInterestRate, 900, 'detail returns the stored terms');

    // Deleting payments after the top-up gives back the principal at each one's own terms.
    const del = async (period, reason) => {
      const p = await prisma.repayment.findFirst({ where: { loanId: loan.id, period } });
      const res = await org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete-repayment&id=${loan.id}`, { method: 'DELETE', body: { repaymentId: p.id }, reason })));
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return prisma.loan.findUnique({ where: { id: loan.id } });
    };
    assert.equal((await del(5, 'Entered twice')).remainingAmount, 28000, 'period 5: 5,866.67 − 1,200 back');
    const afterP4 = await del(4, 'Wrong borrower');
    assert.equal(afterP4.remainingAmount, 31000, 'period 4 (old terms): 3,900 − 900 back, not 3,900 − 1,200');
    assert.equal(round2(afterP4.overdueAmount), round2(3900 + 5866.67), 'overdue after the deletes: old + new installment');
    await assertLoanTally(loan.id, 'terms by date');
    await assertNoDrift(org, 'terms by date');
  });

  await t.test('completed and fully paid loans are refused', async () => {
    const loan = await createLoan(org, { amount: 6000, interestRate: 100, duration: 2 });
    const done = await updateLoan(org, loan.id, { status: 'Completed' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const r = await topUp(org, loan.id, { amount: 1000, date: today(), note: 'More money please' });
    await assertNothingWritten(org, r, 'completed loan', 409);
    assert.match(r.json.error, /Only active loans/);
  });
});

test('loan money edits: correct amount, document charge, disbursement date', async (t) => {
  const org = await makeOrg('edits');

  await t.test('correct amount up and down: adjustments on the original date and partner, reason required', async () => {
    const loan = await createLoan(org, { amount: 20000, interestRate: 500, duration: 5, partner: 'Kavi' });
    const original = await prisma.transaction.findUnique({ where: { id: loan.transactionId } });
    await assertNothingWritten(org, await updateLoan(org, loan.id, { amount: 25000 }), 'no reason', 400);
    await assertNothingWritten(org, await updateLoan(org, loan.id, { amount: 25000 }, 'abc'), 'short reason', 400);

    const reason = 'Typed 20,000 instead of 25,000';
    const r = await updateLoan(org, loan.id, { amount: 25000, installmentAmount: 5500 }, reason);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertAudit(r, { label: 'correct up', action: 'loan.update', reason });
    assert.equal(r.json.ledgerEntryIds.length, 1);
    const adj = await prisma.transaction.findUnique({ where: { id: r.json.ledgerEntryIds[0] } });
    assert.deepEqual([adj.type, adj.amount, adj.entryKind, adj.from_partner_id, adj.loanId, adj.date.getTime()],
      ['LOAN_DISBURSEMENT', 5000, 'ADJUSTMENT', org.kavi.id, loan.id, original.date.getTime()]);
    assert.match(adj.note, new RegExp(reason));
    const up = await assertLoanTally(loan.id, 'correct up');
    assert.deepEqual([up.amount, up.remainingAmount, up.installmentAmount], [25000, 25000, 5500]);

    const down = await updateLoan(org, loan.id, { amount: 18000 }, 'Borrower took 18,000 in the end');
    assert.equal(down.status, 200, JSON.stringify(down.json));
    const adj2 = await prisma.transaction.findUnique({ where: { id: down.json.ledgerEntryIds[0] } });
    assert.equal(adj2.amount, -7000);
    assert.equal((await assertLoanTally(loan.id, 'correct down')).remainingAmount, 18000);
    await assertNoDrift(org, 'correct amount');

    // A non-money edit needs no reason and posts nothing.
    const plain = await updateLoan(org, loan.id, { purpose: 'Shop renovation', amount: 18000, documentCharge: 0, disbursementDate: loan.disbursementDate });
    assert.equal(plain.status, 200, JSON.stringify(plain.json));
    assert.deepEqual(plain.json.ledgerEntryIds, []);
    assert.equal(plain.rows.filter((x) => x.tableName === 'Transaction').length, 0);
  });

  await t.test('a record that drifted from its ledger is brought back (the 30,000 -> 40,000 case)', async () => {
    const loan = await createLoan(org, { amount: 30000 });
    await prisma.loan.update({ where: { id: loan.id }, data: { amount: 40000 } }); // the old edit path: record only
    const r = await updateLoan(org, loan.id, { amount: 30000 }, 'Back to what was really given');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.ledgerEntryIds, [], 'the ledger already holds 30,000: nothing to post');
    await assertLoanTally(loan.id, 'drift fixed');
    const t2 = await topUp(org, loan.id, { amount: 10000, date: today(), note: 'The real top-up, entered late' });
    assert.equal(t2.status, 201, JSON.stringify(t2.json));
    assert.equal((await assertLoanTally(loan.id, 'then topped up')).amount, 40000);
  });

  await t.test('document charge change: adjustment to the disbursing partner; an unlinked older entry is linked first', async () => {
    const loan = await createLoan(org, { amount: 15000, documentCharge: 500 });
    const r = await updateLoan(org, loan.id, { documentCharge: 800 }, 'Charge is 800 for this amount');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const adj = await prisma.transaction.findUnique({ where: { id: r.json.ledgerEntryIds[0] } });
    assert.deepEqual([adj.type, adj.amount, adj.entryKind, adj.to_partner_id, adj.loanId], ['DOCUMENT_CHARGE', 300, 'ADJUSTMENT', org.me.id, loan.id]);
    await assertLoanTally(loan.id, 'charge up');
    await assertNothingWritten(org, await updateLoan(org, loan.id, { documentCharge: 0 }), 'charge without reason', 400);

    const older = await createLoan(org, { amount: 9000, documentCharge: 400 });
    const charge = await prisma.transaction.findFirst({ where: { loanId: older.id, type: 'DOCUMENT_CHARGE' } });
    await prisma.transaction.update({ where: { id: charge.id }, data: { loanId: null } }); // older data: no link
    const r2 = await updateLoan(org, older.id, { documentCharge: 0 }, 'No charge for this borrower');
    assert.equal(r2.status, 200, JSON.stringify(r2.json));
    assertAudit(r2, { label: 'unlinked charge', action: 'loan.update', reason: 'No charge for this borrower' });
    assert.equal((await prisma.transaction.findUnique({ where: { id: charge.id } })).loanId, older.id, 'the older entry is linked');
    assert.equal((await prisma.transaction.findUnique({ where: { id: r2.json.ledgerEntryIds[0] } })).amount, -400);
    await assertLoanTally(older.id, 'unlinked charge');
    await assertNoDrift(org, 'document charge');
  });

  await t.test('disbursement date change: original entries reversed and re-posted, top-ups stay', async () => {
    const loan = await createLoan(org, { amount: 30000, documentCharge: 600, disbursementDate: monthsAgo(2, 10) });
    const fix = await updateLoan(org, loan.id, { amount: 32000 }, 'Two thousand more on day one');
    assert.equal(fix.status, 200);
    const t1 = await topUp(org, loan.id, { amount: 5000, date: today(), note: 'Top-up for repairs' });
    assert.equal(t1.status, 201);
    const sumsBefore = await liveSums({ loanId: loan.id });
    const liveBefore = await prisma.transaction.findMany({ where: { loanId: loan.id, reversesId: null, reversedBy: { is: null } }, orderBy: { id: 'asc' } });
    const newDate = monthsAgo(2, 12);
    await assertNothingWritten(org, await updateLoan(org, loan.id, { disbursementDate: newDate.toISOString() }), 'date without reason', 400);
    const reason = 'Money was handed over two days later';
    const r = await updateLoan(org, loan.id, { disbursementDate: newDate.toISOString() }, reason);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertAudit(r, { label: 'date move', action: 'loan.update', reason });
    const moved = liveBefore.filter((e) => e.entryKind !== 'TOPUP');
    assert.equal(moved.length, 3, 'disbursement, document charge, adjustment');
    assert.equal(r.json.ledgerEntryIds.length, 6, 'a reversal and a copy each');
    const reversals = await prisma.transaction.findMany({ where: { reversesId: { in: moved.map((e) => e.id) } } });
    assert.equal(reversals.length, 3);
    for (const o of moved) {
      const rev = reversals.find((x) => x.reversesId === o.id);
      assert.equal(rev.date.getTime(), o.date.getTime(), 'reversal on the original date (D1)');
    }
    const topUpEntry = liveBefore.find((e) => e.entryKind === 'TOPUP');
    assert.equal(await prisma.transaction.count({ where: { reversesId: topUpEntry.id } }), 0, 'the top-up is not moved');
    const liveAfter = await prisma.transaction.findMany({ where: { loanId: loan.id, reversesId: null, reversedBy: { is: null } } });
    for (const e of liveAfter.filter((x) => x.entryKind !== 'TOPUP' && x.type !== 'LOAN_REPAYMENT')) assert.equal(e.date.getTime(), newDate.getTime(), `#${e.id} on the new date`);
    assert.deepEqual(await liveSums({ loanId: loan.id }), sumsBefore, 'per-type sums unchanged');
    const updated = await assertLoanTally(loan.id, 'date move');
    assert.equal(updated.disbursementDate.getTime(), newDate.getTime());
    const newOriginal = await prisma.transaction.findUnique({ where: { id: updated.transactionId } });
    assert.deepEqual([newOriginal.amount, newOriginal.entryKind, newOriginal.date.getTime()], [30000, null, newDate.getTime()], 'the loan links the re-posted original');
    // The old day nets to zero for this loan.
    const oldDay = await prisma.transaction.findMany({ where: { loanId: loan.id, date: new Date(loan.disbursementDate) } });
    assert.equal(round2(oldDay.reduce((s, e) => s + e.amount, 0)), 0, 'old date nets to zero');
    await assertNoDrift(org, 'date move');

    // Deleting the topped-up, corrected, moved loan reverses everything: the loan nets to zero.
    const del = await org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete&id=${loan.id}`, { method: 'DELETE', reason: 'Loan cancelled' })));
    assert.equal(del.status, 200, JSON.stringify(del.json));
    const all = await prisma.transaction.findMany({ where: { id: { in: [...liveAfter.map((e) => e.id), ...liveBefore.map((e) => e.id)] } } });
    const reversalsOfAll = await prisma.transaction.findMany({ where: { reversesId: { in: all.map((e) => e.id) } } });
    const sums = {};
    for (const e of [...all, ...reversalsOfAll]) sums[e.type] = round2((sums[e.type] || 0) + e.amount);
    for (const [type, sum] of Object.entries(sums)) assert.equal(sum, 0, `${type} nets to zero after delete`);
    assert.equal(await prisma.loanTopUp.count({ where: { loanId: loan.id } }), 0);
    await assertNoDrift(org, 'delete after edits');
  });

  await t.test('a legacy original entry refuses money edits (409, nothing written)', async () => {
    const loan = await createLoan(org, { amount: 7000 });
    // The ledger guard (migration extras) refuses changes to a posted entry outside maintenance mode.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`;
      await tx.transaction.update({ where: { id: loan.transactionId }, data: { type: 'loan_given' } });
    });
    const r = await updateLoan(org, loan.id, { amount: 8000 }, 'Correct the amount');
    await assertNothingWritten(org, r, 'legacy', 409);
    assert.match(r.json.error, /old entry type/);
  });

  const res = await quiet(() => routes.recalculate.POST(org.req('/api/recalculate-balances', { method: 'POST' })));
  assert.equal(res.status, 200);
  await assertNoDrift(org, 'after recalculate-balances');
});

test('chit fund money edits: contribution and auction amounts and dates', async (t) => {
  const org = await makeOrg('chits');
  const person = (name) => prisma.globalMember.create({ data: { name: `${name} ${tag}`, contact: '9000000002', createdById: org.owner.id } });
  const fund = await prisma.chitFund.create({ data: { name: `Edits Fund ${tag}`, totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3, startDate: new Date('2026-01-01'), createdById: org.owner.id } });
  const memberOf = async (name) => prisma.member.create({ data: { globalMemberId: (await person(name)).id, chitFundId: fund.id, contribution: 10000 } });
  const payer = await memberOf('Payer');
  const winner = await memberOf('Winner');
  const url = (action) => `/api/chit-funds/consolidated?action=${action}&id=${fund.id}`;
  const put = (action, body, reason) => org.call(() => routes.chits.PUT(org.req(url(action), { method: 'PUT', body, reason })));

  await t.test('contribution amount and date', async () => {
    const added = await org.call(() => routes.chits.POST(org.req(url('add-contribution'), { method: 'POST', partner: 'Kavi', body: { memberId: payer.id, month: 2, amount: 4000, paidDate: '2026-02-10' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const c = added.json;
    assert.equal(c.balance, 6000);
    await assertNothingWritten(org, await put('update-contribution', { contributionId: c.id, amount: 7000 }), 'no reason', 400);

    const reason = 'Member actually paid 7,000';
    const r = await put('update-contribution', { contributionId: c.id, amount: 7000 }, reason);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertAudit(r, { label: 'contribution amount', action: 'contribution.update', reason });
    const adj = await prisma.transaction.findUnique({ where: { id: r.json.ledgerEntryIds[0] } });
    assert.deepEqual([adj.type, adj.amount, adj.entryKind, adj.to_partner_id, adj.contributionId, adj.date.toISOString().slice(0, 10)],
      ['CHIT_CONTRIBUTION', 3000, 'ADJUSTMENT', org.kavi.id, c.id, '2026-02-10']);
    let row = await prisma.contribution.findUnique({ where: { id: c.id } });
    assert.deepEqual([row.amount, row.balance, row.balancePaymentStatus], [7000, 3000, 'Pending']);
    assert.equal((await allSums({ contributionId: c.id })).CHIT_CONTRIBUTION, 7000, 'Σ = contribution amount');

    // A balance payment, then a correction counts it too.
    const pay = await org.call(() => routes.chits.POST(org.req(url('pay-contribution-balance'), { method: 'POST', body: { contributionId: c.id, amount: 1000, paidDate: '2026-02-20' } })));
    assert.equal(pay.status, 200, JSON.stringify(pay.json));
    const full = await put('update-contribution', { contributionId: c.id, amount: 10000 }, 'Paid in full on the day');
    assert.equal(full.status, 200, JSON.stringify(full.json));
    assert.equal((await prisma.transaction.findUnique({ where: { id: full.json.ledgerEntryIds[0] } })).amount, 2000);
    row = await prisma.contribution.findUnique({ where: { id: c.id } });
    assert.deepEqual([row.amount, row.balance, row.balancePaymentStatus], [10000, 0, 'Paid']);
    assert.equal((await allSums({ contributionId: c.id })).CHIT_CONTRIBUTION, 10000);

    // Date change: original and adjustments re-posted on the new date; the balance payment keeps its own.
    const moved = await put('update-contribution', { contributionId: c.id, paidDate: '2026-02-12' }, 'Paid two days later');
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assertAudit(moved, { label: 'contribution date', action: 'contribution.update', reason: 'Paid two days later' });
    assert.equal(moved.json.ledgerEntryIds.length, 6, 'original + 2 adjustments, each reversed and re-posted');
    const live = await prisma.transaction.findMany({ where: { contributionId: c.id, reversesId: null, reversedBy: { is: null } } });
    assert.deepEqual(live.map((e) => e.date.toISOString().slice(0, 10)).sort(), ['2026-02-12', '2026-02-12', '2026-02-12', '2026-02-20']);
    row = await prisma.contribution.findUnique({ where: { id: c.id } });
    assert.equal((await prisma.transaction.findUnique({ where: { id: row.transactionId } })).date.toISOString().slice(0, 10), '2026-02-12');
    assert.equal((await allSums({ contributionId: c.id })).CHIT_CONTRIBUTION, 10000);
    // Notes only: no reason, nothing posted.
    const notes = await put('update-contribution', { contributionId: c.id, notes: 'paid by son', amount: 10000, paidDate: '2026-02-12' });
    assert.equal(notes.status, 200, JSON.stringify(notes.json));
    assert.deepEqual(notes.json.ledgerEntryIds, []);
    await assertNoDrift(org, 'contribution');
  });

  await t.test('auction amount and date', async () => {
    const added = await org.call(() => routes.chits.POST(org.req(url('add-auction'), { method: 'POST', body: { winnerId: winner.id, month: 1, amount: 25000, date: '2026-01-20' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const a = added.json;
    await assertNothingWritten(org, await put('update-auction', { auctionId: a.id, amount: 24000 }), 'no reason', 400);
    const reason = 'Bid was 6,000 not 5,000';
    const r = await put('update-auction', { auctionId: a.id, amount: 24000 }, reason);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertAudit(r, { label: 'auction amount', action: 'auction.update', reason });
    const adj = await prisma.transaction.findUnique({ where: { id: r.json.ledgerEntryIds[0] } });
    assert.deepEqual([adj.type, adj.amount, adj.entryKind, adj.from_partner_id, adj.auctionId], ['AUCTION_PAYOUT', -1000, 'ADJUSTMENT', org.me.id, a.id]);
    assert.equal((await allSums({ auctionId: a.id })).AUCTION_PAYOUT, 24000);
    const moved = await put('update-auction', { auctionId: a.id, date: '2026-01-22', amount: 24500 }, 'Paid out on the 22nd, 24,500');
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.ledgerEntryIds.length, 5, 'two moved (reversal + copy each) and one adjustment');
    const live = await prisma.transaction.findMany({ where: { auctionId: a.id, reversesId: null, reversedBy: { is: null } } });
    assert.ok(live.every((e) => e.date.toISOString().slice(0, 10) === '2026-01-22'));
    assert.equal((await allSums({ auctionId: a.id })).AUCTION_PAYOUT, 24500);
    const row = await prisma.auction.findUnique({ where: { id: a.id } });
    assert.deepEqual([row.amount, row.date.toISOString().slice(0, 10)], [24500, '2026-01-22']);
    await assertNoDrift(org, 'auction');
  });
});
