// node tests/test-ledger-review-fixes.js --integration   (AUDIT_TEST_DB=<throwaway db>)
// Regression tests for the review findings on the append-only ledger (branch feat/ledger-reversals):
//   1. concurrent ledger writers: READ COMMITTED + the partner-balance lock, so stored running
//      balances equal an entry-order replay (no stale snapshot, no 40001 -> 500); lib/ledger refuses
//      to append under SERIALIZABLE;
//   2. an older, unlinked document charge whose amount differs from loan.documentCharge (the record
//      was edited before the ledger rule) is found by the link window without the amount; ambiguous
//      or unresolved candidates refuse a money edit (409) and make a loan delete return a warning;
//   3. a partner with ledger entries (by id or by name) cannot be deleted (409), ids stay;
//   4. the generic POST /api/transactions path appends through lib/ledger, refuses other types and
//      non-positive amounts (400);
//   5. a partner login records loans and top-ups only as its own partner (403);
//   6. "Correct amount" must stay above the live top-ups (400);
//   7. legacy rows: an empty entered_by falls back to the actor, zero-amount entries are skipped by
//      moves and reversals;
//   8. validations: no disbursement date after the first top-up, no future top-up date, optimistic
//      concurrency on contribution / auction edits (409 when the row changed meanwhile).
// Integration only targets the disposable local PostgreSQL instance (AUDIT_TEST_DB, made by
// ~/.cache/chit-fund-ui-standard/make-test-db.sh); it never uses the application DATABASE_URL.
// Raw-client fixture writes are source='db' rows on purpose, so run-audit-suite.sh runs it after
// test-audit-no-db-source.js.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');

if (!integration) {
  test('integration checks skipped (run with --integration)', () => {});
  return;
}

const DB_NAME = process.env.AUDIT_TEST_DB || 'ledger_review_fixes';
if (!/^[a-z0-9_]+$/.test(DB_NAME) || ['chit_recovery', 'ui_baseline', 'postgres', 'microfinance'].includes(DB_NAME) || DB_NAME.includes('prod')) {
  console.error(`test-ledger-review-fixes: refusing database ${JSON.stringify(DB_NAME)}`);
  process.exit(1);
}
process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
process.env.JWT_SECRET = 'ledger-review-fixes-test-secret';
require('ts-node/register/transpile-only');

const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const prisma = require('../lib/prisma').default;
const { clearActorNameCache } = require('../lib/audit/context');
const { withAudit, setAuditContext } = require('../lib/audit/withAudit');
const { appendEntry, lockPartnerBalances, reverseEntry, ledgerEffect, storedPartnerId, LedgerError } = require('../lib/ledger');
const { changeLoanRecovery } = require('../lib/loanRecoveryService');
const routes = {
  loans: require('../app/api/loans/consolidated/route'),
  chits: require('../app/api/chit-funds/consolidated/route'),
  transactions: require('../app/api/transactions/route'),
  partner: require('../app/api/partners/[id]/route'),
};

after(() => prisma.$disconnect());

const tag = randomUUID().slice(0, 8);
const round2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
};

