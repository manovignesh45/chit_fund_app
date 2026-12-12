// node tests/test-ledger-deletes.js --integration   (AUDIT_TEST_DB=<throwaway db>)
// Deletes post reversals (plan: ~/.claude/plans/ledger-corrections-plan.md, Phase 2). The ledger is
// append-only: deleting a loan, repayment, contribution, auction or recovery receipt keeps the
// record's ledger entries and appends one reversal per live entry (same type and partners, amount
// negated, same date, reversesId -> the original), then deletes the business record. For each kind
// the real route handler is called (signed auth cookie), then:
//   (a) every original has exactly one reversal with amount = -original, linked by reversesId;
//   (b) the record's entries (originals + reversals) sum to 0 per type;
//   (c) the stored running balances equal an entry-order replay of the whole ledger (the rules of
//       app/api/recalculate-balances), and the recalculate-balances route changes no row;
//   (d) the audit log has the delete, with the reason, on the reversal rows and the record's row;
//   (e) deleting again is refused cleanly (404) and writes nothing.
// Also: an entry with a legacy type refuses the delete (409, nothing written); member removal
// leaves the ledger as it was; chit fund delete reverses every live entry of the fund's
// contributions (balance payments included) and auctions (decision D6, net 0 per fund, no drift);
// parallel loan deletes (the bulk delete) all succeed, one after another under the partner-balance
// lock, with no drift.
// Integration only. It exclusively targets the disposable local PostgreSQL instance below
// (AUDIT_TEST_DB picks the database, made by ~/.cache/chit-fund-ui-standard/make-test-db.sh). It
// never uses the application DATABASE_URL. Raw-client fixture writes are source='db' audit rows on
// purpose, so tests/run-audit-suite.sh runs it after test-audit-no-db-source.js.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-ledger-deletes: integration only, run with --integration (skipped)');
  process.exit(0);
}
const DB_NAME = process.env.AUDIT_TEST_DB || 'ledger_deletes';
if (!/^[a-z0-9_]+$/.test(DB_NAME) || ['chit_recovery', 'ui_baseline', 'postgres', 'microfinance'].includes(DB_NAME) || DB_NAME.includes('prod')) {
  console.error(`test-ledger-deletes: refusing database ${JSON.stringify(DB_NAME)}`);
  process.exit(1);
}
process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
process.env.JWT_SECRET = 'ledger-deletes-test-secret';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');

const prisma = require('../lib/prisma').default;
const { clearActorNameCache } = require('../lib/audit/context');
const { withAudit } = require('../lib/audit/withAudit');
const { ledgerEffect, storedPartnerId, postAdjustment, reverseEntry, LedgerError } = require('../lib/ledger');
const { toPublicLedgerError, reverseRecordEntries } = require('../lib/ledger/deletes');
const { PublicError } = require('../lib/apiError');
const routes = {
  loans: require('../app/api/loans/consolidated/route'),
  chits: require('../app/api/chit-funds/consolidated/route'),
  recovery: require('../app/api/loans/[id]/recovery/route'),
  recalculate: require('../app/api/recalculate-balances/route'),
};

after(() => prisma.$disconnect());

const tag = randomUUID().slice(0, 8);
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error, console.time, console.timeEnd];
  console.log = () => {}; console.warn = () => {}; console.error = () => {}; console.time = () => {}; console.timeEnd = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error, console.time, console.timeEnd] = saved; }
};
/** Raw fixture writes on protected ledger columns ("Transaction" is append-only: docs/ledger-rules.md)
 *  run with the transaction-local maintenance switch, as a repair script would. */
