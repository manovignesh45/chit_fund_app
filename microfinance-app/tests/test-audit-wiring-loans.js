// node tests/test-audit-wiring-loans.js --integration
// Audit log wiring of the loan and transaction write paths (plan: audit-log-plan.md, Phase 2):
// loans/consolidated (create, add-repayment, update, delete, delete-repayment, exports),
// loans/[id]/recovery (mark, collect, reverse), transactions (manual entries, legacy create,
// email export), transactions/classify and recalculate-balances. The real route handlers are
// called with signed auth cookies for an admin and for a partner login, then the AuditLog rows
// each call produced are checked: source 'app', action, actor, owner, partner, one request id,
// and never source 'db' (an unwired write).
// Integration only. It exclusively targets the disposable local PostgreSQL instance below, which
// must have the audit migration applied (~/.cache/chit-fund-ui-standard/make-test-db.sh <db>).
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-audit-wiring-loans: integration only, run with --integration (skipped)');
  process.exit(0);
}
process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${process.env.AUDIT_TEST_DB || 'chit_recovery'}?host=/tmp/chit-recovery-pg-socket`;
process.env.JWT_SECRET = 'audit-wiring-loans-test-secret';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const Module = require('node:module');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Email export: stub the SMTP send, keep everything else in lib/emailConfig real.
const sentEmails = [];
function loadRoutes() {
  const originalLoad = Module._load;
  try {
    Module._load = function (request, parent, isMain) {
      const loaded = originalLoad.call(this, request, parent, isMain);
      if (request.endsWith('/lib/emailConfig')) {
        return { ...loaded, sendEmail: async (options) => { sentEmails.push(options); return { messageId: 'stub' }; } };
      }
      return loaded;
    };
    return {
      loans: require('../app/api/loans/consolidated/route'),
      recovery: require('../app/api/loans/[id]/recovery/route'),
      transactions: require('../app/api/transactions/route'),
      classify: require('../app/api/transactions/classify/route'),
      recalculate: require('../app/api/recalculate-balances/route'),
    };
  } finally { Module._load = originalLoad; }
}

test('audit wiring: loans, recovery, transactions, classify, recalculate-balances, exports', async (t) => {
  const prisma = require('../lib/prisma').default;
  const { withAudit } = require('../lib/audit/withAudit');
  const { systemContext, clearActorNameCache } = require('../lib/audit/context');
  const routes = loadRoutes();
  const tag = randomUUID().slice(0, 8);
  const quiet = async (fn) => { // the routes log a lot; keep the test output readable
    const saved = { log: console.log, warn: console.warn };
    console.log = () => {}; console.warn = () => {};
    try { return await fn(); } finally { Object.assign(console, saved); }
  };

  try {
    // ---- Setup (before the first mark, so its trigger rows never count against the checks) ----
    const owner = await prisma.user.create({ data: { name: `Wiring owner ${tag}`, email: `wiring-owner-${tag}@test.invalid`, password: 'unused', role: 'admin' } });
    const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
    const other = await prisma.partner.create({ data: { name: `Kavi ${tag}`, createdById: owner.id } });
    const partnerUser = await prisma.user.create({ data: { name: `Partner login ${tag}`, email: `wiring-partner-${tag}@test.invalid`, password: 'unused', role: 'partner', dataOwnerId: owner.id, partnerId: me.id } });
    clearActorNameCache();

    const sign = (payload) => jwt.sign({ email: 'x@test.invalid', role: 'admin', ...payload }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const ADMIN = { token: sign({ id: owner.id }), actor: owner.id, partnerId: null, name: owner.name };
    const PARTNER = { token: sign({ id: owner.id, actorId: partnerUser.id, partnerId: me.id, role: 'partner' }), actor: partnerUser.id, partnerId: me.id, name: partnerUser.name };

    const req = (who, url, { method = 'GET', body, headers = {} } = {}) => new NextRequest(`http://localhost${url}`, {
      method,
      headers: { cookie: `auth_token=${who.token}`, 'x-active-partner': 'Me', 'user-agent': 'AuditWiringTest/1.0', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const maxId = async () => (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;
    const firstMark = await maxId();

    /** Runs one route call and returns its response, JSON body and the AuditLog rows it produced. */
    const call = async (fn) => {
      const mark = await maxId();
      const res = await quiet(fn);
      const text = res.headers.get('content-type')?.includes('json') ? await res.text() : null;
      const json = text ? JSON.parse(text) : null;
      const rows = await prisma.auditLog.findMany({ where: { id: { gt: mark } }, orderBy: { id: 'asc' } });
      return { res, json, rows };
    };

    /**
     * All non-system rows are 'app' rows of one request, with the expected action and identity.
     * System rows may only come from GET-path housekeeping (Phase 1). Returns the app rows.
     */
    const expectApp = (rows, { action, who, tables, reason }) => {
      assert.equal(rows.filter(r => r.source === 'db').length, 0, `${action}: no row without audit context`);
      for (const r of rows.filter(r => r.source === 'system')) assert.notEqual(r.action, action);
      const app = rows.filter(r => r.source === 'app');
      assert.ok(app.length > 0, `${action}: produced audit rows`);
      const requestIds = new Set(app.map(r => r.requestId));
      assert.equal(requestIds.size, 1, `${action}: one request id`);
      assert.match(app[0].requestId, UUID);
      for (const r of app) {
        assert.equal(r.action, action);
        assert.equal(r.actorUserId, who.actor, `${action}: actor`);
        assert.equal(r.actorName, who.name, `${action}: actor name`);
        assert.equal(r.actorPartnerId, who.partnerId, `${action}: actor partner`);
        assert.equal(r.dataOwnerId, owner.id, `${action}: data owner`);
        assert.equal(r.userAgent, 'AuditWiringTest/1.0');
        assert.equal(r.dbUser, null);
        if (reason !== undefined) assert.equal(r.reason, reason, `${action}: reason`);
      }
      if (tables) {
        assert.deepEqual(app.map(r => `${r.tableName}:${r.operation}`).sort(), [...tables].sort(), `${action}: rows`);
      }
      return app;
    };

    const disbursementDate = new Date();
    disbursementDate.setMonth(disbursementDate.getMonth() - 2);
    disbursementDate.setDate(1);
    const loanBody = (extra) => ({ borrowerName: `Borrower ${tag}`, contact: '9000000001', amount: 10000, interestRate: 500,
      loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 2500, duration: 6, disbursementDate: disbursementDate.toISOString(), ...extra });

    // ---- loan.create (admin): new borrower + disbursement + document charge + loan, one transaction ----
    let loan1;
    await t.test('loan.create (admin, new borrower, document charge)', async () => {
      const { res, json, rows } = await call(() => routes.loans.POST(req(ADMIN, '/api/loans/consolidated?action=create', { method: 'POST', body: loanBody({ documentCharge: 500 }) })));
      assert.equal(res.status, 201);
      loan1 = json;
      const app = expectApp(rows, { action: 'loan.create', who: ADMIN,
        tables: ['GlobalMember:INSERT', 'Loan:INSERT', 'Transaction:INSERT', 'Transaction:INSERT', 'Loan:UPDATE'] });
      assert.equal(new Set(app.map(r => String(r.txId))).size, 1, 'borrower, ledger entries and loan commit together');
      // The loan is written first, then its entries (linked by loanId), then its 1:1 link to the disbursement.
      assert.deepEqual(app.find(r => r.tableName === 'Loan' && r.operation === 'UPDATE').changedFields, ['transactionId']);
      // Business result unchanged: gross disbursement then the charge kept back.
      const ledger = await prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: { id: 'asc' } });
      assert.deepEqual(ledger.map(r => [r.type, r.amount, r.partnerBalance]), [['LOAN_DISBURSEMENT', 10000, -10000], ['DOCUMENT_CHARGE', 500, -9500]]);
      assert.deepEqual(ledger.map(r => r.loanId), [loan1.id, loan1.id], 'both entries linked to the loan');
      assert.equal(loan1.transactionId, ledger[0].id);
      assert.equal(app.find(r => r.tableName === 'Loan').newData.remainingAmount, 10000);
    });

    // ---- loan.create (partner login, existing borrower) ----
    let loan2;
    await t.test('loan.create (partner login, existing borrower)', async () => {
      const { res, json, rows } = await call(() => routes.loans.POST(req(PARTNER, '/api/loans/consolidated?action=create', { method: 'POST', body: loanBody({ globalMemberId: loan1.borrowerId }) })));
      assert.equal(res.status, 201);
      loan2 = json;
      assert.equal(loan2.borrowerId, loan1.borrowerId);
      expectApp(rows, { action: 'loan.create', who: PARTNER, tables: ['Loan:INSERT', 'Transaction:INSERT', 'Loan:UPDATE'] });
    });

    // ---- repayment.create (partner login) ----
    let repaymentId;
    await t.test('repayment.create (partner login)', async () => {
      const { res, json, rows } = await call(() => routes.loans.POST(req(PARTNER, `/api/loans/consolidated?action=add-repayment&id=${loan2.id}`, {
        method: 'POST', body: { amount: 2500, paidDate: new Date().toISOString(), paymentType: 'REGULAR', scheduleId: 1, collected_by: me.id } })));
      assert.equal(res.status, 201);
      repaymentId = json.loan.id;
      const app = expectApp(rows, { action: 'repayment.create', who: PARTNER, tables: ['Transaction:INSERT', 'Repayment:INSERT', 'Loan:UPDATE'] });
      assert.equal(new Set(app.map(r => String(r.txId))).size, 1);
      assert.ok(app.find(r => r.tableName === 'Loan').changedFields.includes('remainingAmount'));
      assert.equal((await prisma.loan.findUnique({ where: { id: loan2.id } })).remainingAmount, 8000, 'monthly: 2500 - 500 interest off the principal');
      const repaymentRow = await prisma.repayment.findUnique({ where: { id: repaymentId }, include: { transaction: true } });
      assert.equal(repaymentRow.transaction.loanId, loan2.id, 'the repayment entry is linked to the loan');
    });

    // ---- repayment.delete (admin, with a reason header) ----
    await t.test('repayment.delete (admin, reason from x-audit-reason)', async () => {
      const repayment = await prisma.repayment.findUnique({ where: { id: repaymentId } });
      const { res, json, rows } = await call(() => routes.loans.DELETE(req(ADMIN, `/api/loans/consolidated?action=delete-repayment&id=${loan2.id}`, {
        method: 'DELETE', body: { repaymentId }, headers: { 'x-audit-reason': encodeURIComponent('duplicate entry') } })));
      assert.equal(res.status, 200);
      assert.deepEqual(json.reversedTransactionIds, [repayment.transactionId]);
      // The ledger entry is not deleted: its reversal is appended, then the repayment goes.
      const app = expectApp(rows, { action: 'repayment.delete', who: ADMIN, reason: 'duplicate entry',
        tables: ['Transaction:INSERT', 'Repayment:DELETE', 'Loan:UPDATE'] });
      assert.equal(new Set(app.map(r => String(r.txId))).size, 1);
      const deleted = app.find(r => r.tableName === 'Repayment' && r.operation === 'DELETE');
      assert.equal(deleted.recordId, repaymentId);
      assert.deepEqual(Object.keys(deleted.oldData).sort(), Object.keys(JSON.parse(JSON.stringify(repayment))).sort(), 'full old row kept');
      const reversal = app.find(r => r.tableName === 'Transaction').newData;
      assert.equal(reversal.amount, -2500);
      assert.equal(reversal.reversesId, repayment.transactionId);
      assert.equal(reversal.entryKind, 'REVERSAL');
      assert.equal(deleted.oldData.amount, 2500);
      assert.equal(deleted.newData, null);
      assert.equal((await prisma.loan.findUnique({ where: { id: loan2.id } })).remainingAmount, 10000);
    });

    // ---- loan.update (partner login): borrower + loan edit, one transaction ----
    await t.test('loan.update (partner login)', async () => {
      const { res, json, rows } = await call(() => routes.loans.PUT(req(PARTNER, `/api/loans/consolidated?action=update&id=${loan2.id}`, {
        method: 'PUT', body: { contact: '9000000002', purpose: 'Shop stock' } })));
      assert.equal(res.status, 200);
      assert.equal(json.purpose, 'Shop stock');
      assert.equal(json.borrower.contact, '9000000002');
      const app = expectApp(rows, { action: 'loan.update', who: PARTNER, tables: ['GlobalMember:UPDATE', 'Loan:UPDATE'] });
      assert.equal(new Set(app.map(r => String(r.txId))).size, 1, 'borrower and loan edits commit together');
      assert.deepEqual(app.find(r => r.tableName === 'GlobalMember').changedFields, ['contact']);
      assert.deepEqual(app.find(r => r.tableName === 'Loan').changedFields, ['purpose']);
    });

    // ---- loan.delete (admin): loan + its ledger entries + schedules, one transaction, full oldData ----
    await t.test('loan.delete (admin): cascade shares one txId and keeps full oldData', async () => {
      // A stored schedule row, written with system context so it is not mistaken for an unwired write.
      await withAudit(systemContext('test.setup', owner.id), (tx) => tx.paymentSchedule.create({ data: { loanId: loan1.id, period: 1, dueDate: new Date(), amount: 2500 } }));
      const before = await prisma.loan.findUnique({ where: { id: loan1.id } });
      const { res, json, rows } = await call(() => routes.loans.DELETE(req(ADMIN, `/api/loans/consolidated?action=delete&id=${loan1.id}&reason=${encodeURIComponent('Entered by mistake')}`, { method: 'DELETE' })));
      assert.equal(res.status, 200);
      // Both entries get reversals (appended); deleting the loan then sets the loanId link of the
      // two originals and the two reversals to NULL (FK ON DELETE SET NULL), which is logged too.
      const app = expectApp(rows, { action: 'loan.delete', who: ADMIN, reason: 'Entered by mistake',
        tables: ['Transaction:INSERT', 'Transaction:INSERT', ...Array(4).fill('Transaction:UPDATE'), 'PaymentSchedule:DELETE', 'Loan:DELETE'] });
      assert.equal(json.reversedTransactionIds.length, 2);
      assert.equal(new Set(app.map(r => String(r.txId))).size, 1, 'one txId for the loan and its cascaded rows');
      const loanRow = app.find(r => r.tableName === 'Loan' && r.operation === 'DELETE');
      assert.deepEqual(Object.keys(loanRow.oldData).sort(), Object.keys(JSON.parse(JSON.stringify(before))).sort(), 'full old loan row');
      assert.equal(loanRow.oldData.amount, 10000);
      assert.equal(loanRow.oldData.borrowerId, loan1.borrowerId);
      const inserted = app.filter(r => r.tableName === 'Transaction' && r.operation === 'INSERT').map(r => r.newData);
      assert.deepEqual(inserted.map(r => [r.type, r.amount]).sort(), [['DOCUMENT_CHARGE', -500], ['LOAN_DISBURSEMENT', -10000]]);
      assert.deepEqual(inserted.map(r => r.reversesId).sort(), [...json.reversedTransactionIds].sort());
      for (const r of app.filter(r => r.tableName === 'Transaction' && r.operation === 'UPDATE')) assert.deepEqual(r.changedFields, ['loanId']);
      assert.equal(app.find(r => r.tableName === 'PaymentSchedule').oldData.loanId, loan1.id);
      assert.equal(await prisma.loan.count({ where: { id: loan1.id } }), 0);
    });

    // ---- loan recovery: mark (partner login), collect + reverse (admin) ----
    await t.test('loan.recovery.mark / collect / reverse', async () => {
      const post = (who, body) => routes.recovery.POST(req(who, `/api/loans/${loan2.id}/recovery`, { method: 'POST', body: { requestId: randomUUID(), ...body } }), { params: Promise.resolve({ id: String(loan2.id) }) });
      const mark = await call(() => post(PARTNER, { action: 'mark', reason: 'Borrower moved away', unpaidInterest: 0 }));
      assert.equal(mark.res.status, 200);
      assert.equal(mark.json.loan.status, 'Non-Recoverable');
      expectApp(mark.rows, { action: 'loan.recovery.mark', who: PARTNER, reason: 'Borrower moved away', tables: ['Loan:UPDATE', 'LoanRecoveryEvent:INSERT'] });

      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      const collect = await call(() => post(ADMIN, { action: 'collect', reason: 'Paid at home', principal: 1000, interest: 0, paidDate: today, collectorId: me.id }));
      assert.equal(collect.res.status, 200);
      assert.equal(collect.json.loan.remainingAmount, 9000);
      const collected = expectApp(collect.rows, { action: 'loan.recovery.collect', who: ADMIN, reason: 'Paid at home',
        tables: ['Transaction:INSERT', 'Repayment:INSERT', 'Loan:UPDATE', 'LoanRecoveryEvent:INSERT'] });
      const receiptId = collected.find(r => r.tableName === 'Repayment').recordId;

      const reverse = await call(() => post(ADMIN, { action: 'reverse', reason: 'Wrong loan', repaymentId: receiptId }));
      assert.equal(reverse.res.status, 200);
      assert.equal(reverse.json.loan.remainingAmount, 10000);
      const reversed = expectApp(reverse.rows, { action: 'loan.recovery.reverse', who: ADMIN, reason: 'Wrong loan',
        tables: ['Transaction:INSERT', 'Repayment:DELETE', 'Loan:UPDATE', 'LoanRecoveryEvent:INSERT'] });
      assert.equal(new Set(reversed.map(r => String(r.txId))).size, 1);
      const reversalRow = reversed.find(r => r.tableName === 'Transaction').newData;
      assert.equal(reversalRow.amount, -1000);
      assert.equal(reversalRow.reversesId, reversed.find(r => r.tableName === 'Repayment').oldData.transactionId);
      assert.equal(reversed.find(r => r.tableName === 'Repayment').oldData.amount, 1000);
    });

    // ---- manual transactions ----
    let recordAmountId;
    await t.test('transaction.create.partner-transfer (partner login) and .record-amount (admin)', async () => {
      const date = new Date().toISOString().slice(0, 10);
      const transfer = await call(() => routes.transactions.POST(req(PARTNER, '/api/transactions', { method: 'POST',
        body: { type: 'PARTNER_TO_PARTNER', amount: 700, date, note: 'Cash handed over', from_partner_id: me.id, to_partner_id: other.id } })));
      assert.equal(transfer.res.status, 201);
      const rows = expectApp(transfer.rows, { action: 'transaction.create.partner-transfer', who: PARTNER, tables: ['Transaction:INSERT', 'Transaction:INSERT'] });
      assert.equal(new Set(rows.map(r => String(r.txId))).size, 1);
      assert.equal(transfer.json.creditTransaction.partnerBalance, 700);

      const record = await call(() => routes.transactions.POST(req(ADMIN, '/api/transactions', { method: 'POST',
        body: { type: 'RECORD_AMOUNT', amount: 1200, date, note: 'Opening cash in hand', to_partner_id: me.id, category: 'OPENING_BALANCE' } })));
      assert.equal(record.res.status, 201);
      recordAmountId = record.json.id;
      expectApp(record.rows, { action: 'transaction.create.record-amount', who: ADMIN, tables: ['Transaction:INSERT'] });
    });

    await t.test('transaction.create (legacy collection, partner login)', async () => {
      const { res, json, rows } = await call(() => routes.transactions.POST(req(PARTNER, '/api/transactions', { method: 'POST',
        body: { type: 'collection', amount: '300', date: new Date().toISOString(), note: 'Misc collection' } })));
      assert.equal(res.status, 201);
      assert.equal(json.to_partner_id, me.id);
      expectApp(rows, { action: 'transaction.create', who: PARTNER, tables: ['Transaction:INSERT'] });
    });

    // ---- classify (partner login): category only ----
    await t.test('transaction.classify (partner login)', async () => {
      const { res, rows } = await call(() => routes.classify.PATCH(req(PARTNER, '/api/transactions/classify', { method: 'PATCH',
        body: { items: [{ id: recordAmountId, category: 'CAPITAL_IN' }] } })));
      assert.equal(res.status, 200);
      const app = expectApp(rows, { action: 'transaction.classify', who: PARTNER, tables: ['Transaction:UPDATE'] });
      assert.deepEqual(app[0].changedFields, ['category']);
      assert.equal(app[0].oldData.category, 'OPENING_BALANCE');
      assert.equal(app[0].newData.category, 'CAPITAL_IN');
    });

    // ---- recalculate-balances (admin): only derived columns change, so no row-change audit rows;
    // one event records that the replay ran ----
    await t.test('transactions.recalculate-balances logs one event, no row changes, and keeps balances', async () => {
      const ledgerBefore = await prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: { id: 'asc' }, select: { id: true, partnerBalance: true, totalBalance: true } });
      // Corrupt one stored balance; the replay must repair it (one commit per row, no wrapping transaction).
      await withAudit(systemContext('test.setup', owner.id), (tx) => tx.transaction.update({ where: { id: ledgerBefore[0].id }, data: { totalBalance: 123456 } }));
      const { res, json, rows } = await call(() => routes.recalculate.POST(req(ADMIN, '/api/recalculate-balances', { method: 'POST' })));
      assert.equal(res.status, 200);
      assert.equal(json.transactionsProcessed, ledgerBefore.length);
      const [event] = expectApp(rows, { action: 'transactions.recalculate-balances', who: ADMIN, tables: ['_event:EVENT'] });
      assert.deepEqual(event.newData, { count: ledgerBefore.length }, 'a balance replay changes only noise columns; the event carries the count');
      const ledgerAfter = await prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: { id: 'asc' }, select: { id: true, partnerBalance: true, totalBalance: true } });
      assert.deepEqual(ledgerAfter, ledgerBefore);
    });

    // ---- exports ----
    await t.test('export.loans events (single / all / selected) carry what was exported, not rows', async () => {
      const single = await call(() => routes.loans.GET(req(PARTNER, `/api/loans/consolidated?action=export&id=${loan2.id}`)));
      assert.equal(single.res.status, 200);
      const [event] = expectApp(single.rows, { action: 'export.loans', who: PARTNER, tables: ['_event:EVENT'] });
      assert.deepEqual(event.newData, { format: 'xlsx', scope: 'single', count: 1, loanIds: [loan2.id] });

      const all = await call(() => routes.loans.GET(req(ADMIN, '/api/loans/consolidated?action=export-all')));
      assert.equal(all.res.status, 200);
      const [allEvent] = expectApp(all.rows, { action: 'export.loans', who: ADMIN, tables: ['_event:EVENT'] });
      assert.equal(allEvent.newData.scope, 'all');
      assert.equal(allEvent.newData.count, 1);

      const selected = await call(() => routes.loans.GET(req(ADMIN, `/api/loans/consolidated?action=export-selected&ids=${loan2.id}`)));
      assert.equal(selected.res.status, 200);
      const [selectedEvent] = expectApp(selected.rows, { action: 'export.loans', who: ADMIN, tables: ['_event:EVENT'] });
      assert.deepEqual(selectedEvent.newData.loanIds, [loan2.id]);

      const missing = await call(() => routes.loans.GET(req(ADMIN, '/api/loans/consolidated?action=export-selected&ids=999999999')));
      assert.equal(missing.res.status, 404);
      assert.equal(missing.rows.filter(r => r.action === 'export.loans').length, 0, 'no event for a failed export');
    });

    await t.test('export.transactions event for the email export', async () => {
      const { res, json, rows } = await call(() => routes.transactions.POST(req(PARTNER, '/api/transactions?action=email-export', { method: 'POST',
        body: { recipients: ['books@test.invalid'], type: 'RECORD_AMOUNT' } })));
      assert.equal(res.status, 200);
      assert.equal(sentEmails.length, 1);
      const [event] = expectApp(rows, { action: 'export.transactions', who: PARTNER, tables: ['_event:EVENT'] });
      assert.equal(event.newData.format, 'xlsx');
      assert.equal(event.newData.delivery, 'email');
      assert.equal(event.newData.count, json.totalTransactions);
      assert.equal(event.newData.recipientCount, 1);
      assert.equal(event.newData.filters.type, 'RECORD_AMOUNT');
      assert.ok(!JSON.stringify(event.newData).includes('books@test.invalid'), 'no recipient addresses');
    });

    // ---- Overall: nothing written by these calls lacks audit context ----
    await t.test('no source=db row since the first call', async () => {
      const unattributed = await prisma.auditLog.findMany({ where: { id: { gt: firstMark }, source: 'db' } });
      assert.deepEqual(unattributed.map(r => `${r.tableName}:${r.operation}:${r.recordId}`), []);
    });
  } finally {
    await prisma.$disconnect();
  }
});
