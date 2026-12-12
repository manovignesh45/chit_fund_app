// node tests/test-ledger-guard.js [--integration]   (AUDIT_TEST_DB=<throwaway db>)
// The append-only guard on "Transaction" (plan: ~/.claude/plans/ledger-corrections-plan.md,
// section 3.5 and Phase 4; docs/ledger-rules.md): ledger_transaction_guard() in migration
// 20261213_ledger_reversals (extras). Without the transaction-local switch
// `set_config('ledger.maintenance', 'on', true)`:
//   - DELETE and TRUNCATE (also via TRUNCATE ... CASCADE of another table) are refused;
//   - UPDATE of amount, type, date, createdById, createdAt, reversesId, entryKind, the partner name
//     snapshots, and from_partner_id / to_partner_id (to another partner and to NULL: a partner with
//     entries cannot be deleted, the FK's SET NULL is refused) is refused;
//   - balances, note, category, entered_by, action_performer, the record links and updatedAt are free.
// Then the app paths still work with the guard on: the recalculate-balances route (balances only),
// the transactions classify route (category only), and a full flow through the real route handlers
// (loan, top-up, repayment, money edit, repayment / loan / contribution / chit fund deletes), with
// no drift against an entry-order replay.
// Static checks run always; the rest only with --integration, and only against the disposable
// local PostgreSQL instance (port 55439, a DB made by ~/.cache/chit-fund-ui-standard/make-test-db.sh,
// which applies the ledger extras). It never uses the application DATABASE_URL.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
const DB_NAME = process.env.AUDIT_TEST_DB || 'ledger_guard';
if (integration) {
  if (!/^[a-z0-9_]+$/.test(DB_NAME) || ['chit_recovery', 'ui_baseline', 'postgres', 'microfinance'].includes(DB_NAME) || DB_NAME.includes('prod')) {
    console.error(`test-ledger-guard: refusing database ${JSON.stringify(DB_NAME)}`);
    process.exit(1);
  }
  process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
  process.env.JWT_SECRET = 'ledger-guard-test-secret';
}
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const { randomUUID } = require('node:crypto');

const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261213_ledger_reversals', 'migration.sql');
const migrationSql = fs.readFileSync(MIGRATION, 'utf8');
const extras = migrationSql.slice(migrationSql.indexOf('-- ledger-extras: begin'));

const PROTECTED = {
  amount: 999, type: 'DOCUMENT_CHARGE', date: new Date('2020-01-01T00:00:00Z'), createdAt: new Date('2020-01-01T00:00:00Z'),
  entryKind: 'ADJUSTMENT', from_partner: 'Someone else', to_partner: 'Someone else',
};

// ---------------------------------------------------------------------------------------------
// Static: the guard lives in the re-runnable extras, after the backfill, and is documented.
// ---------------------------------------------------------------------------------------------

test('migration: the guard is in the re-runnable extras, after the link backfill', () => {
  assert.ok(migrationSql.indexOf('-- ledger-extras: begin') > 0, 'marker present');
  assert.match(extras, /CREATE OR REPLACE FUNCTION ledger_transaction_guard\(\) RETURNS trigger/);
  assert.match(extras, /DROP TRIGGER IF EXISTS ledger_transaction_append_only ON "Transaction";\s*CREATE TRIGGER ledger_transaction_append_only BEFORE UPDATE OR DELETE ON "Transaction"\s+FOR EACH ROW EXECUTE FUNCTION ledger_transaction_guard\(\);/);
  assert.match(extras, /DROP TRIGGER IF EXISTS ledger_transaction_no_truncate ON "Transaction";\s*CREATE TRIGGER ledger_transaction_no_truncate BEFORE TRUNCATE ON "Transaction"\s+FOR EACH STATEMENT EXECUTE FUNCTION ledger_transaction_guard\(\);/);
  assert.ok(extras.indexOf('ledger_transaction_guard') > extras.lastIndexOf('UPDATE "Transaction" t SET'), 'created after the backfill UPDATEs');
  assert.match(extras, /current_setting\('ledger\.maintenance', true\)/);
  for (const col of ['amount', 'type', 'date', '"createdById"', '"createdAt"', '"reversesId"', '"entryKind"', 'from_partner', 'to_partner', 'from_partner_id', 'to_partner_id']) {
    assert.match(extras, new RegExp(`NEW\\.${col.replace(/"/g, '"')} IS DISTINCT FROM OLD\\.${col.replace(/"/g, '"')}`), `${col} is checked`);
  }
  assert.doesNotMatch(extras, /^\s*(BEGIN|COMMIT)\s*;/m, 'Prisma runs the file in one transaction itself');
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ledger-rules.md'), 'utf8');
  assert.match(doc, /set_config\('ledger\.maintenance', 'on', true\)/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'docs', 'audit-log.md'), 'utf8'), /ledger-rules\.md/);
});