const maintenance = (fn) => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`;
  return fn(tx);
});
const maxAuditId = async () => (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;

async function makeOrg(label) {
  const owner = await prisma.user.create({ data: { name: `Deletes owner ${label} ${tag}`, email: `deletes-${label}-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
  const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
  const kavi = await prisma.partner.create({ data: { name: 'Kavi', createdById: owner.id } });
  clearActorNameCache();
  const token = jwt.sign({ id: owner.id, email: 'x@test.invalid', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const req = (path, { method = 'GET', body, partner = 'Me', reason } = {}) => new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      cookie: `auth_token=${token}`, 'x-active-partner': partner, 'user-agent': 'LedgerDeletesTest/1.0',
      ...(reason ? { 'x-audit-reason': encodeURIComponent(reason) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  /** One route call: status, JSON body and the audit rows it wrote. */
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
  const ctx = (extra = {}) => ({ source: 'app', action: 'test.fixture', reason: 'test fixture', actorUserId: owner.id, actorName: 'Fixture',
    actorPartnerId: null, dataOwnerId: owner.id, requestId: randomUUID(), ip: null, userAgent: null, ...extra });
  return { owner, me, kavi, req, call, ledger, ctx };
}

const disbursementDate = new Date();
disbursementDate.setMonth(disbursementDate.getMonth() - 2);
disbursementDate.setDate(4);
disbursementDate.setHours(0, 0, 0, 0);

async function createLoan(org, { borrowerName = `Borrower ${randomUUID().slice(0, 6)}`, globalMemberId, amount = 10000, documentCharge = 500, partner = 'Me' } = {}) {
  const r = await org.call(() => routes.loans.POST(org.req('/api/loans/consolidated?action=create', { method: 'POST', partner, body: {
    ...(globalMemberId ? { globalMemberId } : { borrowerName, contact: '9000000001' }),
    amount, documentCharge, interestRate: 500, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 2500,
    duration: 6, disbursementDate: disbursementDate.toISOString(),
  } })));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const loan = r.json;
  const entries = await prisma.transaction.findMany({ where: { loanId: loan.id }, orderBy: { id: 'asc' } });
  return { loan, entries, disbursementId: loan.transactionId, chargeId: entries.find((e) => e.type === 'DOCUMENT_CHARGE')?.id ?? null };
}

/** (c) stored running balances = the entry-order replay (rules of app/api/recalculate-balances), row by row. */
async function assertNoDrift(org, label) {
  const rows = await org.ledger();
  let total = 0;
  const partners = new Map();
  for (const row of rows) {
    const e = ledgerEffect(row);
    total += e.total;
    for (const [id, c] of e.partners) partners.set(id, (partners.get(id) || 0) + c);
    const stored = storedPartnerId(row);
    assert.equal(row.totalBalance, total, `${label}: entry #${row.id} totalBalance`);
    assert.equal(row.partnerBalance, stored ? partners.get(stored) || 0 : 0, `${label}: entry #${row.id} partnerBalance`);
  }
  return { total, partners };
}

/** The recalculate-balances route (the repair tool) changes no stored balance. */
async function assertRecalcNoop(org, label) {
  const before = (await org.ledger()).map((r) => [r.id, r.partnerBalance, r.totalBalance]);
  const res = await quiet(() => routes.recalculate.POST(org.req('/api/recalculate-balances', { method: 'POST' })));
  assert.equal(res.status, 200);
  assert.deepEqual((await org.ledger()).map((r) => [r.id, r.partnerBalance, r.totalBalance]), before, `${label}: recalculate-balances changes nothing`);
}

/**
 * Checks (a)-(d) for one delete call: `originalIds` are the record's live entries before the delete.
 * Returns the reversal rows.
 */
async function assertReversedDelete(org, result, { label, originalIds, action, reason, recordTable, recordId }) {
  assert.equal(result.status, 200, `${label}: ${JSON.stringify(result.json)}`);
  // Response: the reversed originals.
  assert.deepEqual([...result.json.reversedTransactionIds].sort((a, b) => a - b), [...originalIds].sort((a, b) => a - b), `${label}: reversedTransactionIds`);
  // (a) originals kept, each with one reversal.
  const originals = await prisma.transaction.findMany({ where: { id: { in: originalIds } }, orderBy: { id: 'asc' } });
  assert.equal(originals.length, originalIds.length, `${label}: originals kept`);
  const reversals = await prisma.transaction.findMany({ where: { reversesId: { in: originalIds } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  assert.equal(reversals.length, originalIds.length, `${label}: one reversal per original`);
  for (const o of originals) {
    const r = reversals.find((x) => x.reversesId === o.id);
    assert.ok(r, `${label}: #${o.id} reversed`);
    assert.deepEqual(
      [r.type, r.amount, r.date.getTime(), r.from_partner_id, r.to_partner_id, r.entryKind, r.createdById],
      [o.type, -o.amount, o.date.getTime(), o.from_partner_id, o.to_partner_id, 'REVERSAL', o.createdById],
      `${label}: reversal of #${o.id}`);
    assert.equal(r.note, `Reversal of #${o.id}: ${reason}`);
    assert.ok(r.createdAt > o.createdAt, `${label}: reversal appended after its original`);
  }
  // The reversals are the newest rows of the ledger (appended, in the originals' entry order).
  const all = await org.ledger();
  assert.deepEqual(all.slice(-reversals.length).map((r) => r.id), reversals.map((r) => r.id), `${label}: appended last`);
  const order = originals.slice().sort((a, b) => a.createdAt - b.createdAt || a.id - b.id).map((o) => o.id);
  assert.deepEqual(reversals.map((r) => r.reversesId), order, `${label}: reversals in entry order`);
  // (b) per type, the record's entries net to zero.
  const byType = new Map();
  for (const row of [...originals, ...reversals]) byType.set(row.type, (byType.get(row.type) || 0) + row.amount);
  for (const [type, sum] of byType) assert.equal(Math.round(sum * 100) / 100, 0, `${label}: ${type} nets to zero`);
  // (c) no drift.
  await assertNoDrift(org, label);
  // (d) audit: one attributed transaction with the reason, reversal INSERTs and the record's DELETE.
  const app = result.rows.filter((r) => r.source === 'app');
  assert.deepEqual(result.rows.filter((r) => r.source === 'db').map((r) => `${r.tableName} ${r.operation}`), [], `${label}: no unattributed rows`);
  assert.ok(app.length > 0 && app.every((r) => r.action === action && r.reason === reason), `${label}: action and reason on every row`);
  assert.equal(new Set(app.map((r) => String(r.txId))).size, 1, `${label}: one transaction`);
  const inserted = app.filter((r) => r.tableName === 'Transaction' && r.operation === 'INSERT').map((r) => Number(r.recordId)).sort((a, b) => a - b);
  assert.deepEqual(inserted, reversals.map((r) => r.id).sort((a, b) => a - b), `${label}: reversal rows logged`);
  assert.ok(app.some((r) => r.tableName === recordTable && r.operation === 'DELETE' && Number(r.recordId) === recordId), `${label}: ${recordTable} delete logged`);
  assert.equal(app.filter((r) => r.tableName === 'Transaction' && r.operation === 'DELETE').length, 0, `${label}: no ledger row deleted`);
  for (const r of app.filter((x) => x.tableName === 'Transaction' && x.operation === 'UPDATE')) {
    assert.equal(r.changedFields.length, 1, `${label}: FK link nulling only`);
    assert.ok(['loanId', 'contributionId', 'auctionId', 'balanceContributionId'].includes(r.changedFields[0]), `${label}: ${r.changedFields[0]}`);
  }
  return reversals;
}

/** (e) a second delete is refused cleanly and writes nothing. */
async function assertRefusedAgain(org, run, label) {
  const before = (await org.ledger()).length;
  const again = await org.call(run);
  assert.equal(again.status, 404, `${label}: second delete ${again.status} ${JSON.stringify(again.json)}`);
  assert.ok(again.json && typeof again.json.error === 'string', `${label}: error message`);
  assert.deepEqual(again.rows.filter((r) => r.source !== 'system'), [], `${label}: nothing written`);
  assert.equal((await org.ledger()).length, before, `${label}: no new entry`);
}

test('deletes post reversals: loans, repayments, contributions, auctions, recovery receipts', async (t) => {
  const org = await makeOrg('main');
  const { req, call } = org;
  const loanDelete = (id, reason) => () => routes.loans.DELETE(req(`/api/loans/consolidated?action=delete&id=${id}`, { method: 'DELETE', reason }));

  // Some unrelated money before and after, so running balances carry something.
  const other = await createLoan(org, { borrowerName: `Unrelated ${tag}`, amount: 3000, documentCharge: 0 });

  await t.test('loan with a document charge (linked)', async () => {
    const a = await createLoan(org, { documentCharge: 500 });
    assert.deepEqual(a.entries.map((e) => e.type), ['LOAN_DISBURSEMENT', 'DOCUMENT_CHARGE'], 'new loans link both entries by loanId');
    await createLoan(org, { amount: 2000, documentCharge: 0 }); // a later entry
    const reason = 'Loan entered twice';
    const r = await call(loanDelete(a.loan.id, reason));
    await assertReversedDelete(org, r, { label: 'loan', originalIds: [a.disbursementId, a.chargeId], action: 'loan.delete', reason, recordTable: 'Loan', recordId: a.loan.id });
    assert.equal(await prisma.loan.count({ where: { id: a.loan.id } }), 0, 'the loan is deleted');
    assert.deepEqual((await prisma.transaction.findMany({ where: { id: { in: [a.disbursementId, a.chargeId] } } })).map((e) => e.loanId), [null, null], 'links nulled with the loan');
    await assertRefusedAgain(org, loanDelete(a.loan.id, reason), 'loan');
  });

  await t.test('loan after a borrower rename, with an unlinked (older) document charge', async () => {
    const a = await createLoan(org, { borrowerName: `Ravi ${tag}`, amount: 20000, documentCharge: 700 });
    await prisma.transaction.update({ where: { id: a.chargeId }, data: { loanId: null } }); // older data: no link
    await prisma.globalMember.update({ where: { id: a.loan.borrowerId }, data: { name: `Ravi Kumar ${tag}` } });
    const reason = 'Wrong borrower picked';
    const r = await call(loanDelete(a.loan.id, reason));
    assert.equal(r.json.documentChargeWarning, undefined);
    await assertReversedDelete(org, r, { label: 'renamed loan', originalIds: [a.disbursementId, a.chargeId], action: 'loan.delete', reason, recordTable: 'Loan', recordId: a.loan.id });
  });

  await t.test('loan with a top-up entry (LoanTopUp cascades, its entry is reversed)', async () => {
    const a = await createLoan(org, { amount: 30000, documentCharge: 900 });
    const topUp = await withAudit(org.ctx({ action: 'loan.top-up' }), async (tx) => {
      const entry = await postAdjustment(tx, org.owner.id, { type: 'LOAN_DISBURSEMENT', delta: 10000, fromPartnerId: org.kavi.id,
        date: new Date(), loanId: a.loan.id, note: 'Top-up', reason: 'More money given', entryKind: 'TOPUP', enteredBy: 'Kavi' });
      const row = await tx.loanTopUp.create({ data: { loanId: a.loan.id, amount: 10000, date: entry.date, partnerId: org.kavi.id,
        transactionId: entry.id, note: 'Top-up', createdById: org.owner.id } });
      return { entry, row };
    });
    const reason = 'Loan cancelled by borrower';
    const r = await call(loanDelete(a.loan.id, reason));
    const reversals = await assertReversedDelete(org, r, { label: 'loan with top-up', originalIds: [a.disbursementId, a.chargeId, topUp.entry.id],
      action: 'loan.delete', reason, recordTable: 'Loan', recordId: a.loan.id });
    assert.equal(await prisma.loanTopUp.count({ where: { id: topUp.row.id } }), 0, 'top-up row cascades with the loan');
    assert.ok(r.rows.some((x) => x.tableName === 'LoanTopUp' && x.operation === 'DELETE'), 'top-up delete logged');
    const kaviReversal = reversals.find((x) => x.reversesId === topUp.entry.id);
    assert.equal(kaviReversal.from_partner_id, org.kavi.id, 'the top-up is reversed on its own partner');
    assert.equal(kaviReversal.entered_by, 'Me', 'entered by the active partner');
  });

  await t.test('repayment', async () => {
    const a = await createLoan(org, { amount: 10000, documentCharge: 0 });
    const added = await call(() => routes.loans.POST(req(`/api/loans/consolidated?action=add-repayment&id=${a.loan.id}`, { method: 'POST',
      body: { amount: 2500, paidDate: new Date().toISOString(), paymentType: 'REGULAR', scheduleId: 1, collected_by: org.kavi.id } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const repayment = await prisma.repayment.findUnique({ where: { id: added.json.loan.id }, include: { transaction: true } });
    assert.equal(repayment.transaction.loanId, a.loan.id, 'new repayment entries are linked to the loan');
    // A loan with a repayment cannot be deleted (unchanged rule), and nothing is written.
    const refused = await call(loanDelete(a.loan.id, 'Trying too early'));
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.rows.filter((x) => x.source !== 'system'), []);

    const reason = 'Receipt entered on the wrong loan';
    const del = () => routes.loans.DELETE(req(`/api/loans/consolidated?action=delete-repayment&id=${a.loan.id}`, { method: 'DELETE', body: { repaymentId: repayment.id }, reason }));
    const r = await call(del);
    assert.equal(r.json.message, 'Repayment deleted successfully');
    await assertReversedDelete(org, r, { label: 'repayment', originalIds: [repayment.transactionId], action: 'repayment.delete', reason, recordTable: 'Repayment', recordId: repayment.id });
    assert.equal((await prisma.loan.findUnique({ where: { id: a.loan.id } })).remainingAmount, 10000);
    assert.equal((await prisma.transaction.findUnique({ where: { id: repayment.transactionId } })).loanId, a.loan.id, 'the loan stays, so the link stays');
    await assertRefusedAgain(org, del, 'repayment');
    // Now the loan (whose only repayment was deleted) can go; the repayment pair is not reversed again.
    const r2 = await call(loanDelete(a.loan.id, 'Loan no longer needed'));
    await assertReversedDelete(org, r2, { label: 'loan after its repayment', originalIds: [a.disbursementId], action: 'loan.delete', reason: 'Loan no longer needed', recordTable: 'Loan', recordId: a.loan.id });
  });

  // Chit fund with members for the chit deletes.
  const person = (name) => prisma.globalMember.create({ data: { name: `${name} ${tag}`, contact: '9000000002', createdById: org.owner.id } });
  const fund = await prisma.chitFund.create({ data: { name: `Deletes Fund ${tag}`, totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3, startDate: new Date('2026-01-01'), createdById: org.owner.id } });
  const memberOf = async (name) => prisma.member.create({ data: { globalMemberId: (await person(name)).id, chitFundId: fund.id, contribution: 10000 } });
  const payer = await memberOf('Payer');
  const winner = await memberOf('Winner');
  const chitUrl = (action, extra = '') => `/api/chit-funds/consolidated?action=${action}&id=${fund.id}${extra}`;

  await t.test('contribution with balance payments', async () => {
    const added = await call(() => routes.chits.POST(req(chitUrl('add-contribution'), { method: 'POST', body: { memberId: payer.id, month: 2, amount: 4000, paidDate: '2026-02-10' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const contributionId = added.json.id;
    assert.equal(added.json.balance, 6000);
    const pay = async (amount, paidDate, partner) => {
      const r = await call(() => routes.chits.POST(req(chitUrl('pay-contribution-balance'), { method: 'POST', partner, body: { contributionId, amount, paidDate } })));
      assert.equal(r.status, 200, JSON.stringify(r.json));
    };
    await pay(1000, '2026-02-20');
    await createLoan(org, { amount: 1500, documentCharge: 0 }); // something in between
    await pay(5000, '2026-03-01', 'Kavi');
    const entries = await prisma.transaction.findMany({ where: { contributionId }, orderBy: { id: 'asc' } });
    assert.equal(entries.length, 3, 'the entry and both balance payments are linked by contributionId');
    const reason = 'Paid by another member';
    const del = () => routes.chits.DELETE(req(chitUrl('delete-contribution'), { method: 'DELETE', body: { contributionId }, reason }));
    const r = await call(del);
    assert.equal(r.json.success, true);
    await assertReversedDelete(org, r, { label: 'contribution', originalIds: entries.map((e) => e.id), action: 'contribution.delete', reason, recordTable: 'Contribution', recordId: contributionId });
    assert.equal(await prisma.contribution.count({ where: { id: contributionId } }), 0);
    await assertRefusedAgain(org, del, 'contribution');
  });

  await t.test('auction', async () => {
    const added = await call(() => routes.chits.POST(req(chitUrl('add-auction'), { method: 'POST', body: { winnerId: winner.id, month: 1, amount: 27000, date: '2026-01-20' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const auction = added.json;
    assert.equal((await prisma.transaction.findUnique({ where: { id: auction.transactionId } })).auctionId, auction.id, 'new payout entries are linked');
    const reason = 'Winner recorded wrongly';
    const del = () => routes.chits.DELETE(req(chitUrl('delete-auction'), { method: 'DELETE', body: { auctionId: auction.id }, reason }));
    const r = await call(del);
    await assertReversedDelete(org, r, { label: 'auction', originalIds: [auction.transactionId], action: 'auction.delete', reason, recordTable: 'Auction', recordId: auction.id });
    await assertRefusedAgain(org, del, 'auction');
  });

  await t.test('member removal leaves the ledger as it was; chit fund delete reverses the fund\'s live entries (D6)', async () => {
    const added = await call(() => routes.chits.POST(req(chitUrl('add-contribution'), { method: 'POST', body: { memberId: payer.id, month: 3, amount: 6000, paidDate: '2026-03-10' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const contributionId = added.json.id;
    for (const [amount, paidDate, partner] of [[1500, '2026-03-15', 'Kavi'], [2500, '2026-03-20', 'Me']]) {
      const r = await call(() => routes.chits.POST(req(chitUrl('pay-contribution-balance'), { method: 'POST', partner, body: { contributionId, amount, paidDate } })));
      assert.equal(r.status, 200, JSON.stringify(r.json));
    }
    const auction = await call(() => routes.chits.POST(req(chitUrl('add-auction'), { method: 'POST', partner: 'Kavi', body: { winnerId: winner.id, month: 2, amount: 26000, date: '2026-02-20' } })));
    assert.equal(auction.status, 201, JSON.stringify(auction.json));
    await createLoan(org, { amount: 900, documentCharge: 0 }); // an unrelated entry in between
    // One balance payment was already reversed by hand: the fund delete skips it (and its reversal).
    const payments = await prisma.transaction.findMany({ where: { balanceContributionId: contributionId }, orderBy: { id: 'asc' } });
    assert.equal(payments.length, 2);
    await withAudit(org.ctx(), (tx) => reverseEntry(tx, org.owner.id, payments[0].id, 'entered twice'));

    // A member with money is not removed; one without is, and no ledger row changes either way.
    const before = await org.ledger();
    const refused = await call(() => routes.chits.DELETE(req(chitUrl('remove-member', `&memberId=${payer.id}`), { method: 'DELETE', reason: 'Left the group' })));
    assert.equal(refused.status, 400);
    const spare = await memberOf('Spare');
    const removed = await call(() => routes.chits.DELETE(req(chitUrl('remove-member', `&memberId=${spare.id}`), { method: 'DELETE', reason: 'Left the group' })));
    assert.equal(removed.status, 200);
    assert.deepEqual(await org.ledger(), before, 'member removal touches no ledger row');

    // The entries linked to this fund's records, live or not (the contribution and auction deleted
    // in the tests above were reversed then, and their links are NULL now).
    const fundEntries = await prisma.transaction.findMany({
      where: { createdById: org.owner.id, OR: [{ contributionId }, { balanceContributionId: contributionId }, { auctionId: auction.json.id }] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const live = fundEntries.filter((e) => e.reversesId === null && e.id !== payments[0].id);
    assert.deepEqual(live.map((e) => e.id).sort((a, b) => a - b),
      [added.json.transactionId, payments[1].id, auction.json.transactionId].sort((a, b) => a - b), 'live: contribution, second payment, payout');

    const reason = 'Fund closed';
    const delFund = () => routes.chits.DELETE(req(chitUrl('delete'), { method: 'DELETE', reason }));
    const del = await call(delFund);
    assert.equal(del.json.success, true);
    await assertReversedDelete(org, del, { label: 'chit fund', originalIds: live.map((e) => e.id), action: 'chitfund.delete', reason, recordTable: 'ChitFund', recordId: fund.id });
    assert.equal(await prisma.chitFund.count({ where: { id: fund.id } }), 0);
    // The fund's money nets to zero per type (originals, the earlier hand reversal and the new reversals).
    const ids = fundEntries.map((e) => e.id);
    const all = await prisma.transaction.findMany({ where: { OR: [{ id: { in: ids } }, { reversesId: { in: ids } }] } });
    const byType = new Map();
    for (const row of all) byType.set(row.type, (byType.get(row.type) || 0) + row.amount);
    assert.ok(byType.size >= 2);
    for (const [type, sum] of byType) assert.equal(Math.round(sum * 100) / 100, 0, `fund ${type} nets to zero`);
    assert.ok(all.every((row) => row.contributionId === null && row.balanceContributionId === null && row.auctionId === null), 'links nulled by the FKs');
    await assertRecalcNoop(org, 'chit fund delete');
    await assertRefusedAgain(org, delFund, 'chit fund');
  });

  await t.test('chit fund delete: no entries reverses nothing; a legacy entry type refuses (409) and writes nothing', async () => {
    const makeFund = (name) => prisma.chitFund.create({ data: { name: `${name} ${tag}`, totalAmount: 20000, monthlyContribution: 10000, duration: 2, membersCount: 2, startDate: new Date('2026-01-01'), createdById: org.owner.id } });
    const empty = await makeFund('Empty fund');
    const ledgerBefore = (await org.ledger()).length;
    const r = await call(() => routes.chits.DELETE(req(`/api/chit-funds/consolidated?action=delete&id=${empty.id}`, { method: 'DELETE', reason: 'Created by mistake' })));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { success: true, reversedTransactionIds: [] });
    assert.equal((await org.ledger()).length, ledgerBefore);

    const old = await makeFund('Old fund');
    const m = await prisma.member.create({ data: { globalMemberId: (await person('Old payer')).id, chitFundId: old.id, contribution: 10000 } });
    const c = await call(() => routes.chits.POST(req(`/api/chit-funds/consolidated?action=add-contribution&id=${old.id}`, { method: 'POST', body: { memberId: m.id, month: 1, amount: 10000, paidDate: '2026-01-10' } })));
    assert.equal(c.status, 201, JSON.stringify(c.json));
    const { type: currentType } = await prisma.transaction.findUnique({ where: { id: c.json.transactionId } });
    await maintenance((tx) => tx.transaction.update({ where: { id: c.json.transactionId }, data: { type: 'chit_contribution' } })); // legacy data shape
    const before = await org.ledger();
    const refused = await call(() => routes.chits.DELETE(req(`/api/chit-funds/consolidated?action=delete&id=${old.id}`, { method: 'DELETE', reason: 'Old fund cleanup' })));
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(refused.json.error, /Cannot delete chit fund "Old fund/);
    assert.match(refused.json.error, new RegExp(`#${c.json.transactionId} \\(chit_contribution\\)`));
    assert.deepEqual(refused.rows.filter((x) => x.source !== 'system'), [], 'nothing written');
    assert.deepEqual(await org.ledger(), before);
    assert.equal(await prisma.chitFund.count({ where: { id: old.id } }), 1, 'the fund is kept');
    await maintenance((tx) => tx.transaction.update({ where: { id: c.json.transactionId }, data: { type: currentType } }));
    const ok = await call(() => routes.chits.DELETE(req(`/api/chit-funds/consolidated?action=delete&id=${old.id}`, { method: 'DELETE', reason: 'Old fund cleanup' })));
    await assertReversedDelete(org, ok, { label: 'chit fund after the type fix', originalIds: [c.json.transactionId], action: 'chitfund.delete', reason: 'Old fund cleanup', recordTable: 'ChitFund', recordId: old.id });
  });

  await t.test('recovery receipt undo (reverse) posts a reversal', async () => {
    const a = await createLoan(org, { amount: 10000, documentCharge: 0 });
    const post = (body) => routes.recovery.POST(req(`/api/loans/${a.loan.id}/recovery`, { method: 'POST', body: { requestId: randomUUID(), ...body } }), { params: Promise.resolve({ id: String(a.loan.id) }) });
    assert.equal((await call(() => post({ action: 'mark', reason: 'Borrower moved away', unpaidInterest: 500 }))).status, 200);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const collect = await call(() => post({ action: 'collect', reason: 'Paid at home', principal: 1000, interest: 200, paidDate: today, collectorId: org.kavi.id }));
    assert.equal(collect.status, 200, JSON.stringify(collect.json));
    const receiptId = collect.json.event.details.repaymentId;
    const entryId = collect.json.event.details.transactionId;
    assert.equal((await prisma.transaction.findUnique({ where: { id: entryId } })).loanId, a.loan.id);
    await createLoan(org, { amount: 700, documentCharge: 0 }); // a later entry
    const reason = 'Receipt was for another loan';
    const reverse = await call(() => post({ action: 'reverse', reason, repaymentId: receiptId }));
    assert.equal(reverse.status, 200, JSON.stringify(reverse.json));
    assert.equal(reverse.json.loan.remainingAmount, 10000);
    assert.deepEqual(reverse.json.event.details.reversalTransactionId > 0, true);
    await assertReversedDelete(org, { ...reverse, json: { reversedTransactionIds: [entryId] } },
      { label: 'recovery reverse', originalIds: [entryId], action: 'loan.recovery.reverse', reason, recordTable: 'Repayment', recordId: receiptId });
    const again = await call(() => post({ action: 'reverse', reason, repaymentId: receiptId }));
    assert.equal(again.status, 404, 'the receipt is gone: refused cleanly');
    assert.deepEqual(again.rows.filter((r) => r.source !== 'system'), []);
  });

  await t.test('an entry with a legacy type refuses the delete (409) and writes nothing', async () => {
    const a = await createLoan(org, { amount: 6000, documentCharge: 0 });
    await maintenance((tx) => tx.transaction.update({ where: { id: a.disbursementId }, data: { type: 'loan_given' } })); // pre-2025 data shape
    const before = await org.ledger();
    const r = await call(loanDelete(a.loan.id, 'Old loan cleanup'));
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error, /old entry type/);
    assert.match(r.json.error, new RegExp(`#${a.disbursementId} \\(loan_given\\)`));
    assert.deepEqual(r.rows.filter((x) => x.source !== 'system'), [], 'nothing written');
    assert.deepEqual(await org.ledger(), before);
    assert.equal(await prisma.loan.count({ where: { id: a.loan.id } }), 1, 'the loan is kept');
    // Put it back so the rest of the ledger replays with the normal rules.
    await maintenance((tx) => tx.transaction.update({ where: { id: a.disbursementId }, data: { type: 'LOAN_DISBURSEMENT' } }));
  });

  await t.test('ledger refusals map to HTTP statuses; an already reversed entry is skipped by record deletes', async () => {
    const a = await createLoan(org, { amount: 1200, documentCharge: 0 });
    await withAudit(org.ctx(), (tx) => reverseEntry(tx, org.owner.id, a.disbursementId, 'reversed by hand'));
    const second = await withAudit(org.ctx(), (tx) => reverseEntry(tx, org.owner.id, a.disbursementId, 'again')).catch((e) => e);
    assert.ok(second instanceof LedgerError && second.code === 'ALREADY_REVERSED');
    const mapped = toPublicLedgerError(second);
    assert.ok(mapped instanceof PublicError && mapped.status === 409);
    for (const [code, status] of [['NOT_FOUND', 404], ['WRONG_OWNER', 404], ['IS_REVERSAL', 409], ['INVALID', 400], ['UNSUPPORTED_TYPE', 400]]) {
      assert.equal(toPublicLedgerError(new LedgerError(code, 'x')).status, status, code);
    }
    const noCtx = new LedgerError('NO_AUDIT_CONTEXT', 'x');
    assert.equal(toPublicLedgerError(noCtx), noCtx, 'a wiring bug stays a 500');
    // The record's only entry is already reversed: deleting the loan posts nothing more.
    const r = await call(loanDelete(a.loan.id, 'Already corrected by hand'));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.reversedTransactionIds, []);
    assert.equal(await prisma.transaction.count({ where: { reversesId: a.disbursementId } }), 1);
    // reverseRecordEntries outside an audited transaction is refused.
    await assert.rejects(prisma.$transaction((tx) => reverseRecordEntries(tx, org.owner.id, { ids: [other.disbursementId], label: 'x' }, 'no context')),
      (e) => e instanceof LedgerError && e.code === 'NO_AUDIT_CONTEXT');
  });

  await t.test('whole ledger: no drift, and recalculate-balances changes nothing', async () => {
    await assertNoDrift(org, 'final');
    await assertRecalcNoop(org, 'final');
  });
});

test('bulk loan delete: parallel deletes serialise under the lock, all succeed, no drift', async () => {
  const org = await makeOrg('bulk');
  const loans = [];
  for (let i = 0; i < 6; i++) loans.push(await createLoan(org, { amount: 1000 * (i + 1), documentCharge: i % 2 ? 100 : 0 }));
  const keep = await createLoan(org, { amount: 777, documentCharge: 0 });
  const results = await Promise.all(loans.map((l) => org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete&id=${l.loan.id}`, { method: 'DELETE', reason: 'Bulk cleanup' })))));
  assert.deepEqual(results.map((r) => r.status), loans.map(() => 200), JSON.stringify(results.map((r) => r.json)));
  const reversedIds = results.flatMap((r) => r.json.reversedTransactionIds).sort((a, b) => a - b);
  assert.deepEqual(reversedIds, loans.flatMap((l) => l.entries.map((e) => e.id)).sort((a, b) => a - b), 'every entry of every loan reversed once');
  assert.equal(await prisma.loan.count({ where: { id: { in: loans.map((l) => l.loan.id) } } }), 0);
  const { total } = await assertNoDrift(org, 'bulk');
  assert.equal(total, -777, 'only the kept loan counts');
  await assertRecalcNoop(org, 'bulk');
  assert.equal(await prisma.loan.count({ where: { id: keep.loan.id } }), 1);
});