async function makeOrg(label) {
  const owner = await prisma.user.create({ data: { name: `Fixes owner ${label} ${tag}`, email: `fixes-${label}-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
  const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
  const kavi = await prisma.partner.create({ data: { name: 'Kavi', createdById: owner.id } });
  const partnerUser = await prisma.user.create({ data: { name: `Fixes partner login ${label} ${tag}`, email: `fixes-p-${label}-${randomUUID()}@test.invalid`, password: 'unused', role: 'partner', dataOwnerId: owner.id, partnerId: me.id } });
  clearActorNameCache();
  const sign = (payload) => jwt.sign({ email: 'x@test.invalid', role: 'admin', ...payload }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const tokens = { admin: sign({ id: owner.id }), partner: sign({ id: owner.id, actorId: partnerUser.id, partnerId: me.id, role: 'partner' }) };
  const req = (path, { method = 'GET', body, partner = 'Me', reason, as = 'admin' } = {}) => new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      cookie: `auth_token=${tokens[as]}`, 'x-active-partner': partner, 'user-agent': 'LedgerReviewFixesTest/1.0',
      ...(reason ? { 'x-audit-reason': encodeURIComponent(reason) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const call = async (fn) => {
    const res = await quiet(fn);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json };
  };
  const ledger = () => prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  /** An audit context for fixture writes through lib/ledger (source 'app', attributed). */
  const ctx = (action = 'test.fixture') => ({ source: 'app', action, reason: 'test fixture', actorUserId: owner.id, actorName: 'fixture',
    actorPartnerId: null, dataOwnerId: owner.id, requestId: randomUUID(), ip: null, userAgent: null });
  return { owner, me, kavi, partnerUser, req, call, ledger, ctx };
}

const monthsAgo = (n, day = 4) => {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - n);
  d.setUTCDate(day);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};
const isoDay = (d) => d.toISOString().slice(0, 10);
const daysAfter = (d, n) => new Date(d.getTime() + n * 86400000);

async function createLoan(org, { amount = 30000, documentCharge = 0, interestRate = 900, duration = 10, disbursementDate = monthsAgo(3), partner = 'Me', as = 'admin', expect = 201 } = {}) {
  const r = await org.call(() => routes.loans.POST(org.req('/api/loans/consolidated?action=create', { method: 'POST', partner, as, body: {
    borrowerName: `Borrower ${randomUUID().slice(0, 6)}`, contact: '9000000001',
    amount, documentCharge, interestRate, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: Math.round(amount / duration + interestRate),
    duration, disbursementDate: disbursementDate.toISOString(), purpose: 'test',
  } })));
  assert.equal(r.status, expect, JSON.stringify(r.json));
  return r.json;
}
const repay = (org, loanId, period, amount, paidDate = new Date()) =>
  org.call(() => routes.loans.POST(org.req(`/api/loans/consolidated?action=add-repayment&id=${loanId}`, { method: 'POST',
    body: { amount, paidDate: paidDate.toISOString(), paymentType: 'REGULAR', scheduleId: period, collected_by: org.kavi.id } })));
const deleteRepayment = (org, loanId, repaymentId) =>
  org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete-repayment&id=${loanId}`, { method: 'DELETE', body: { repaymentId }, reason: 'Entered by mistake' })));
const topUp = (org, loanId, body, { partner = 'Me', as = 'admin', reason } = {}) =>
  org.call(() => routes.loans.POST(org.req(`/api/loans/consolidated?action=topup&id=${loanId}`, { method: 'POST', partner, as, body, reason })));
const updateLoan = (org, loanId, body, reason, { partner = 'Me' } = {}) =>
  org.call(() => routes.loans.PUT(org.req(`/api/loans/consolidated?action=update&id=${loanId}`, { method: 'PUT', partner, body: { id: loanId, ...body }, reason })));
const deleteLoan = (org, loanId, { partner = 'Me' } = {}) =>
  org.call(() => routes.loans.DELETE(org.req(`/api/loans/consolidated?action=delete&id=${loanId}`, { method: 'DELETE', partner, reason: 'Delete test loan' })));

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
  return { total: round2(total), partners };
}
const sumOf = async (where) => {
  const rows = await prisma.transaction.findMany({ where });
  const sums = {};
  for (const r of rows) sums[r.type] = round2((sums[r.type] || 0) + r.amount);
  return sums;
};
/** Runs fn(tx) with the maintenance switch on (fixture-only rewrites of protected columns). */
const maintenance = (fn) => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`;
  await tx.$executeRaw`SELECT set_config('audit.source', 'script', true)`;
  return fn(tx);
});
/** Turn a loan into a pre-branch one: its charge entry unlinked, and its record's charge edited without the ledger. */
const driftDocumentCharge = (loanId, recordCharge) => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT set_config('audit.source', 'script', true)`;
  await tx.transaction.updateMany({ where: { loanId, type: 'DOCUMENT_CHARGE' }, data: { loanId: null } });
  await tx.loan.update({ where: { id: loanId }, data: { documentCharge: recordCharge } });
});