if (!integration) {
  test('integration checks skipped (run with --integration)', () => {});
  return;
}

// ---------------------------------------------------------------------------------------------
// Integration
// ---------------------------------------------------------------------------------------------

const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const prisma = require('../lib/prisma').default;
const { clearActorNameCache } = require('../lib/audit/context');
const { withAudit } = require('../lib/audit/withAudit');
const { appendEntry, reverseEntry, ledgerEffect, storedPartnerId } = require('../lib/ledger');
const routes = {
  loans: require('../app/api/loans/consolidated/route'),
  chits: require('../app/api/chit-funds/consolidated/route'),
  recalculate: require('../app/api/recalculate-balances/route'),
  classify: require('../app/api/transactions/classify/route'),
};

after(() => prisma.$disconnect());

const tag = randomUUID().slice(0, 8);
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error, console.time, console.timeEnd];
  console.log = () => {}; console.warn = () => {}; console.error = () => {}; console.time = () => {}; console.timeEnd = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error, console.time, console.timeEnd] = saved; }
};
const APPEND_ONLY = /Ledger is append-only/;
/** Runs fn(tx) in a transaction with the maintenance switch on (transaction-local). */
const maintenance = (fn) => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`;
  return fn(tx);
});

async function makeOrg(label) {
  const owner = await prisma.user.create({ data: { name: `Guard owner ${label} ${tag}`, email: `guard-${label}-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
  const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
  const kavi = await prisma.partner.create({ data: { name: 'Kavi', createdById: owner.id } });
  clearActorNameCache();
  const token = jwt.sign({ id: owner.id, email: 'x@test.invalid', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const req = (url, { method = 'GET', body, partner = 'Me', reason } = {}) => new NextRequest(`http://localhost${url}`, {
    method,
    headers: {
      cookie: `auth_token=${token}`, 'x-active-partner': partner, 'user-agent': 'LedgerGuardTest/1.0',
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
  const ctx = (extra = {}) => ({ source: 'app', action: 'test.fixture', reason: 'test fixture', actorUserId: owner.id, actorName: 'Fixture',
    actorPartnerId: null, dataOwnerId: owner.id, requestId: randomUUID(), ip: null, userAgent: null, ...extra });
  const post = (data) => withAudit(ctx(), (tx) => appendEntry(tx, owner.id, { enteredBy: 'Me', date: new Date('2026-03-01T00:00:00Z'), ...data }));
  return { owner, me, kavi, req, call, ledger, ctx, post };
}

/** Stored running balances = the entry-order replay (rules of app/api/recalculate-balances). */
async function assertNoDrift(org, label) {
  let total = 0;
  const partners = new Map();
  for (const row of await org.ledger()) {
    const e = ledgerEffect(row);
    total += e.total;
    for (const [id, c] of e.partners) partners.set(id, (partners.get(id) || 0) + c);
    const stored = storedPartnerId(row);
    assert.equal(row.totalBalance, total, `${label}: entry #${row.id} totalBalance`);
    assert.equal(row.partnerBalance, stored ? partners.get(stored) || 0 : 0, `${label}: entry #${row.id} partnerBalance`);
  }
}

test('the guard is installed on the test DB', async () => {
  const triggers = await prisma.$queryRaw`SELECT tgname FROM pg_trigger WHERE tgrelid = '"Transaction"'::regclass AND NOT tgisinternal ORDER BY tgname`;
  const names = triggers.map((t) => t.tgname);
  assert.ok(names.includes('ledger_transaction_append_only') && names.includes('ledger_transaction_no_truncate'), `triggers: ${names.join(', ')}`);
});

test('DELETE, TRUNCATE and protected UPDATEs are refused; free columns are not', async (t) => {
  const org = await makeOrg('rules');
  const e = await org.post({ type: 'RECORD_AMOUNT', amount: 5000, toPartnerId: org.me.id, note: 'start' });
  const other = await org.post({ type: 'RECORD_AMOUNT', amount: 700, toPartnerId: org.kavi.id });
  const borrower = await prisma.globalMember.create({ data: { name: `Guard borrower ${tag}`, contact: '9000000003', createdById: org.owner.id } });
  const loan = await withAudit(org.ctx(), (tx) => tx.loan.create({ data: {
    borrowerId: borrower.id, amount: 1000, interestRate: 0, duration: 10, loanType: 'Monthly', repaymentType: 'Monthly',
    disbursementDate: new Date('2026-03-01T00:00:00Z'), remainingAmount: 1000, createdById: org.owner.id,
  } }));
  const row = () => prisma.transaction.findUnique({ where: { id: e.id } });
  const original = await row();

  await t.test('DELETE is refused (Prisma and raw SQL), with a clear message', async () => {
    await assert.rejects(prisma.transaction.delete({ where: { id: e.id } }), (err) => APPEND_ONLY.test(err.message) && /cannot be deleted/.test(err.message));
    await assert.rejects(prisma.transaction.deleteMany({ where: { createdById: org.owner.id } }), APPEND_ONLY);
    await assert.rejects(prisma.$executeRawUnsafe(`DELETE FROM "Transaction" WHERE id = ${e.id}`), APPEND_ONLY);
    await assert.rejects(withAudit(org.ctx(), (tx) => tx.transaction.delete({ where: { id: e.id } })), APPEND_ONLY, 'audit context does not lift it');
    assert.ok(await row());
  });

  await t.test('UPDATE of each protected column is refused and names the column', async () => {
    for (const [col, value] of Object.entries(PROTECTED)) {
      await assert.rejects(prisma.transaction.update({ where: { id: e.id }, data: { [col]: value } }),
        (err) => APPEND_ONLY.test(err.message) && err.message.includes(`cannot change ${col}`), col);
    }
    await assert.rejects(prisma.transaction.update({ where: { id: e.id }, data: { reversesId: other.id } }), /cannot change reversesId/);
    await assert.rejects(prisma.$executeRawUnsafe(`UPDATE "Transaction" SET "createdById" = ${org.owner.id} + 0 * id, "createdAt" = "createdAt" - interval '1 day' WHERE id = ${e.id}`),
      /cannot change createdAt/);
    const otherOwner = await prisma.user.create({ data: { name: `Guard other ${tag}`, email: `guard-other-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
    await assert.rejects(prisma.transaction.update({ where: { id: e.id }, data: { createdById: otherOwner.id } }), /cannot change createdById/);
    // several at once: all named
    await assert.rejects(prisma.transaction.updateMany({ where: { id: e.id }, data: { amount: 1, type: 'LOAN_REPAYMENT' } }), /cannot change amount, type/);
    // partner ids: to another partner refused, from NULL to a partner refused
    await assert.rejects(prisma.transaction.update({ where: { id: e.id }, data: { to_partner_id: org.kavi.id } }), /cannot change to_partner_id/);
    await assert.rejects(prisma.transaction.update({ where: { id: e.id }, data: { from_partner_id: org.kavi.id } }), /cannot change from_partner_id/);
    const now = await row();
    assert.deepEqual({ ...now, updatedAt: null }, { ...original, updatedAt: null }, 'nothing changed');
  });

  await t.test('balances, note, category, entered_by, action_performer, links and updatedAt are free', async () => {
    await prisma.transaction.update({ where: { id: e.id }, data: { partnerBalance: 1, totalBalance: 2 } });
    await withAudit(org.ctx(), (tx) => tx.transaction.update({ where: { id: e.id }, data: {
      note: 'edited note', category: 'OTHER_INCOME', entered_by: 'Kavi', action_performer: 'Kavi', loanId: loan.id,
    } }));
    await prisma.transaction.update({ where: { id: e.id }, data: { loanId: null, partnerBalance: original.partnerBalance, totalBalance: original.totalBalance } });
    // a no-op write of a protected column (same value) is not a change
    await prisma.transaction.update({ where: { id: e.id }, data: { amount: original.amount, type: original.type, date: original.date } });
    const now = await row();
    assert.equal(now.note, 'edited note'); assert.equal(now.category, 'OTHER_INCOME'); assert.equal(now.entered_by, 'Kavi');
    assert.equal(now.amount, original.amount); assert.equal(now.partnerBalance, original.partnerBalance);
  });

  await t.test('a partner id never becomes NULL: deleting a partner with entries is refused (the FK SET NULL fails)', async () => {
    const temp = await prisma.partner.create({ data: { name: `Temp ${tag}`, createdById: org.owner.id } });
    const a = await org.post({ type: 'RECORD_AMOUNT', amount: 300, toPartnerId: temp.id });
    const b = await org.post({ type: 'PARTNER_TO_PARTNER', amount: 50, fromPartnerId: temp.id, toPartnerId: org.me.id });
    // FK ON DELETE SET NULL runs an UPDATE on "Transaction": refused, so the partner delete fails.
    await assert.rejects(
      withAudit(org.ctx({ action: 'partner.delete', reason: 'test' }), (tx) => tx.partner.delete({ where: { id: temp.id } })),
      /cannot change (to|from)_partner_id/);
    assert.equal(await prisma.partner.count({ where: { id: temp.id } }), 1, 'the partner is still there');
    const [a2, b2] = await Promise.all([a, b].map((x) => prisma.transaction.findUnique({ where: { id: x.id } })));
    assert.equal(a2.to_partner_id, temp.id); assert.equal(b2.from_partner_id, temp.id); assert.equal(b2.to_partner_id, org.me.id);
    // A direct write to NULL: refused too. Only the maintenance switch lifts it.
    await assert.rejects(prisma.transaction.update({ where: { id: b.id }, data: { to_partner_id: null } }), /cannot change to_partner_id/);
    await assert.rejects(prisma.transaction.update({ where: { id: a.id }, data: { to_partner_id: null } }), /cannot change to_partner_id/);
    await maintenance((tx) => tx.transaction.update({ where: { id: b.id }, data: { to_partner_id: null } }));
    await maintenance((tx) => tx.transaction.update({ where: { id: b.id }, data: { to_partner_id: org.me.id } }));
  });

  await t.test('TRUNCATE is refused, also through TRUNCATE ... CASCADE of another table', async () => {
    // (a plain TRUNCATE "Transaction" already fails on the foreign keys that reference it)
    await assert.rejects(prisma.$executeRawUnsafe('TRUNCATE "Transaction" CASCADE'), (err) => APPEND_ONLY.test(err.message) && /TRUNCATE/.test(err.message));
    await assert.rejects(prisma.$executeRawUnsafe('TRUNCATE "Transaction", "Contribution", "Auction", "Loan", "Repayment", "LoanTopUp" RESTART IDENTITY CASCADE'), APPEND_ONLY);
    await assert.rejects(prisma.$executeRawUnsafe('TRUNCATE "Loan" CASCADE'), APPEND_ONLY, 'Transaction.loanId makes the cascade reach the ledger');
    assert.ok(await prisma.transaction.count() > 0);
  });

  await t.test('the maintenance switch lifts the guard for its own transaction only', async () => {
    const victim = await org.post({ type: 'RECORD_AMOUNT', amount: 10, toPartnerId: org.me.id });
    const ROLLBACK = new Error('rollback on purpose');
    await assert.rejects(maintenance(async (tx) => {
      await tx.transaction.update({ where: { id: victim.id }, data: { amount: 11, date: new Date('2026-01-01T00:00:00Z') } });
      await tx.transaction.delete({ where: { id: victim.id } });
      await tx.$executeRawUnsafe('TRUNCATE "Transaction" CASCADE');
      throw ROLLBACK;
    }), (err) => err === ROLLBACK);
    assert.equal((await prisma.transaction.findUnique({ where: { id: victim.id } })).amount, 10, 'rolled back');
    // committed repair: the change is still audited (source 'db' without app context)
    const mark = (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;
    await maintenance((tx) => tx.transaction.update({ where: { id: victim.id }, data: { amount: 12 } }));
    const logged = await prisma.auditLog.findMany({ where: { id: { gt: mark }, tableName: 'Transaction', recordId: victim.id } });
    assert.deepEqual(logged.map((r) => [r.operation, r.changedFields]), [['UPDATE', ['amount']]]);
    // the next transaction on any connection is guarded again (is_local = true)
    for (let i = 0; i < 3; i++) await assert.rejects(prisma.transaction.update({ where: { id: victim.id }, data: { amount: 13 } }), APPEND_ONLY);
    // other values than 'on' do not lift it
    await assert.rejects(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'yes', true)`;
      await tx.transaction.delete({ where: { id: victim.id } });
    }), APPEND_ONLY);
    await maintenance((tx) => tx.transaction.update({ where: { id: victim.id }, data: { amount: 10 } }));
  });

  await t.test('reversals still work: the guard does not block appending', async () => {
    const before = (await org.ledger()).length;
    const rev = await withAudit(org.ctx(), (tx) => reverseEntry(tx, org.owner.id, other.id, 'guard check'));
    assert.equal(rev.amount, -700);
    assert.equal((await org.ledger()).length, before + 1);
  });
});

test('recalculate-balances and classify work with the guard on', async (t) => {
  const org = await makeOrg('recalc');
  for (const [amount, partner] of [[1000, 'me'], [250, 'kavi'], [-100, 'me']]) {
    await org.post({ type: 'RECORD_AMOUNT', amount, toPartnerId: org[partner].id, ...(amount < 0 ? { entryKind: 'ADJUSTMENT' } : {}) });
  }
  await org.post({ type: 'PARTNER_TO_PARTNER', amount: 300, fromPartnerId: org.me.id, toPartnerId: org.kavi.id });
  await assertNoDrift(org, 'before');

  await t.test('recalculate-balances repairs broken stored balances (balance columns only)', async () => {
    const rows = await org.ledger();
    for (const r of rows) await prisma.transaction.update({ where: { id: r.id }, data: { partnerBalance: 123, totalBalance: 456 } });
    const res = await org.call(() => routes.recalculate.POST(org.req('/api/recalculate-balances', { method: 'POST' })));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    await assertNoDrift(org, 'after recalculate');
    const after = await org.ledger();
    assert.deepEqual(after.map((r) => [r.id, r.type, r.amount, r.date.getTime(), r.createdAt.getTime()]),
      rows.map((r) => [r.id, r.type, r.amount, r.date.getTime(), r.createdAt.getTime()]), 'money columns untouched');
  });

  await t.test('classify sets the category of Record Amount entries', async () => {
    const entry = (await org.ledger()).find((r) => r.type === 'RECORD_AMOUNT');
    const res = await org.call(() => routes.classify.PATCH(org.req('/api/transactions/classify', { method: 'PATCH', body: { items: [{ id: entry.id, category: 'OTHER_INCOME' }] } })));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await prisma.transaction.findUnique({ where: { id: entry.id } })).category, 'OTHER_INCOME');
  });
});

test('a full flow through the routes works with the guard on, with no drift', async () => {
  const org = await makeOrg('flow');
  const { req, call } = org;
  const loans = (action, id, opts) => () => (opts.method === 'POST' ? routes.loans.POST : opts.method === 'PUT' ? routes.loans.PUT : routes.loans.DELETE)(
    req(`/api/loans/consolidated?action=${action}${id ? `&id=${id}` : ''}`, opts));
  const disbursementDate = new Date();
  disbursementDate.setMonth(disbursementDate.getMonth() - 2);
  disbursementDate.setDate(4);
  disbursementDate.setHours(0, 0, 0, 0);

  // loan with a document charge
  const created = await call(loans('create', null, { method: 'POST', body: {
    borrowerName: `Flow borrower ${tag}`, contact: '9000000004', amount: 30000, documentCharge: 600, interestRate: 900,
    loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 3000, duration: 10, disbursementDate: disbursementDate.toISOString(),
  } }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const loanId = created.json.id;

  // top-up by Kavi
  const topUpDate = new Date(disbursementDate); topUpDate.setDate(topUpDate.getDate() + 10);
  const topUp = await call(loans('topup', loanId, { method: 'POST', partner: 'Kavi', body: { amount: 10000, date: topUpDate.toISOString(), note: 'More money given' } }));
  assert.equal(topUp.status, 201, JSON.stringify(topUp.json));

  // money edit: document charge 600 -> 800 (an adjustment entry)
  const edited = await call(loans('update', loanId, { method: 'PUT', body: { id: loanId, documentCharge: 800 }, reason: 'Charge typed wrong' }));
  assert.equal(edited.status, 200, JSON.stringify(edited.json));

  // repayment, then delete it (reversal)
  const repaid = await call(loans('add-repayment', loanId, { method: 'POST', body: {
    amount: 4200, paidDate: new Date().toISOString(), paymentType: 'REGULAR', scheduleId: 1, collected_by: org.kavi.id,
  } }));
  assert.equal(repaid.status, 201, JSON.stringify(repaid.json));
  const repayment = await prisma.repayment.findFirst({ where: { loanId }, orderBy: { id: 'desc' } });
  const delRepayment = await call(loans('delete-repayment', loanId, { method: 'DELETE', body: { repaymentId: repayment.id }, reason: 'Wrong loan' }));
  assert.equal(delRepayment.status, 200, JSON.stringify(delRepayment.json));

  // chit fund: contribution with a balance payment, an auction, then delete the fund (D6)
  const person = (name) => prisma.globalMember.create({ data: { name: `${name} ${tag}`, contact: '9000000005', createdById: org.owner.id } });
  const fund = await prisma.chitFund.create({ data: { name: `Guard fund ${tag}`, totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3, startDate: new Date('2026-01-01'), createdById: org.owner.id } });
  const member = async (name) => prisma.member.create({ data: { globalMemberId: (await person(name)).id, chitFundId: fund.id, contribution: 10000 } });
  const payer = await member('Payer');
  const winner = await member('Winner');
  const chit = (action, opts) => () => (opts.method === 'POST' ? routes.chits.POST : routes.chits.DELETE)(req(`/api/chit-funds/consolidated?action=${action}&id=${fund.id}`, opts));
  const contribution = await call(chit('add-contribution', { method: 'POST', body: { memberId: payer.id, month: 2, amount: 7000, paidDate: '2026-02-10' } }));
  assert.equal(contribution.status, 201, JSON.stringify(contribution.json));
  assert.equal(contribution.json.balance, 3000, 'part paid');
  const paid = await call(chit('pay-contribution-balance', { method: 'POST', partner: 'Kavi', body: { contributionId: contribution.json.id, amount: 2000, paidDate: '2026-02-15' } }));
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  const auction = await call(chit('add-auction', { method: 'POST', body: { winnerId: winner.id, month: 1, amount: 27000, date: '2026-01-20' } }));
  assert.equal(auction.status, 201, JSON.stringify(auction.json));
  const delContribution = await call(chit('delete-contribution', { method: 'DELETE', body: { contributionId: contribution.json.id }, reason: 'Wrong member' }));
  assert.equal(delContribution.status, 200, JSON.stringify(delContribution.json));
  const delFund = await call(chit('delete', { method: 'DELETE', reason: 'Fund closed' }));
  assert.equal(delFund.status, 200, JSON.stringify(delFund.json));
  assert.deepEqual(delFund.json.reversedTransactionIds, [auction.json.transactionId], 'only the auction payout was still live');

  // delete the loan (disbursement, charge, adjustment, top-up: all reversed)
  const delLoan = await call(loans('delete', loanId, { method: 'DELETE', reason: 'Loan cancelled' }));
  assert.equal(delLoan.status, 200, JSON.stringify(delLoan.json));

  // Every entry nets to zero (all records are gone), nothing was deleted, no drift.
  const rows = await org.ledger();
  assert.ok(rows.length >= 14, `ledger rows: ${rows.length}`);
  const byType = new Map();
  for (const r of rows) byType.set(r.type, (byType.get(r.type) || 0) + r.amount);
  for (const [type, sum] of byType) assert.equal(Math.round(sum * 100) / 100, 0, `${type} nets to zero`);
  const originals = rows.filter((r) => r.reversesId === null);
  const reversed = new Set(rows.filter((r) => r.reversesId !== null).map((r) => r.reversesId));
  assert.deepEqual(originals.filter((r) => !reversed.has(r.id)).map((r) => `#${r.id} ${r.type}`), [], 'every original is reversed');
  await assertNoDrift(org, 'flow');
  const recalc = await call(() => routes.recalculate.POST(req('/api/recalculate-balances', { method: 'POST' })));
  assert.equal(recalc.status, 200);
  assert.deepEqual((await org.ledger()).map((r) => [r.id, r.partnerBalance, r.totalBalance]), rows.map((r) => [r.id, r.partnerBalance, r.totalBalance]), 'recalculate changes nothing');
});
