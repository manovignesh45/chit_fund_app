// node tests/test-ledger-core.js [--integration]
// Ledger foundation (plan: ~/.claude/plans/ledger-corrections-plan.md, Phase 1): lib/ledger
// appendEntry / reverseEntry / reverseEntries / postAdjustment, negative amounts in the balance
// rules, and migration 20261213_ledger_reversals (LoanTopUp audit triggers, link backfill).
// Integration mode exclusively targets the disposable local PostgreSQL instance below (port 55439,
// AUDIT_TEST_DB, a DB made by ~/.cache/chit-fund-ui-standard/make-test-db.sh, which applies the
// audit migration and the ledger extras). It never uses the application DATABASE_URL.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
const PGSOCK = '/tmp/chit-recovery-pg-socket';
const PGPORT = 55439;
const DB_NAME = process.env.AUDIT_TEST_DB || 'chit_recovery';
if (integration) {
  process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:${PGPORT}/${DB_NAME}?host=${PGSOCK}`;
}
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { ledgerEffect, storedPartnerId, LEDGER_TYPES } = require('../lib/ledger/effects');
const { calculateTransactionBalance, getTotalBalanceChange } = require('../lib/balanceCalculator');

const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261213_ledger_reversals', 'migration.sql');
const migrationSql = fs.readFileSync(MIGRATION, 'utf8');
const MARKER = '-- ledger-extras: begin';

// ---------------------------------------------------------------------------------------------
// Unit: the balance rules handle negative amounts, and lib/ledger agrees with the existing code.
// ---------------------------------------------------------------------------------------------

test('ledgerEffect is linear: a negated amount exactly cancels every effect', () => {
  const shapes = [
    { from_partner_id: 1, to_partner_id: null },
    { from_partner_id: null, to_partner_id: 2 },
    { from_partner_id: 1, to_partner_id: 2 },
    { from_partner_id: null, to_partner_id: null },
  ];
  for (const type of [...LEDGER_TYPES, 'loan_given', 'unknown']) {
    for (const shape of shapes) {
      const a = ledgerEffect({ type, amount: 1234.5, ...shape });
      const b = ledgerEffect({ type, amount: -1234.5, ...shape });
      assert.equal(a.total + b.total, 0, `${type} total`);
      for (const [id, change] of a.partners) assert.equal(change + b.partners.get(id), 0, `${type} partner ${id}`);
      assert.deepEqual([...a.partners.keys()].sort(), [...b.partners.keys()].sort(), `${type} same partners`);
    }
  }
});

test('ledgerEffect matches calculateTransactionBalance (stored partner) and getTotalBalanceChange, for both signs', () => {
  const shapes = [
    { from_partner_id: 1, to_partner_id: null },
    { from_partner_id: null, to_partner_id: 2 },
    { from_partner_id: 1, to_partner_id: 2 },
  ];
  for (const type of LEDGER_TYPES) {
    for (const shape of shapes) {
      for (const amount of [750, -750]) {
        const row = { type, amount, ...shape };
        const effect = ledgerEffect(row);
        const stored = storedPartnerId(row);
        const calc = calculateTransactionBalance(row, stored, 10_000, 50_000);
        assert.equal(calc.totalBalance - 50_000, effect.total, `${type} ${JSON.stringify(shape)} ${amount}: total vs calculateTransactionBalance`);
        assert.equal(calc.partnerBalance - 10_000, effect.partners.get(stored) ?? 0, `${type} ${JSON.stringify(shape)} ${amount}: stored partner`);
        assert.equal(getTotalBalanceChange(row), effect.total, `${type} ${JSON.stringify(shape)} ${amount}: getTotalBalanceChange`);
      }
    }
  }
  assert.equal(storedPartnerId({ from_partner_id: 1, to_partner_id: 2 }), 2, 'to_partner_id first');
  assert.equal(storedPartnerId({ from_partner_id: 1, to_partner_id: null }), 1);
  assert.equal(storedPartnerId({ from_partner_id: null, to_partner_id: null }), null);
});

test('migration: Prisma DDL, LoanTopUp audit triggers and the attributed, re-runnable backfill', () => {
  assert.ok(migrationSql.includes(`\n${MARKER}`), 'extras marker line (apply-ledger.sh splits on it)');
  const extras = migrationSql.slice(migrationSql.indexOf(MARKER));
  assert.match(extras, /CREATE TRIGGER audit_loan_top_up AFTER INSERT OR UPDATE OR DELETE ON "LoanTopUp"\s+FOR EACH ROW EXECUTE FUNCTION audit_row_change\(\);/);
  assert.match(extras, /CREATE TRIGGER audit_loan_top_up_truncate AFTER TRUNCATE ON "LoanTopUp"\s+FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate\(\);/);
  assert.match(extras, /set_config\('audit\.source', 'system', false\)/);
  assert.match(extras, /set_config\('audit\.action', 'ledger\.backfill-links', false\)/);
  assert.match(extras, /set_config\('audit\.source', '', false\)/, 'context cleared at the end');
  // Every backfill UPDATE only fills NULL links, so a re-run changes nothing.
  for (const m of extras.matchAll(/UPDATE "Transaction" t SET "(\w+)"[\s\S]*?;/g)) assert.match(m[0], new RegExp(`t\\."${m[1]}" IS NULL`), `${m[1]} backfill is idempotent`);
  assert.doesNotMatch(migrationSql, /^\s*(BEGIN|COMMIT)\s*;/m);
  assert.doesNotMatch(migrationSql.slice(0, migrationSql.indexOf(MARKER)), /User_\w+_idx/, 'no unrelated drift fixes');
  // The audit trigger's Transaction noise columns stay the balance columns only, so link changes are logged.
  const audit = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261212_add_audit_log', 'migration.sql'), 'utf8');
  assert.match(audit, /ON "Transaction"\s+FOR EACH ROW EXECUTE FUNCTION audit_row_change\('partnerBalance', 'totalBalance'\)/);
});

// ---------------------------------------------------------------------------------------------
// Integration
// ---------------------------------------------------------------------------------------------

if (integration) test('database: append, reverse, adjust, audit and backfill', async (t) => {
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient();
  const ledger = require('../lib/ledger');
  const { appendEntry, reverseEntry, reverseEntries, postAdjustment, LedgerError } = ledger;
  const { withAudit, setAuditContext } = require('../lib/audit/withAudit');
  const { recalculateBalancesAfterDeletion, recalculateAllBalances } = require('../lib/balanceCalculator');
  const tag = randomUUID().slice(0, 8);

  try {
    const owner = await db.user.create({ data: { name: 'Ledger owner', email: `ledger-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
    const other = await db.user.create({ data: { name: 'Other owner', email: `ledger-other-${randomUUID()}@test.invalid`, password: 'unused' } });
    const A = await db.partner.create({ data: { name: `Anand ${tag}`, createdById: owner.id } });
    const B = await db.partner.create({ data: { name: `Bala ${tag}`, createdById: owner.id } });
    const X = await db.partner.create({ data: { name: `Outsider ${tag}`, createdById: other.id } });
    const borrower = await db.globalMember.create({ data: { name: `Borrower ${tag}`, contact: '9000000000', createdById: owner.id } });
    const otherBorrower = await db.globalMember.create({ data: { name: `Other borrower ${tag}`, contact: '9000000001', createdById: other.id } });
    const loanData = (ownerId, borrowerId, extra = {}) => ({ borrowerId, createdById: ownerId, amount: 30000, remainingAmount: 30000,
      interestRate: 900, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 3000, disbursementDate: new Date('2026-10-01'), duration: 12, ...extra });
    const loan = await db.loan.create({ data: loanData(owner.id, borrower.id) });
    const otherLoan = await db.loan.create({ data: loanData(other.id, otherBorrower.id) });

    const ctx = (extra = {}) => ({ source: 'app', action: 'test.ledger', reason: null, actorUserId: owner.id, actorName: 'Ledger tester',
      actorPartnerId: null, dataOwnerId: owner.id, requestId: randomUUID(), ip: null, userAgent: null, ...extra });
    const run = (fn, extra) => withAudit(ctx(extra), fn);
    const entry = (data) => ({ enteredBy: A.name, date: new Date('2026-10-01'), ...data });
    const rejects = async (promise, code) => {
      await assert.rejects(promise, (err) => {
        assert.ok(err instanceof LedgerError, `expected LedgerError ${code}, got ${err && err.stack}`);
        assert.equal(err.code, code);
        return true;
      });
    };

    /** Balances by the reference replay rules (entry order), from all of the owner's rows. */
    const replayed = async () => {
      const rows = await db.transaction.findMany({ where: { createdById: owner.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      let total = 0;
      const partners = new Map();
      for (const row of rows) {
        const e = ledgerEffect(row);
        total += e.total;
        for (const [id, c] of e.partners) partners.set(id, (partners.get(id) || 0) + c);
      }
      return { total, A: partners.get(A.id) || 0, B: partners.get(B.id) || 0, rows };
    };
    /** Balances read from the stored running balances (latest rows in entry order). */
    const stored = async () => {
      const last = await db.transaction.findFirst({ where: { createdById: owner.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      const of = async (p) => (await db.transaction.findFirst({
        where: { createdById: owner.id, OR: [{ to_partner_id: p.id }, { to_partner_id: null, from_partner_id: p.id }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }))?.partnerBalance ?? 0;
      return { total: last?.totalBalance ?? 0, A: await of(A), B: await of(B) };
    };
    /** No drift: the entry-order replay (same rules as app/api/recalculate-balances) rewrites no row. */
    const assertNoDrift = async (label) => {
      const before = await db.transaction.findMany({ where: { createdById: owner.id }, orderBy: { id: 'asc' }, select: { id: true, partnerBalance: true, totalBalance: true, updatedAt: true } });
      await recalculateBalancesAfterDeletion(owner.id);
      const after = await db.transaction.findMany({ where: { createdById: owner.id }, orderBy: { id: 'asc' }, select: { id: true, partnerBalance: true, totalBalance: true, updatedAt: true } });
      assert.deepEqual(after, before, `${label}: a full replay changes no stored balance`);
      const r = await replayed();
      const s = await stored();
      assert.deepEqual({ total: s.total, A: s.A, B: s.B }, { total: r.total, A: r.A, B: r.B }, `${label}: stored = replayed`);
      return s;
    };

    let disbursement, docCharge;

    await t.test('appendEntry stores the running balances of the stored partner and the total', async () => {
      const seed = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 100000, toPartnerId: A.id, note: 'Capital', category: 'capital' })));
      assert.equal(seed.totalBalance, 100000);
      assert.equal(seed.partnerBalance, 100000);
      assert.equal(seed.to_partner, A.name, 'partner name snapshot looked up');
      assert.equal(seed.entryKind, null);
      const chit = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'CHIT_CONTRIBUTION', amount: 5000, toPartnerId: B.id, enteredBy: B.name })));
      assert.equal(chit.totalBalance, 105000);
      assert.equal(chit.partnerBalance, 5000);
      disbursement = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'LOAN_DISBURSEMENT', amount: 30000, fromPartnerId: A.id, loanId: loan.id, note: 'Loan disbursed' })));
      assert.equal(disbursement.totalBalance, 75000);
      assert.equal(disbursement.partnerBalance, 70000);
      assert.equal(disbursement.loanId, loan.id);
      docCharge = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'DOCUMENT_CHARGE', amount: 1000, toPartnerId: A.id, loanId: loan.id })));
      assert.equal(docCharge.totalBalance, 76000);
      assert.equal(docCharge.partnerBalance, 71000);
      const rows = (await replayed()).rows;
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i].createdAt > rows[i - 1].createdAt, 'createdAt strictly increasing (entry order is unambiguous)');
      await assertNoDrift('after appends');
    });

    await t.test('appendEntry refuses bad input and writes without audit context', async () => {
      await rejects(db.$transaction((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 1, toPartnerId: A.id }))), 'NO_AUDIT_CONTEXT');
      await rejects(run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 1, toPartnerId: X.id }))), 'INVALID');
      await rejects(run((tx) => appendEntry(tx, owner.id, entry({ type: 'LOAN_DISBURSEMENT', amount: 1, fromPartnerId: A.id, loanId: otherLoan.id }))), 'INVALID');
      await rejects(run((tx) => appendEntry(tx, owner.id, entry({ type: 'loan_given', amount: 1, fromPartnerId: A.id }))), 'UNSUPPORTED_TYPE');
      await rejects(run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 0, toPartnerId: A.id }))), 'INVALID');
      await rejects(run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: NaN, toPartnerId: A.id }))), 'INVALID');
      await rejects(run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 1, toPartnerId: A.id, enteredBy: ' ' }))), 'INVALID');
      assert.equal((await replayed()).rows.length, 4, 'nothing was written');
    });

    await t.test('reverseEntry returns the total and both partners to their pre-original values', async () => {
      const preOriginal = { total: 105000, A: 100000, B: 5000 };
      const reason = `Loan entered by mistake ${tag}`;
      const revCharge = await run((tx) => reverseEntry(tx, owner.id, docCharge.id, reason));
      const revDisb = await run((tx) => reverseEntry(tx, owner.id, disbursement.id, reason));
      assert.equal(revDisb.type, 'LOAN_DISBURSEMENT');
      assert.equal(revDisb.amount, -30000);
      assert.equal(revDisb.from_partner_id, A.id);
      assert.equal(revDisb.from_partner, disbursement.from_partner);
      assert.equal(revDisb.to_partner_id, null);
      assert.equal(revDisb.date.getTime(), disbursement.date.getTime(), 'D1: the original date');
      assert.equal(revDisb.reversesId, disbursement.id);
      assert.equal(revDisb.entryKind, 'REVERSAL');
      assert.equal(revDisb.loanId, loan.id, 'link copied');
      assert.equal(revDisb.note, `Reversal of #${disbursement.id}: ${reason}`);
      assert.equal(revCharge.amount, -1000);
      assert.equal(revCharge.to_partner_id, A.id);
      const s = await assertNoDrift('after reversals');
      assert.deepEqual(s, preOriginal);
      const original = await db.transaction.findUnique({ where: { id: disbursement.id }, include: { reversedBy: true } });
      assert.equal(original.reversedBy.id, revDisb.id, 'reversedBy back-relation');
      assert.equal(original.amount, 30000, 'the original is untouched');
    });

    await t.test('reverseEntry refuses double reversal, reversing a reversal, another owner, unknown ids and a missing reason', async () => {
      const rev = await db.transaction.findFirst({ where: { reversesId: disbursement.id } });
      await rejects(run((tx) => reverseEntry(tx, owner.id, disbursement.id, 'again')), 'ALREADY_REVERSED');
      await rejects(run((tx) => reverseEntry(tx, owner.id, rev.id, 'undo the undo')), 'IS_REVERSAL');
      await rejects(run((tx) => reverseEntry(tx, other.id, disbursement.id, 'not mine'), { dataOwnerId: other.id }), 'WRONG_OWNER');
      await rejects(run((tx) => reverseEntry(tx, owner.id, 2_000_000_000, 'missing')), 'NOT_FOUND');
      const fresh = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'LOAN_REPAYMENT', amount: 3000, toPartnerId: B.id, loanId: loan.id })));
      await rejects(run((tx) => reverseEntry(tx, owner.id, fresh.id, '  ')), 'INVALID');
      await rejects(db.$transaction((tx) => reverseEntry(tx, owner.id, fresh.id, 'no context')), 'NO_AUDIT_CONTEXT');
      // The unique reversesId backs the check: a second reversal row cannot be inserted directly either.
      await assert.rejects(db.transaction.create({ data: { type: 'LOAN_DISBURSEMENT', amount: -30000, date: new Date(), createdById: owner.id,
        action_performer: 'x', entered_by: 'x', reversesId: disbursement.id } }), /Unique constraint/);
      // opts.date overrides the date; reversing a repayment cancels it.
      const before = await stored();
      const rev2 = await run((tx) => reverseEntry(tx, owner.id, fresh.id, 'wrong borrower', { date: new Date('2026-12-01'), enteredBy: B.name }));
      assert.equal(rev2.date.toISOString(), '2026-12-01T00:00:00.000Z');
      assert.equal(rev2.entered_by, B.name);
      const after = await assertNoDrift('after repayment reversal');
      assert.deepEqual(after, { ...before, total: before.total - 3000, B: before.B - 3000 });
    });

    await t.test('PARTNER_TO_PARTNER reversals (two-row and legacy one-row) restore both partners', async () => {
      const before = await stored();
      const [debit, credit] = await run(async (tx) => [
        await appendEntry(tx, owner.id, entry({ type: 'PARTNER_TO_PARTNER', amount: 2000, fromPartnerId: A.id, note: 'Transfer to B' })),
        await appendEntry(tx, owner.id, entry({ type: 'PARTNER_TO_PARTNER', amount: 2000, toPartnerId: B.id, note: 'Transfer from A' })),
      ]);
      assert.equal(debit.partnerBalance, before.A - 2000);
      assert.equal(credit.partnerBalance, before.B + 2000);
      assert.equal(credit.totalBalance, before.total, 'a transfer leaves the total unchanged');
      const revs = await run((tx) => reverseEntries(tx, owner.id, [credit.id, debit.id, credit.id], 'Transfer never happened'));
      assert.deepEqual(revs.map((r) => r.reversesId), [debit.id, credit.id], 'entry order, duplicates once');
      assert.deepEqual(await assertNoDrift('after transfer reversal'), before);

      // A legacy single row with both partners: stores B's balance, moves A too.
      const legacy = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'transfer', amount: 500, fromPartnerId: A.id, toPartnerId: B.id })));
      assert.equal(legacy.partnerBalance, before.B + 500);
      // The next entry that stores A's balance must include the −500 that row did not store.
      const probe = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 1, toPartnerId: A.id, category: 'capital' })));
      assert.equal(probe.partnerBalance, before.A - 500 + 1);
      await run((tx) => reverseEntries(tx, owner.id, [legacy.id, probe.id], 'Legacy transfer test'));
      assert.deepEqual(await assertNoDrift('after legacy transfer reversal'), before);
    });

    await t.test('RECORD_AMOUNT debit reversal keeps the category and restores the partner', async () => {
      const before = await stored();
      const debit = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'RECORD_AMOUNT', amount: 750, fromPartnerId: B.id, category: 'office_expense', enteredBy: B.name })));
      assert.equal(debit.partnerBalance, before.B - 750);
      assert.equal(debit.totalBalance, before.total - 750);
      const rev = await run((tx) => reverseEntry(tx, owner.id, debit.id, 'Duplicate entry'));
      assert.equal(rev.category, 'office_expense');
      assert.equal(rev.amount, -750);
      assert.deepEqual(await assertNoDrift('after RECORD_AMOUNT reversal'), before);
    });

    await t.test('postAdjustment posts the signed difference; zero is a no-op', async () => {
      const before = await stored();
      const up = await run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: 10000, fromPartnerId: A.id, date: new Date('2026-10-01'),
        loanId: loan.id, note: `Loan #${loan.id} amount 30,000 -> 40,000`, reason: 'Typed wrong', enteredBy: A.name }));
      assert.equal(up.entryKind, 'ADJUSTMENT');
      assert.equal(up.amount, 10000);
      assert.equal(up.note, `Loan #${loan.id} amount 30,000 -> 40,000: Typed wrong`);
      assert.equal(up.partnerBalance, before.A - 10000);
      assert.equal(up.totalBalance, before.total - 10000);
      const down = await run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: -4000, fromPartnerId: A.id, date: new Date('2026-10-01'),
        loanId: loan.id, note: 'Loan amount 40,000 -> 36,000', reason: 'Typed wrong again', enteredBy: A.name }));
      assert.equal(down.amount, -4000);
      assert.equal(down.partnerBalance, before.A - 6000);
      const topUp = await run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: 5000, fromPartnerId: B.id, date: new Date('2026-11-15'),
        loanId: loan.id, note: 'Top-up', reason: 'More money given', entryKind: 'TOPUP', enteredBy: B.name }));
      assert.equal(topUp.entryKind, 'TOPUP');
      const contribution = await run((tx) => postAdjustment(tx, owner.id, { type: 'CHIT_CONTRIBUTION', delta: -250, toPartnerId: B.id, date: new Date('2026-10-05'),
        note: 'Contribution 5,000 -> 4,750', reason: 'Wrong amount', enteredBy: B.name }));
      assert.equal(contribution.partnerBalance, before.B - 5000 - 250);
      const count = (await replayed()).rows.length;
      assert.equal(await run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: 0, fromPartnerId: A.id, date: new Date(), note: 'x', reason: 'y', enteredBy: A.name })), null);
      assert.equal((await replayed()).rows.length, count, 'zero delta writes nothing');
      await rejects(run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: 1, fromPartnerId: A.id, date: new Date(), note: 'x', reason: '', enteredBy: A.name })), 'INVALID');
      await rejects(run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: 1, date: new Date(), note: 'x', reason: 'y', enteredBy: A.name })), 'INVALID');
      await rejects(run((tx) => postAdjustment(tx, owner.id, { type: 'LOAN_DISBURSEMENT', delta: 1, fromPartnerId: A.id, date: new Date(), note: 'x', reason: 'y', entryKind: 'REVERSAL', enteredBy: A.name })), 'INVALID');
      const after = await assertNoDrift('after adjustments');
      assert.deepEqual(after, { total: before.total - 10000 + 4000 - 5000 - 250, A: before.A - 6000, B: before.B - 5000 - 250 });
      // An adjustment can itself be reversed.
      await run((tx) => reverseEntry(tx, owner.id, topUp.id, 'Top-up entered twice'));
      assert.deepEqual(await assertNoDrift('after reversing a top-up'), { ...after, total: after.total + 5000, B: after.B + 5000 });
    });

    await t.test('audit rows carry the reason: the helper\'s when the context has none, else the context\'s', async () => {
      const e = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'LOAN_REPAYMENT', amount: 400, toPartnerId: A.id })));
      const rev = await run((tx) => reverseEntry(tx, owner.id, e.id, `Wrong loan ${tag}`), { action: 'repayment.delete' });
      const [row] = await db.$queryRaw`SELECT source, action, reason, "dataOwnerId", "actorUserId", operation FROM "AuditLog" WHERE "tableName" = 'Transaction' AND "recordId" = ${rev.id}`;
      assert.deepEqual(row, { source: 'app', action: 'repayment.delete', reason: `Wrong loan ${tag}`, dataOwnerId: owner.id, actorUserId: owner.id, operation: 'INSERT' });
      const e2 = await run((tx) => appendEntry(tx, owner.id, entry({ type: 'LOAN_REPAYMENT', amount: 400, toPartnerId: A.id })));
      const rev2 = await run((tx) => reverseEntry(tx, owner.id, e2.id, 'helper reason'), { action: 'loan.delete', reason: 'Request reason' });
      const [row2] = await db.$queryRaw`SELECT reason FROM "AuditLog" WHERE "tableName" = 'Transaction' AND "recordId" = ${rev2.id}`;
      assert.equal(row2.reason, 'Request reason', 'the request reason is kept');
      // Balance-only rewrites stay invisible (noise columns), link changes do not.
      const n = async () => Number((await db.$queryRaw`SELECT count(*)::int AS n FROM "AuditLog" WHERE "tableName" = 'Transaction' AND "recordId" = ${e2.id}`)[0].n);
      const n0 = await n();
      await db.transaction.update({ where: { id: e2.id }, data: { partnerBalance: 1, totalBalance: 2 } });
      assert.equal(await n(), n0, 'balance-only update not logged');
      await run((tx) => tx.transaction.update({ where: { id: e2.id }, data: { loanId: loan.id } }));
      const [linkRow] = await db.$queryRaw`SELECT "changedFields" FROM "AuditLog" WHERE "tableName" = 'Transaction' AND "recordId" = ${e2.id} ORDER BY id DESC LIMIT 1`;
      assert.deepEqual(linkRow.changedFields, ['loanId'], 'link change logged');
      await recalculateBalancesAfterDeletion(owner.id); // undo the balance poke
    });

    await t.test('LoanTopUp is audited like the other money records', async () => {
      const topUp = await run((tx) => tx.loanTopUp.create({ data: { loanId: loan.id, amount: 5000, date: new Date('2026-11-15'), partnerId: B.id, note: 'Top-up', createdById: owner.id } }), { action: 'loan.top-up', reason: 'More money' });
      const rows = await db.$queryRaw`SELECT operation, action, reason, "dataOwnerId" FROM "AuditLog" WHERE "tableName" = 'LoanTopUp' AND "recordId" = ${topUp.id}`;
      assert.deepEqual(rows, [{ operation: 'INSERT', action: 'loan.top-up', reason: 'More money', dataOwnerId: owner.id }]);
      await db.loanTopUp.update({ where: { id: topUp.id }, data: { updatedAt: new Date(Date.now() + 1000) } });
      assert.equal((await db.$queryRaw`SELECT count(*)::int AS n FROM "AuditLog" WHERE "tableName" = 'LoanTopUp' AND "recordId" = ${topUp.id}`)[0].n, 1, 'updatedAt is noise');
    });

    await t.test('the final stored balances equal recalculateAllBalances (full replay)', async () => {
      const expected = await assertNoDrift('before recalculateAllBalances');
      // recalculateAllBalances replays in DATE order, so intermediate rows may differ; the end
      // balances (sums) must not.
      await recalculateAllBalances(owner.id);
      const rows = await db.transaction.findMany({ where: { createdById: owner.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] });
      const last = rows[rows.length - 1];
      const lastOf = (p) => [...rows].reverse().find((r) => (r.to_partner_id || r.from_partner_id) === p.id).partnerBalance;
      assert.deepEqual({ total: last.totalBalance, A: lastOf(A), B: lastOf(B) }, expected);
      await recalculateBalancesAfterDeletion(owner.id); // back to entry order
      await assertNoDrift('after restoring entry order');
    });

    await t.test('migration backfill links loans, repayments, contributions, auctions and unambiguous document charges', async () => {
      const raw = (data) => db.transaction.create({ data: { action_performer: 'seed', entered_by: 'seed', createdById: owner.id, ...data } });
      const day = new Date('2026-09-01T00:00:00.000Z');
      const t0 = new Date('2026-09-01T10:00:00.000Z');
      const at = (ms) => new Date(t0.getTime() + ms);
      // 1. A loan whose disbursement has one document-charge candidate: linked.
      const d1 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 20000, date: day, from_partner_id: A.id, createdAt: at(0) });
      const l1 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 20000, documentCharge: 500, transactionId: d1.id }) });
      const c1 = await raw({ type: 'DOCUMENT_CHARGE', amount: 500, date: day, to_partner_id: A.id, createdAt: at(5), note: 'Document charge for loan to someone renamed' });
      // 2. Two loans, same owner/partner/date/charge, one charge entry: ambiguous, not linked.
      const d2 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 15000, date: day, from_partner_id: B.id, createdAt: at(60_000) });
      const d3 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 15000, date: day, from_partner_id: B.id, createdAt: at(60_001) });
      const l2 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 15000, documentCharge: 300, transactionId: d2.id }) });
      const l3 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 15000, documentCharge: 300, transactionId: d3.id }) });
      const c2 = await raw({ type: 'DOCUMENT_CHARGE', amount: 300, date: day, to_partner_id: B.id, createdAt: at(60_002) });
      // 3. One loan with two candidate charges: ambiguous, neither linked.
      const d4 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 12000, date: day, from_partner_id: A.id, createdAt: at(120_000) });
      const l4 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 12000, documentCharge: 200, transactionId: d4.id }) });
      const c4a = await raw({ type: 'DOCUMENT_CHARGE', amount: 200, date: day, to_partner_id: A.id, createdAt: at(120_001) });
      const c4b = await raw({ type: 'DOCUMENT_CHARGE', amount: 200, date: day, to_partner_id: A.id, createdAt: at(120_002) });
      // 4. Outside the rules: wrong partner, too late, other date -> never linked.
      const d5 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 9000, date: day, from_partner_id: A.id, createdAt: at(180_000) });
      const l5 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 9000, documentCharge: 100, transactionId: d5.id }) });
      const c5a = await raw({ type: 'DOCUMENT_CHARGE', amount: 100, date: day, to_partner_id: B.id, createdAt: at(180_001) });
      const c5b = await raw({ type: 'DOCUMENT_CHARGE', amount: 100, date: day, to_partner_id: A.id, createdAt: at(190_001) });
      const c5c = await raw({ type: 'DOCUMENT_CHARGE', amount: 100, date: new Date('2026-09-02'), to_partner_id: A.id, createdAt: at(180_002) });
      // 4b. The record's charge edited before the ledger rule (entry 500, record 800): the second,
      //     amount-free pass links a unique window pair; two loans sharing one window do not.
      const d6 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 30000, date: day, from_partner_id: A.id, createdAt: at(240_000) });
      const l6 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 30000, documentCharge: 800, transactionId: d6.id }) });
      const c6 = await raw({ type: 'DOCUMENT_CHARGE', amount: 500, date: day, to_partner_id: A.id, createdAt: at(240_003) });
      const d7 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 30000, date: day, from_partner_id: B.id, createdAt: at(300_000) });
      const d8 = await raw({ type: 'LOAN_DISBURSEMENT', amount: 30000, date: day, from_partner_id: B.id, createdAt: at(300_004) });
      const l7 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 30000, documentCharge: 900, transactionId: d7.id }) });
      const l8 = await db.loan.create({ data: loanData(owner.id, borrower.id, { amount: 30000, documentCharge: 0, transactionId: d8.id }) });
      const c7 = await raw({ type: 'DOCUMENT_CHARGE', amount: 600, date: day, to_partner_id: B.id, createdAt: at(300_005) });
      // 5. Contribution (1:1 and a balance payment) and auction payout.
      const fund = await db.chitFund.create({ data: { name: `Fund ${tag}`, totalAmount: 100000, monthlyContribution: 5000, duration: 20, membersCount: 20, startDate: day, createdById: owner.id } });
      const member = await db.member.create({ data: { globalMemberId: borrower.id, chitFundId: fund.id, contribution: 5000 } });
      const ct = await raw({ type: 'CHIT_CONTRIBUTION', amount: 4000, date: day, to_partner_id: A.id });
      const contribution = await db.contribution.create({ data: { amount: 4000, month: 1, paidDate: day, memberId: member.id, chitFundId: fund.id, balance: 1000, createdById: owner.id, transactionId: ct.id } });
      const bt = await raw({ type: 'CHIT_CONTRIBUTION', amount: 1000, date: day, to_partner_id: A.id, balanceContributionId: contribution.id });
      const at1 = await raw({ type: 'AUCTION_PAYOUT', amount: 80000, date: day, from_partner_id: B.id });
      const auction = await db.auction.create({ data: { chitFundId: fund.id, month: 1, date: day, winnerId: member.id, amount: 80000, transactionId: at1.id } });

      // 6. Repayments (Phase 2): Repayment.transactionId -> Repayment.loanId, whatever the entry type.
      const rt = await raw({ type: 'LOAN_REPAYMENT', amount: 2500, date: day, to_partner_id: A.id });
      const rp = await db.repayment.create({ data: { loanId: l1.id, amount: 2500, paidDate: day, period: 1, paymentType: 'REGULAR', createdById: owner.id, transactionId: rt.id } });
      const rtLegacy = await raw({ type: 'loan_repaid', amount: 900, date: day, to_partner_id: A.id });
      await db.repayment.create({ data: { loanId: l4.id, amount: 900, paidDate: day, period: 1, paymentType: 'REGULAR', createdById: owner.id, transactionId: rtLegacy.id } });

      const extras = migrationSql.slice(migrationSql.indexOf(MARKER));
      const psql = fs.existsSync('/usr/lib/postgresql/14/bin/psql') ? '/usr/lib/postgresql/14/bin/psql' : 'psql';
      const apply = () => {
        const res = spawnSync(psql, ['-h', PGSOCK, '-p', String(PGPORT), '-d', DB_NAME, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1', '-f', '-'],
          { input: `SET client_min_messages = warning;\n${extras}`, encoding: 'utf8' });
        assert.equal(res.status, 0, res.stderr);
      };
      apply();

      const link = async (id) => db.transaction.findUnique({ where: { id }, select: { loanId: true, contributionId: true, auctionId: true } });
      assert.equal((await link(d1.id)).loanId, l1.id, 'disbursement from Loan.transactionId');
      assert.equal((await link(c1.id)).loanId, l1.id, 'unambiguous document charge (the note name does not matter)');
      assert.equal((await link(d2.id)).loanId, l2.id);
      assert.equal((await link(d3.id)).loanId, l3.id);
      assert.equal((await link(c2.id)).loanId, null, 'charge that fits two loans stays unlinked');
      assert.equal((await link(d4.id)).loanId, l4.id);
      assert.equal((await link(c4a.id)).loanId, null, 'loan with two candidate charges: none linked');
      assert.equal((await link(c4b.id)).loanId, null);
      assert.equal((await link(d5.id)).loanId, l5.id);
      for (const c of [c5a, c5b, c5c]) assert.equal((await link(c.id)).loanId, null, 'wrong partner / outside 10 s / other date');
      assert.equal((await link(c6.id)).loanId, l6.id, 'differing amount, unique window pair: linked by the amount-free pass');
      assert.equal((await link(c7.id)).loanId, null, 'differing amount in two loans\' windows: stays unlinked');
      assert.deepEqual([(await link(d7.id)).loanId, (await link(d8.id)).loanId], [l7.id, l8.id]);
      assert.equal((await link(ct.id)).contributionId, contribution.id, 'contribution from Contribution.transactionId');
      assert.equal((await link(bt.id)).contributionId, contribution.id, 'balance payment from balanceContributionId');
      assert.equal((await link(at1.id)).auctionId, auction.id, 'auction payout from Auction.transactionId');
      assert.equal((await link(rt.id)).loanId, rp.loanId, 'repayment entry from Repayment.transactionId');
      assert.equal((await link(rtLegacy.id)).loanId, l4.id, 'legacy-typed repayment entry linked too');

      // Attributed to the migration, with the link in changedFields.
      const audit = await db.$queryRaw`SELECT source, action, reason, "changedFields", "dataOwnerId" FROM "AuditLog" WHERE "tableName" = 'Transaction' AND "recordId" = ${c1.id} AND operation = 'UPDATE'`;
      assert.equal(audit.length, 1);
      assert.equal(audit[0].source, 'system');
      assert.equal(audit[0].action, 'ledger.backfill-links');
      assert.match(audit[0].reason, /20261213_ledger_reversals/);
      assert.deepEqual(audit[0].changedFields, ['loanId']);
      assert.equal(audit[0].dataOwnerId, owner.id);

      // Re-run: nothing changes, nothing is logged.
      const count = async () => Number((await db.$queryRaw`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'ledger.backfill-links'`)[0].n);
      const n0 = await count();
      apply();
      assert.equal(await count(), n0, 're-running the backfill is a no-op');
    });
  } finally {
    await db.$disconnect();
    await require('../lib/prisma').default.$disconnect();
  }
});