/** Holds the owner's partner-balance lock in a READ COMMITTED writer for `ms`, after appending one entry. */
const holdLock = (org, ms, entry = { type: 'collection', amount: 1000, toPartnerId: org.me.id }) =>
  withAudit(org.ctx('test.lock-holder'), async (tx) => {
    await lockPartnerBalances(tx, org.owner.id);
    await appendEntry(tx, org.owner.id, { date: new Date(), enteredBy: 'Me', ...entry });
    await tx.$executeRawUnsafe(`SELECT pg_sleep(${ms / 1000})`);
  });

// ------------------------------------------------------------------------------------------- 1

test('1. concurrent ledger writers keep the stored running balances exact', async (t) => {
  await t.test('a repayment that waits for a READ COMMITTED lock holder builds on its commit', async () => {
    const org = await makeOrg('rc-wait');
    const loan = await createLoan(org);
    const holder = holdLock(org, 1500);
    await sleep(300);
    const r = await repay(org, loan.id, 1, 3900);
    await holder;
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const { total } = await assertNoDrift(org, 'repayment after lock holder');
    assert.equal(total, -30000 + 1000 + 3900);
  });

  await t.test('two repayments at once, and a repayment beside a repayment delete: no 500, no drift', async () => {
    const org = await makeOrg('rc-pair');
    const loan = await createLoan(org);
    const [a, b] = await Promise.all([repay(org, loan.id, 1, 3900), repay(org, loan.id, 2, 3900)]);
    assert.deepEqual([a.status, b.status], [201, 201], JSON.stringify([a.json, b.json]));
    await assertNoDrift(org, 'two repayments');
    const p1 = await prisma.repayment.findFirst({ where: { loanId: loan.id, period: 1 } });
    const [c, d] = await Promise.all([repay(org, loan.id, 3, 3900), deleteRepayment(org, loan.id, p1.id)]);
    assert.deepEqual([c.status, d.status], [201, 200], JSON.stringify([c.json, d.json]));
    const { total } = await assertNoDrift(org, 'repayment beside a delete');
    assert.equal(total, -30000 + 3 * 3900 - 3900);
  });

  await t.test('a recovery receipt that waits for a lock holder builds on its commit', async () => {
    const org = await makeOrg('rc-recovery');
    const loan = await createLoan(org);
    const context = { ownerId: org.owner.id, actorId: org.owner.id, linkedPartnerId: null, entryPartnerName: 'Me', audit: org.ctx('loan.recovery') };
    const action = (body) => changeLoanRecovery(prisma, context, loan.id, { reason: 'Test recovery action', requestId: randomUUID(), ...body });
    await action({ action: 'mark', unpaidInterest: 0 });
    const holder = holdLock(org, 1500);
    await sleep(300);
    const receipt = action({ action: 'collect', principal: 2500, interest: 0, collectorId: org.kavi.id,
      paidDate: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) });
    await holder;
    await receipt;
    const { total } = await assertNoDrift(org, 'receipt after lock holder');
    assert.equal(total, -30000 + 1000 + 2500);
  });

  await t.test('lib/ledger refuses to append under SERIALIZABLE (stale snapshot)', async () => {
    const org = await makeOrg('rc-guard');
    const before = (await org.ledger()).length;
    await assert.rejects(
      prisma.$transaction(async (tx) => {
        await setAuditContext(tx, org.ctx());
        await appendEntry(tx, org.owner.id, { type: 'collection', amount: 10, date: new Date(), toPartnerId: org.me.id, enteredBy: 'Me' });
      }, { isolationLevel: 'Serializable' }),
      (e) => e instanceof LedgerError && e.code === 'WRONG_ISOLATION');
    assert.equal((await org.ledger()).length, before);
  });
});

// ------------------------------------------------------------------------------------------- 2

test('2. an unlinked document charge with a drifted amount is found by the link window', async (t) => {
  await t.test('charge 500 on the ledger, record 800, corrected to 600: ledger 600; delete nets to zero', async () => {
    const org = await makeOrg('doc-e1');
    const loan = await createLoan(org, { documentCharge: 500 });
    const charge = await prisma.transaction.findFirst({ where: { loanId: loan.id, type: 'DOCUMENT_CHARGE' } });
    await driftDocumentCharge(loan.id, 800);
    const r = await updateLoan(org, loan.id, { documentCharge: '600' }, 'The charge was really 600');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await prisma.transaction.findUnique({ where: { id: charge.id } })).loanId, loan.id, 'the old entry is linked to its loan');
    assert.deepEqual(r.json.ledgerEntries.map((e) => [e.type, e.amount, e.entryKind]), [['DOCUMENT_CHARGE', 100, 'ADJUSTMENT']]);
    assert.equal((await sumOf({ loanId: loan.id })).DOCUMENT_CHARGE, 600);
    await assertNoDrift(org, 'after the correction');

    const del = await deleteLoan(org, loan.id);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.json.documentChargeWarning, undefined);
    assert.deepEqual(await sumOf({ createdById: org.owner.id }), { LOAN_DISBURSEMENT: 0, DOCUMENT_CHARGE: 0 });
    await assertNoDrift(org, 'after the delete');
  });

  await t.test('a date edit moves the found (drifted) charge too', async () => {
    const org = await makeOrg('doc-date');
    const loan = await createLoan(org, { documentCharge: 500 });
    const charge = await prisma.transaction.findFirst({ where: { loanId: loan.id, type: 'DOCUMENT_CHARGE' } });
    await driftDocumentCharge(loan.id, 800);
    const newDate = monthsAgo(4);
    const r = await updateLoan(org, loan.id, { disbursementDate: newDate.toISOString() }, 'Disbursed a month earlier');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const reversal = await prisma.transaction.findUnique({ where: { reversesId: charge.id } });
    assert.ok(reversal, 'the charge entry is reversed');
    const live = await prisma.transaction.findMany({ where: { loanId: loan.id, type: 'DOCUMENT_CHARGE', reversesId: null, reversedBy: { is: null } } });
    assert.deepEqual(live.map((e) => [e.amount, isoDay(e.date)]), [[500, isoDay(newDate)]], 'the charge now sits on the new date');
    await assertNoDrift(org, 'after the move');
  });

  await t.test('two drifted loans in one window: the charge cannot be told apart -> 409, nothing written', async () => {
    const org = await makeOrg('doc-ambiguous');
    const day = monthsAgo(2, 10);
    const a = await createLoan(org, { documentCharge: 500, disbursementDate: day });
    const b = await createLoan(org, { amount: 20000, documentCharge: 500, disbursementDate: day });
    await driftDocumentCharge(a.id, 800);
    await driftDocumentCharge(b.id, 900);
    const before = (await org.ledger()).length;
    const r = await updateLoan(org, a.id, { documentCharge: '700' }, 'Charge corrected');
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error, /cannot be told apart/);
    const r2 = await updateLoan(org, b.id, { documentCharge: '700' }, 'Charge corrected');
    assert.equal(r2.status, 409, JSON.stringify(r2.json));
    assert.equal((await org.ledger()).length, before, 'nothing written');
    assert.equal((await prisma.loan.findUnique({ where: { id: a.id } })).documentCharge, 800);
  });

  await t.test('an unlinked charge of that day and partner outside the window: 409 on edit, warning on delete', async () => {
    const org = await makeOrg('doc-unresolved');
    const day = monthsAgo(2, 12);
    // An unlinked charge entry on that day for Me, entered before the loan (outside its window).
    const orphan = await withAudit(org.ctx(), (tx) => appendEntry(tx, org.owner.id, { type: 'DOCUMENT_CHARGE', amount: 450, date: day, toPartnerId: org.me.id, enteredBy: 'Me', note: 'Document charge for loan to someone' }));
    const loan = await createLoan(org, { documentCharge: 0, disbursementDate: day });
    await prisma.loan.update({ where: { id: loan.id }, data: { documentCharge: 400 } });
    const before = (await org.ledger()).length;
    const r = await updateLoan(org, loan.id, { documentCharge: '300' }, 'Charge corrected');
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error, /not found for sure/);
    assert.match(r.json.error, new RegExp(`#${orphan.id}`));
    assert.equal((await org.ledger()).length, before, 'nothing written');
    const del = await deleteLoan(org, loan.id);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.match(del.json.documentChargeWarning, /not found for sure/);
    assert.deepEqual(del.json.documentChargeCandidateIds, [orphan.id]);
    assert.equal(await prisma.transaction.count({ where: { reversesId: orphan.id } }), 0, 'the unrelated entry is kept');
    await assertNoDrift(org, 'after the delete');
  });
});

// ------------------------------------------------------------------------------------------- 3

test('3. a partner with ledger entries cannot be deleted', async () => {
  const org = await makeOrg('partner-delete');
  const del = (partner) => org.call(() => routes.partner.DELETE(org.req(`/api/partners/${partner.id}`, { method: 'DELETE', reason: 'Remove partner test' }), { params: { id: String(partner.id) } }));
  const loan = await createLoan(org, { documentCharge: 500, partner: 'Kavi' });
  const before = await prisma.transaction.findMany({ where: { createdById: org.owner.id }, select: { id: true, from_partner_id: true, to_partner_id: true }, orderBy: { id: 'asc' } });
  assert.ok(before.every((e) => e.from_partner_id === org.kavi.id || e.to_partner_id === org.kavi.id));
  const r = await del(org.kavi);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.match(r.json.error, /2 ledger entries belong to this partner/);
  assert.equal(await prisma.partner.count({ where: { id: org.kavi.id } }), 1);
  assert.deepEqual(await prisma.transaction.findMany({ where: { createdById: org.owner.id }, select: { id: true, from_partner_id: true, to_partner_id: true }, orderBy: { id: 'asc' } }), before, 'partner ids intact');
  assert.ok(loan.id);

  // An older row that names the partner but carries no id.
  const old = await prisma.partner.create({ data: { name: `Old ${tag}`, createdById: org.owner.id } });
  await prisma.transaction.create({ data: { type: 'collection', amount: 10, date: new Date(), createdById: org.owner.id, to_partner: old.name, action_performer: 'seed', entered_by: 'seed', totalBalance: -29490 } });
  const r2 = await del(old);
  assert.equal(r2.status, 409, JSON.stringify(r2.json));
  assert.equal(await prisma.partner.count({ where: { id: old.id } }), 1);

  // No entries: deleted.
  const spare = await prisma.partner.create({ data: { name: `Spare ${tag}`, createdById: org.owner.id } });
  const r3 = await del(spare);
  assert.equal(r3.status, 200, JSON.stringify(r3.json));
  assert.equal(await prisma.partner.count({ where: { id: spare.id } }), 0);
});

// ------------------------------------------------------------------------------------------- 4

test('4. generic POST /api/transactions appends through lib/ledger, supported types only', async () => {
  const org = await makeOrg('generic-post');
  await createLoan(org);
  const post = (body) => org.call(() => routes.transactions.POST(org.req('/api/transactions', { method: 'POST', body })));
  const date = new Date().toISOString();
  const collection = await post({ type: 'collection', amount: '300', date, note: 'Misc collection' });
  assert.equal(collection.status, 201, JSON.stringify(collection.json));
  assert.deepEqual([collection.json.type, collection.json.amount, collection.json.to_partner_id, collection.json.toPartner?.id, collection.json.fromPartner, collection.json.entered_by],
    ['collection', 300, org.me.id, org.me.id, null, 'Me'], 'same response shape (partner objects included)');
  const expense = await post({ type: 'expense', amount: 120, date, note: 'Stationery' });
  assert.equal(expense.status, 201, JSON.stringify(expense.json));
  assert.equal(expense.json.from_partner_id, org.me.id);
  const adjust = await post({ type: 'balance_adjustment', amount: 50, date, note: 'Opening cash', to_partner_id: org.kavi.id });
  assert.equal(adjust.status, 201, JSON.stringify(adjust.json));
  const { total } = await assertNoDrift(org, 'generic entries');
  assert.equal(total, -30000 + 300 - 120 + 50);
  const audited = await prisma.auditLog.findMany({ where: { tableName: 'Transaction', recordId: collection.json.id, operation: 'INSERT' } });
  assert.deepEqual(audited.map((a) => [a.source, a.action]), [['app', 'transaction.create']]);

  const count = (await org.ledger()).length;
  for (const [body, label] of [
    [{ type: 'collection', amount: -5, date, note: 'x' }, 'negative'],
    [{ type: 'collection', amount: 0, date, note: 'x' }, 'zero'],
    [{ type: 'collection', amount: 'abc', date, note: 'x' }, 'not a number'],
    [{ type: 'LOAN_DISBURSEMENT', amount: 100, date, note: 'x', from_partner_id: org.me.id }, 'loan type'],
    [{ type: 'transfer', amount: 100, date, note: 'x', from_partner_id: org.me.id, to_partner_id: org.kavi.id }, 'old transfer'],
    [{ type: 'loan_given', amount: 100, date, note: 'x' }, 'legacy type'],
    [{ type: 'collection', amount: 100, date: 'not a date', note: 'x' }, 'bad date'],
  ]) {
    const r = await post(body);
    assert.equal(r.status, 400, `${label}: ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(typeof r.json.error, 'string');
  }
  assert.equal((await org.ledger()).length, count, 'nothing written by the refusals');
});

// ------------------------------------------------------------------------------------------- 5, 6, 8 (loans)

test('5. a partner login records loans and top-ups only as its own partner', async () => {
  const org = await makeOrg('partner-login');
  const count = async () => (await org.ledger()).length;
  const n0 = await count();
  await createLoan(org, { as: 'partner', partner: 'Kavi', expect: 403 });
  assert.equal(await count(), n0, 'no loan entry');
  const loan = await createLoan(org, { as: 'partner', partner: 'Me' });
  const n1 = await count();
  const body = { amount: 5000, date: isoDay(monthsAgo(1, 10)), note: 'More money given' };
  const refused = await topUp(org, loan.id, body, { as: 'partner', partner: 'Kavi' });
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(await count(), n1, 'no top-up entry');
  const own = await topUp(org, loan.id, body, { as: 'partner', partner: 'Me' });
  assert.equal(own.status, 201, JSON.stringify(own.json));
  // An admin may act for any partner.
  const admin = await topUp(org, loan.id, { ...body, amount: 1000 }, { partner: 'Kavi' });
  assert.equal(admin.status, 201, JSON.stringify(admin.json));
  await assertNoDrift(org, 'partner login');
});

test('6 + 8. top-up rules: correct amount above the top-ups, no date after the first top-up, no future top-up', async () => {
  const org = await makeOrg('topup-rules');
  const loan = await createLoan(org, { amount: 30000, disbursementDate: monthsAgo(3) });
  const topUpDate = monthsAgo(1, 10);
  const future = await topUp(org, loan.id, { amount: 10000, date: isoDay(daysAfter(new Date(), 2)), note: 'Money for next week' });
  assert.equal(future.status, 400, JSON.stringify(future.json));
  assert.match(future.json.error, /future/);
  const r = await topUp(org, loan.id, { amount: 10000, date: isoDay(topUpDate), note: 'Borrower needed more' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).amount, 40000);
  const count = (await org.ledger()).length;

  for (const amount of [10000, 5000]) {
    const bad = await updateLoan(org, loan.id, { amount: String(amount) }, 'Typed the wrong amount');
    assert.equal(bad.status, 400, `${amount}: ${JSON.stringify(bad.json)}`);
    assert.match(bad.json.error, /more than the 10,000 given later as top-ups/);
  }
  const late = await updateLoan(org, loan.id, { disbursementDate: daysAfter(topUpDate, 3).toISOString() }, 'Disbursed later');
  assert.equal(late.status, 400, JSON.stringify(late.json));
  assert.match(late.json.error, /cannot be after the loan's first top-up/);
  assert.equal((await org.ledger()).length, count, 'nothing written by the refusals');

  const ok = await updateLoan(org, loan.id, { amount: '35000' }, 'Original was 25,000, typed 30,000');
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await sumOf({ loanId: loan.id })).LOAN_DISBURSEMENT, 35000);
  const earlier = await updateLoan(org, loan.id, { disbursementDate: monthsAgo(3, 12).toISOString() }, 'Disbursed a week later, still before the top-up');
  assert.equal(earlier.status, 200, JSON.stringify(earlier.json));
  await assertNoDrift(org, 'top-up rules');
});

// ------------------------------------------------------------------------------------------- 7

test('7. legacy rows: empty entered_by falls back to the actor, zero-amount entries are skipped', async (t) => {
  await t.test('reversal and adjustment of a row with entered_by \'\'', async () => {
    const org = await makeOrg('legacy-name');
    const loan = await createLoan(org);
    await prisma.transaction.update({ where: { id: loan.transactionId }, data: { entered_by: '', action_performer: '' } });
    // No active partner: the original's (empty) name would be copied before the fix.
    const fix = await updateLoan(org, loan.id, { amount: '32000' }, 'Typed the wrong amount', { partner: '' });
    assert.equal(fix.status, 200, JSON.stringify(fix.json));
    const adjustment = await prisma.transaction.findFirst({ where: { loanId: loan.id, entryKind: 'ADJUSTMENT' } });
    assert.equal(adjustment.entered_by, org.owner.name, 'entered by the actor');
    const del = await deleteLoan(org, loan.id, { partner: '' });
    assert.equal(del.status, 200, JSON.stringify(del.json));
    const reversal = await prisma.transaction.findUnique({ where: { reversesId: loan.transactionId } });
    assert.deepEqual([reversal.entered_by, reversal.action_performer], [org.owner.name, org.owner.name]);
    // Directly, without an actor name in the context: 'system'.
    const loan2 = await createLoan(org);
    await prisma.transaction.update({ where: { id: loan2.transactionId }, data: { entered_by: ' ', action_performer: '' } });
    const rev = await withAudit({ ...org.ctx(), actorName: null }, (tx) => reverseEntry(tx, org.owner.id, loan2.transactionId, 'test'));
    assert.equal(rev.entered_by, 'system');
    await assertNoDrift(org, 'legacy names');
  });

  await t.test('a zero-amount entry of a loan: a date move and the delete skip it', async () => {
    const org = await makeOrg('legacy-zero');
    const loan = await createLoan(org);
    const replay = await assertNoDrift(org, 'before the zero row');
    const zero = await withAudit(org.ctx(), (tx) => tx.transaction.create({ data: {
      type: 'LOAN_DISBURSEMENT', amount: 0, date: new Date(loan.disbursementDate), createdById: org.owner.id, from_partner_id: org.me.id,
      entered_by: '', action_performer: '', entryKind: 'ADJUSTMENT', loanId: loan.id,
      partnerBalance: replay.partners.get(org.me.id), totalBalance: replay.total,
    } }));
    const moved = await updateLoan(org, loan.id, { disbursementDate: monthsAgo(4).toISOString() }, 'Disbursed a month earlier');
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(await prisma.transaction.count({ where: { reversesId: zero.id } }), 0, 'the zero row is not moved');
    const del = await deleteLoan(org, loan.id);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(await prisma.transaction.count({ where: { reversesId: zero.id } }), 0, 'nor reversed');
    assert.deepEqual(await sumOf({ createdById: org.owner.id }), { LOAN_DISBURSEMENT: 0 });
    await assertNoDrift(org, 'zero row');
  });
});

// ------------------------------------------------------------------------------------------- 8 (chit funds)

test('8. contribution and auction edits refuse a stale row (optimistic concurrency, 409)', async (t) => {
  const org = await makeOrg('stale');
  const person = (name) => prisma.globalMember.create({ data: { name: `${name} ${tag}`, contact: '9000000002', createdById: org.owner.id } });
  const fund = await prisma.chitFund.create({ data: { name: `Stale Fund ${tag}`, totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3, startDate: new Date('2026-01-01'), createdById: org.owner.id } });
  const memberOf = async (name) => prisma.member.create({ data: { globalMemberId: (await person(name)).id, chitFundId: fund.id, contribution: 10000 } });
  const payer = await memberOf('Payer');
  const winner = await memberOf('Winner');
  const url = (action) => `/api/chit-funds/consolidated?action=${action}&id=${fund.id}`;
  const put = (action, body, reason) => org.call(() => routes.chits.PUT(org.req(url(action), { method: 'PUT', body, reason })));

  await t.test('contribution', async () => {
    const added = await org.call(() => routes.chits.POST(org.req(url('add-contribution'), { method: 'POST', partner: 'Kavi', body: { memberId: payer.id, month: 2, amount: 4000, paidDate: '2026-02-10' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const c = added.json;
    const stale = await put('update-contribution', { contributionId: c.id, notes: 'x', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    const fresh = await put('update-contribution', { contributionId: c.id, notes: 'paid by son', expectedUpdatedAt: c.updatedAt });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json));

    // A change committed between the edit's read and its lock (e.g. a balance payment) -> 409.
    const count = (await org.ledger()).length;
    const holder = withAudit(org.ctx('test.balance-payment'), async (tx) => {
      await lockPartnerBalances(tx, org.owner.id);
      await tx.contribution.update({ where: { id: c.id }, data: { balance: 0, balancePaymentStatus: 'Paid' } });
      await tx.$executeRawUnsafe('SELECT pg_sleep(1.2)');
    });
    await sleep(300);
    const edit = await put('update-contribution', { contributionId: c.id, amount: 5000 }, 'Paid 5,000 not 4,000');
    await holder;
    assert.equal(edit.status, 409, JSON.stringify(edit.json));
    assert.match(edit.json.error, /changed by someone else/);
    const row = await prisma.contribution.findUnique({ where: { id: c.id } });
    assert.deepEqual([row.amount, row.balance, row.balancePaymentStatus], [4000, 0, 'Paid'], 'the payment is not overwritten');
    assert.equal((await org.ledger()).length, count, 'no adjustment posted');
  });

  await t.test('auction', async () => {
    const added = await org.call(() => routes.chits.POST(org.req(url('add-auction'), { method: 'POST', body: { winnerId: winner.id, month: 1, amount: 25000, date: '2026-01-20' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const a = added.json;
    const stale = await put('update-auction', { auctionId: a.id, notes: 'x', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    const count = (await org.ledger()).length;
    const holder = withAudit(org.ctx('test.auction-edit'), async (tx) => {
      await lockPartnerBalances(tx, org.owner.id);
      await tx.auction.update({ where: { id: a.id }, data: { notes: 'edited elsewhere' } });
      await tx.$executeRawUnsafe('SELECT pg_sleep(1.2)');
    });
    await sleep(300);
    const edit = await put('update-auction', { auctionId: a.id, amount: 24000 }, 'Payout was 24,000');
    await holder;
    assert.equal(edit.status, 409, JSON.stringify(edit.json));
    const row = await prisma.auction.findUnique({ where: { id: a.id } });
    assert.deepEqual([row.amount, row.notes], [25000, 'edited elsewhere']);
    assert.equal((await org.ledger()).length, count, 'no adjustment posted');
    const ok = await put('update-auction', { auctionId: a.id, amount: 24000 }, 'Payout was 24,000');
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    await assertNoDrift(org, 'chit edits');
  });
});
