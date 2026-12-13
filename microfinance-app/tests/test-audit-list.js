// node tests/test-audit-list.js [--integration]
// Audit log reading side: lib/auditFormat.ts (labels, values, primary row, headlines) as unit
// tests, and with --integration lib/auditList.ts + GET /api/audit against a throwaway database:
// owner scoping, grouping by txId, FK side-effect rows folded into children, the baseline snapshot
// as one event, filters (incl. kind: changes by default, sign-ins, exports, everything), paging by
// events, record history (loan, chit fund, member with their related children; the baseline
// collapsed to one entry; paging; scope record/related; deleted records), the export (and its
// export.audit event) and 400s for bad parameters.
//
// Integration mode only targets the disposable local PostgreSQL instance (port 55439, socket
// /tmp/chit-recovery-pg-socket) with the audit migration applied; pick the database with
// AUDIT_TEST_DB (e.g. one made by ~/.cache/chit-fund-ui-standard/make-test-db.sh). Unit mode points
// DATABASE_URL at a closed port so nothing can reach a real database.
const integration = process.argv.includes('--integration');
const DB_NAME = process.env.AUDIT_TEST_DB || 'chit_recovery';
const DB_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
// Pinned before anything loads: Prisma's .env loader would otherwise fill unset variables from the
// real microfinance-app/.env.
Object.assign(process.env, {
  DATABASE_URL: integration ? DB_URL : 'postgresql://nobody@127.0.0.1:1/unit_tests_have_no_db',
  JWT_SECRET: 'audit-list-test-secret',
  TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' }),
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_SECURE: 'false', SMTP_USER: 'x', SMTP_PASS: 'x',
  SMTP_FROM: 'test@example.invalid', SMTP_FROM_NAME: 'test', DEFAULT_EMAIL_RECIPIENTS: 'test@example.invalid',
  AUTO_MONTHLY_EMAIL_ENABLED: 'false', AUTO_WEEKLY_EMAIL_ENABLED: 'false', EMAIL_RECOVERY_ENABLED: 'false',
  AUTO_MONTHLY_DB_BACKUP_ENABLED: 'false', START_BACKUP_DB: 'false', INTERNAL_API_KEY: 'test-internal-key',
  DATABASE_URL_MYSQL: '', DATABASE_URL_POSTGRES: '', MYSQL_PASSWORD: '', MYSQL_ROOT_PASSWORD: '',
});
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');

const fmt = require('../lib/auditFormat');

// ───────────────────────────────────────────────────────────── unit: rows

let nextId = 1;
const row = (over = {}) => ({
  id: nextId++, occurredAt: '2026-12-12T08:33:00.000Z', txId: '100', requestId: 'req-1', source: 'app',
  action: null, reason: null, actorUserId: 1, actorName: 'Owner Olivia', actorPartnerId: null, dataOwnerId: 1,
  ip: null, userAgent: null, dbUser: null, tableName: 'Loan', recordId: 57, operation: 'UPDATE',
  oldData: null, newData: null, changedFields: [], ...over,
});
const fkNull = (table, recordId, field, over = {}) =>
  row({ tableName: table, recordId, operation: 'UPDATE', changedFields: [field], oldData: { id: recordId, [field]: 9 }, newData: { id: recordId, [field]: null }, ...over });

test('formatFieldValue: money, dates (UTC naive), booleans, null, FK refs, percent, objects', () => {
  const refs = { 'Loan:57': 'Ravi K', 'Partner:2': 'Partner A' };
  assert.equal(fmt.formatFieldValue('Repayment', 'amount', 2500), '₹2,500');
  assert.equal(fmt.formatFieldValue('Repayment', 'amount', 125000.5), '₹1,25,000.50');
  assert.equal(fmt.formatFieldValue('Loan', 'interestRate', 1200), '₹1,200', 'Loan.interestRate is an amount');
  assert.equal(fmt.formatFieldValue('Loan', 'interestPercentage', 2.5), '2.5%');
  assert.equal(fmt.formatFieldValue('Repayment', 'notes', null), '—');
  assert.equal(fmt.formatFieldValue('Repayment', 'notes', ''), '—');
  assert.equal(fmt.formatFieldValue('Partner', 'isActive', false), 'No');
  assert.equal(fmt.formatFieldValue('Repayment', 'loanId', 57, refs), 'Loan #57 (Ravi K)');
  assert.equal(fmt.formatFieldValue('Repayment', 'loanId', 58, refs), 'Loan #58');
  assert.equal(fmt.formatFieldValue('Repayment', 'collected_by_id', 2, refs), 'Partner A');
  assert.equal(fmt.formatFieldValue('User', 'password', '[redacted]'), '••••••');
  assert.equal(fmt.formatFieldValue('ChitFundTemplate', 'fixedAmountsPattern', { 1: 100 }), '{"1":100}');
  // 2026-11-05T20:00:00 UTC is 06 Nov in IST: the naive DB timestamp must be read as UTC.
  const d = fmt.parseDbDate('2026-11-05T20:00:00');
  assert.equal(d.toISOString(), '2026-11-05T20:00:00.000Z');
  const expectedDay = require('../lib/format').formatDate(new Date('2026-11-05T20:00:00Z'));
  assert.equal(fmt.formatFieldValue('Repayment', 'paidDate', '2026-11-05T20:00:00'), expectedDay);
  assert.match(fmt.formatFieldValue('Repayment', 'createdAt', '2026-11-05T20:00:00'), /^\d\d \w{3} 2026, \d\d:\d\d$/);
  assert.equal(fmt.parseDbDate('nope'), null);
});

test('labels: per table, common, humanized fallback; entity names', () => {
  assert.equal(fmt.fieldLabel('Loan', 'interestRate'), 'Interest amount');
  assert.equal(fmt.fieldLabel('Repayment', 'paidDate'), 'Paid on');
  assert.equal(fmt.fieldLabel('Contribution', 'balancePaymentStatus'), 'Balance status');
  assert.equal(fmt.fieldLabel('Foo', 'someNewColumn'), 'Some new column');
  assert.equal(fmt.fieldLabel('Foo', 'to_partner_id'), 'To partner id');
  assert.equal(fmt.tableLabel('GlobalMember'), 'Member');
  assert.equal(fmt.tableLabelPlural('Transaction', 2), 'transactions');
  assert.equal(fmt.tableLabelPlural('Transaction', 1), 'transaction');
});

test('diffRow hides updatedAt / createdAt / noise columns; recordFields hides id, password, updatedAt', () => {
  const r = row({
    tableName: 'Transaction', recordId: 5, changedFields: ['amount', 'note', 'createdAt', 'partnerBalance'],
    oldData: { id: 5, amount: 100, note: null, createdAt: '2026-01-01T00:00:00', partnerBalance: 1, updatedAt: 'x' },
    newData: { id: 5, amount: 150, note: 'fixed', createdAt: '2026-01-02T00:00:00', partnerBalance: 2, updatedAt: 'y' },
  });
  assert.deepEqual(fmt.diffRow(r), [
    { field: 'amount', label: 'Amount', before: '₹100', after: '₹150' },
    { field: 'note', label: 'Note', before: '—', after: 'fixed' },
  ]);
  const user = row({ tableName: 'User', recordId: 3, operation: 'DELETE', oldData: { id: 3, name: 'Pat', password: '[redacted]', updatedAt: 'x', role: 'partner' } });
  assert.deepEqual(fmt.recordFields(user).map((f) => f.field), ['name', 'role']);
  assert.deepEqual(fmt.diffRow(user), [], 'no diff for a delete');
  const ins = row({ tableName: 'Repayment', operation: 'INSERT', newData: { id: 9, amount: 10, loanId: 57 } });
  assert.deepEqual(fmt.recordFields(ins, { 'Loan:57': 'Ravi' }).map((f) => f.value), ['₹10', 'Loan #57 (Ravi)']);
});

test('isSideEffectRow: only FK columns nulled', () => {
  assert.equal(fmt.isSideEffectRow(fkNull('Repayment', 1, 'transactionId')), true);
  assert.equal(fmt.isSideEffectRow(fkNull('Contribution', 1, 'balanceContributionId')), true);
  assert.equal(fmt.isSideEffectRow(fkNull('User', 1, 'partnerId')), true);
  assert.equal(fmt.isSideEffectRow(row({ changedFields: ['transactionId'], newData: { transactionId: 4 } })), false, 'set, not nulled');
  assert.equal(fmt.isSideEffectRow(row({ changedFields: ['transactionId', 'amount'], newData: { transactionId: null, amount: 1 } })), false);
  assert.equal(fmt.isSideEffectRow(row({ operation: 'DELETE', changedFields: [] })), false);
});

test('pickPrimaryRow: action table first, then delete/insert, update, event; side effects and snapshots last', () => {
  // loan.delete: transactions and repayments go first, FK nulls appear; the Loan DELETE headlines.
  const loanDelete = [
    fkNull('Repayment', 812, 'transactionId', { action: 'loan.delete' }),
    row({ action: 'loan.delete', tableName: 'Transaction', recordId: 1, operation: 'DELETE', oldData: { id: 1 } }),
    row({ action: 'loan.delete', tableName: 'Repayment', recordId: 812, operation: 'DELETE', oldData: { id: 812 } }),
    row({ action: 'loan.delete', tableName: 'Loan', recordId: 57, operation: 'DELETE', oldData: { id: 57 } }),
  ];
  assert.equal(fmt.pickPrimaryRow(loanDelete).tableName, 'Loan');
  // contribution.update edits its transaction too; the Contribution UPDATE headlines.
  const contribUpdate = [
    row({ action: 'contribution.update', tableName: 'Transaction', recordId: 3, changedFields: ['amount'] }),
    row({ action: 'contribution.update', tableName: 'Contribution', recordId: 44, changedFields: ['amount'] }),
  ];
  assert.equal(fmt.pickPrimaryRow(contribUpdate).tableName, 'Contribution');
  // auth.*: the EVENT row.
  assert.equal(fmt.pickPrimaryRow([row({ action: 'auth.login', tableName: '_event', recordId: null, operation: 'EVENT' })]).operation, 'EVENT');
  // No action-table row: the first DELETE/INSERT by id, never the side effect.
  const dbWrite = [
    fkNull('Repayment', 5, 'transactionId'),
    row({ tableName: 'Loan', changedFields: ['purpose'] }),
    row({ tableName: 'Transaction', recordId: 7, operation: 'DELETE' }),
    row({ tableName: 'Transaction', recordId: 8, operation: 'DELETE' }),
  ];
  assert.equal(fmt.pickPrimaryRow(dbWrite).recordId, 7);
  const onlySideEffects = [fkNull('Repayment', 5, 'transactionId'), row({ tableName: 'Loan', changedFields: ['purpose'] })];
  assert.equal(fmt.pickPrimaryRow(onlySideEffects).tableName, 'Loan', 'an edit beats a side effect even with a higher id');
  assert.equal(fmt.primaryRank(row({ operation: 'SNAPSHOT' })), 4);
  assert.equal(fmt.primaryTableForAction('chitfund.member.add'), 'Member');
  assert.equal(fmt.primaryTableForAction('chitfund.update'), 'ChitFund');
  assert.equal(fmt.primaryTableForAction('auction-booking.create'), 'AuctionBooking');
  assert.equal(fmt.primaryTableForAction('auction.create'), 'Auction');
  assert.equal(fmt.primaryTableForAction('transactions.recalculate-balances'), 'Transaction');
  assert.equal(fmt.entityOf({ action: 'chitfund.member.remove', tableName: 'Member' }), 'member');
  assert.equal(fmt.entityOf({ action: null, tableName: 'PaymentSchedule' }), 'loan');
  assert.equal(fmt.entityOf({ action: 'export.loans', tableName: '_event' }), 'export');
});

test('eventKeyOf / parseEventKey, and grouping by txId + occurredAt (a txId repeated after a restore)', () => {
  assert.equal(fmt.eventKeyOf({ txId: '42', occurredAt: '2026-12-12T08:33:00.123Z' }), `42:${Date.parse('2026-12-12T08:33:00.123Z')}`);
  assert.deepEqual(fmt.parseEventKey(`42:${Date.parse('2026-12-12T08:33:00.123Z')}`), { txId: '42', at: new Date('2026-12-12T08:33:00.123Z') });
  for (const bad of [null, '', '42', 'abc:1', '1:abc', '1;drop:1', '-1:5', '1:2:3']) assert.equal(fmt.parseEventKey(bad), null, String(bad));
  const events = fmt.groupRowsIntoEvents([
    row({ txId: '9', occurredAt: '2026-01-01T10:00:00.000Z', action: 'loan.update', tableName: 'Loan', recordId: 1, operation: 'UPDATE' }),
    row({ txId: '9', occurredAt: '2026-12-12T10:00:00.000Z', action: 'member.update', tableName: 'GlobalMember', recordId: 2, operation: 'UPDATE' }),
  ]);
  assert.equal(events.length, 2, 'same txId, different time: two events');
  assert.deepEqual(events.map((e) => e.primary.action), ['member.update', 'loan.update']);
  assert.notEqual(events[0].key, events[1].key);
});

test('groupRowsIntoEvents + countChildren: one event per txId, side effects counted apart', () => {
  const rows = [
    fkNull('Repayment', 812, 'transactionId', { txId: '7', action: 'repayment.delete' }),
    row({ txId: '7', action: 'repayment.delete', tableName: 'Transaction', recordId: 1, operation: 'DELETE' }),
    row({ txId: '7', action: 'repayment.delete', tableName: 'Repayment', recordId: 812, operation: 'DELETE', oldData: { id: 812, amount: 2500, loanId: 57, period: 4 } }),
    row({ txId: '8', occurredAt: '2026-12-12T09:00:00.000Z', action: 'auth.logout', tableName: '_event', recordId: null, operation: 'EVENT' }),
  ];
  const events = fmt.groupRowsIntoEvents(rows);
  assert.deepEqual(events.map((e) => [e.txId, e.rowCount, e.primary.tableName, e.op]), [['8', 1, '_event', 'event'], ['7', 3, 'Repayment', 'delete']]);
  assert.deepEqual(events[1].children, [
    { tableName: 'Transaction', operation: 'DELETE', count: 1, sideEffect: false },
    { tableName: 'Repayment', operation: 'UPDATE', count: 1, sideEffect: true },
  ]);
  assert.equal(fmt.childrenSummary(events[1].children), '1 transaction deleted, 1 repayment unlinked');
});

test('headlines: describeEvent / eventSentence', () => {
  const refs = { 'Loan:57': 'Ravi K', 'ChitFund:3': 'Gold 1L', 'Member:12': 'Sita' };
  const ev = (primary, extra = {}) => ({ primary, rowCount: 1, children: [], refs, ...extra });
  const del = row({ action: 'repayment.delete', reason: 'duplicate', actorUserId: 9, actorName: 'Ravi', actorPartnerId: 2, tableName: 'Repayment', recordId: 812, operation: 'DELETE', oldData: { id: 812, amount: 2500, loanId: 57, period: 4 } });
  assert.equal(fmt.describeEvent(ev(del)), 'deleted Repayment #812 (period 4) on Loan #57 (Ravi K) — ₹2,500');
  assert.equal(fmt.eventSentence(ev(del)), 'Ravi (partner) deleted Repayment #812 (period 4) on Loan #57 (Ravi K) — ₹2,500 · reason: duplicate');
  const edit = row({ action: 'contribution.update', tableName: 'Contribution', recordId: 44, changedFields: ['amount', 'notes'], oldData: { id: 44, amount: 1000, chitFundId: 3, memberId: 12, month: 2 }, newData: { id: 44, amount: 1500, chitFundId: 3, memberId: 12, month: 2, notes: 'x' } });
  assert.equal(fmt.describeEvent(ev(edit)), 'edited Contribution #44 (from Sita, month 2) in Chit fund #3 (Gold 1L): amount, notes — ₹1,000 → ₹1,500');
  assert.equal(fmt.eventSentence(ev(edit)), 'Owner Olivia (admin) edited Contribution #44 (from Sita, month 2) in Chit fund #3 (Gold 1L): amount, notes — ₹1,000 → ₹1,500');
  // An edit that did not touch the amount does not repeat it; creates and deletes keep it.
  const purpose = row({ action: 'loan.update', tableName: 'Loan', recordId: 57, changedFields: ['purpose'], oldData: { id: 57, amount: 43000, purpose: 'a' }, newData: { id: 57, amount: 43000, purpose: 'b' } });
  assert.equal(fmt.describeEvent(ev(purpose)), 'edited Loan #57 (Ravi K): purpose');
  const fundEdit = row({ action: 'chitfund.update', tableName: 'ChitFund', recordId: 3, changedFields: ['totalAmount'], oldData: { id: 3, totalAmount: 100000 }, newData: { id: 3, totalAmount: 120000 } });
  assert.match(fmt.describeEvent(ev(fundEdit)), / — ₹1,00,000 → ₹1,20,000$/);
  const loanCreate = row({ action: 'loan.create', tableName: 'Loan', recordId: 58, operation: 'INSERT', newData: { id: 58, amount: 43000 } });
  assert.match(fmt.describeEvent(ev(loanCreate)), / — ₹43,000$/);
  const create = row({ action: 'member.create', tableName: 'GlobalMember', recordId: 9, operation: 'INSERT', newData: { id: 9, name: 'Ravi K' } });
  assert.equal(fmt.describeEvent(ev(create)), 'created Member #9 (Ravi K)');
  const add = row({ action: 'chitfund.member.add', tableName: 'Member', recordId: 12, operation: 'INSERT', newData: { id: 12, chitFundId: 3, globalMemberId: 4 } });
  assert.equal(fmt.describeEvent(ev(add)), 'added Chit fund member #12 (Sita) to Chit fund #3 (Gold 1L)');
  const login = row({ action: 'auth.login.failed', tableName: '_event', recordId: null, operation: 'EVENT', newData: { email: 'x@y.z', reason: 'bad-password' } });
  assert.equal(fmt.describeEvent(ev(login)), 'failed sign-in as x@y.z (bad password)');
  const unknownLogin = row({ action: 'auth.login.failed', tableName: '_event', recordId: null, operation: 'EVENT', newData: { reason: 'unknown-user' } });
  assert.equal(fmt.describeEvent(ev(unknownLogin)), 'failed sign-in (unknown user)');
  const recalc = row({ action: 'transactions.recalculate-balances', tableName: '_event', recordId: null, operation: 'EVENT', newData: { count: 1234 } });
  assert.equal(fmt.describeEvent(ev(recalc)), 'recalculated running balances (1,234 transactions)');
  const exp = row({ action: 'export.audit', tableName: '_event', recordId: null, operation: 'EVENT', newData: { count: 12 } });
  assert.equal(fmt.describeEvent(ev(exp)), 'exported the audit log (12 rows)');
  const snap = row({ action: 'audit.baseline', source: 'system', actorUserId: null, actorName: null, operation: 'SNAPSHOT' });
  assert.equal(fmt.describeEvent(ev(snap, { rowCount: 10432 })), 'Baseline snapshot at go-live: 10,432 records');
  const psql = row({ source: 'db', actorUserId: null, actorName: null, dbUser: 'postgres / psql @ 10.0.0.5', tableName: 'Repayment', recordId: 5, changedFields: ['amount'], oldData: { id: 5, amount: 10, loanId: 57 }, newData: { id: 5, amount: 20, loanId: 57 } });
  assert.equal(fmt.eventSentence(ev(psql)), 'Database (psql) edited Repayment #5 on Loan #57 (Ravi K): amount — ₹10 → ₹20');
  const classify = row({ action: 'transaction.classify', tableName: 'Transaction', recordId: 1, changedFields: ['category'] });
  assert.equal(fmt.describeEvent(ev(classify, { rowCount: 3, children: [{ tableName: 'Transaction', operation: 'UPDATE', count: 2, sideEffect: false }] })), 'classified 3 transactions');
  assert.equal(fmt.capitalize('deleted x'), 'Deleted x');
});

test('headlines: ledger corrections (reversal, adjustment, top-up)', () => {
  const refs = { 'Loan:57': 'Ravi K' };
  const ev = (primary) => ({ primary, rowCount: 1, children: [], refs });
  const entry = (newData) => row({ action: 'loan.delete', tableName: 'Transaction', recordId: newData.id, operation: 'INSERT', newData });
  const reversal = entry({ id: 456, type: 'LOAN_DISBURSEMENT', amount: -30000, entryKind: 'REVERSAL', reversesId: 123, loanId: 57 });
  assert.equal(fmt.describeEvent(ev(reversal)), 'reversed Loan disbursement #123 on Loan #57 (Ravi K) (−₹30,000)');
  assert.equal(fmt.describeLedgerCorrection(reversal, refs), fmt.describeEvent(ev(reversal)));
  // After the loan is deleted the link is gone: no context, still readable.
  const unlinked = entry({ id: 457, type: 'LOAN_REPAYMENT', amount: -2500, entryKind: 'REVERSAL', reversesId: 300, loanId: null });
  assert.equal(fmt.describeEvent(ev(unlinked)), 'reversed Loan repayment #300 (−₹2,500)');
  const up = entry({ id: 458, type: 'LOAN_DISBURSEMENT', amount: 10000, entryKind: 'ADJUSTMENT', loanId: 57 });
  assert.equal(fmt.describeEvent(ev(up)), 'adjusted Loan disbursement on Loan #57 (Ravi K) by +₹10,000');
  const down = entry({ id: 459, type: 'CHIT_CONTRIBUTION', amount: -500, entryKind: 'ADJUSTMENT', contributionId: 44 });
  assert.equal(fmt.describeEvent(ev(down)), 'adjusted Chit contribution on Contribution #44 by −₹500');
  const topUp = entry({ id: 460, type: 'LOAN_DISBURSEMENT', amount: 10000, entryKind: 'TOPUP', loanId: 57 });
  assert.equal(fmt.describeEvent(ev(topUp)), 'recorded a top-up on Loan #57 (Ravi K) — ₹10,000');
  // The one-time migration that linked existing entries: one headline for all its rows.
  const backfill = row({ action: 'ledger.backfill-links', tableName: 'Transaction', recordId: 1, operation: 'UPDATE', changedFields: ['loanId'],
    oldData: { id: 1, loanId: null }, newData: { id: 1, loanId: 57 } });
  assert.equal(fmt.describeEvent({ primary: backfill, rowCount: 564, children: [{ tableName: 'Transaction', operation: 'UPDATE', count: 563 }], refs }),
    'linked 564 existing transactions to their loans, contributions and auctions (one-time update)');
  // A top-up done through the loan's Add top-up action (loan.topup): its Loan UPDATE headlines.
  const topUpLoan = row({ action: 'loan.topup', tableName: 'Loan', recordId: 57, changedFields: ['amount', 'installmentAmount'],
    oldData: { id: 57, amount: 30000 }, newData: { id: 57, amount: 40000 } });
  assert.equal(fmt.describeEvent(ev(topUpLoan)), 'recorded a top-up on Loan #57 (Ravi K) — ₹10,000');
  // A normal entry and a deleted correction keep the generic wording.
  assert.equal(fmt.describeLedgerCorrection(entry({ id: 461, type: 'LOAN_REPAYMENT', amount: 2500, entryKind: null })), null);
  assert.equal(fmt.describeLedgerCorrection({ ...reversal, operation: 'DELETE', oldData: reversal.newData, newData: null }), null);
  // Field labels and values for the new columns.
  assert.equal(fmt.fieldLabel('Transaction', 'reversesId'), 'Reverses');
  assert.equal(fmt.formatFieldValue('Transaction', 'reversesId', 123), 'Transaction #123');
  assert.equal(fmt.fieldLabel('Transaction', 'entryKind'), 'Entry kind');
  assert.equal(fmt.tableLabel('LoanTopUp'), 'Loan top-up');
  // The entry's own link focuses it (and, for a reversal, the entry it cancels) on /transactions.
  assert.equal(fmt.recordHref(reversal), '/transactions?txn=123,456');
  assert.equal(fmt.recordHref(up), '/transactions?txn=458');
  assert.equal(fmt.recordHrefLabel('/transactions?txn=458'), 'Open transactions');
});

test('actorDisplay: admin, partner, system, database', () => {
  assert.deepEqual(fmt.actorDisplay(row()), { name: 'Owner Olivia', badge: 'admin', kind: 'admin' });
  assert.equal(fmt.actorDisplay(row({ actorUserId: 9, actorName: 'Pat' })).kind, 'partner', 'actor ≠ owner');
  assert.equal(fmt.actorDisplay(row({ actorPartnerId: 3 })).badge, 'partner');
  assert.deepEqual(fmt.actorDisplay(row({ source: 'system' })), { name: 'System', badge: 'system', kind: 'system' });
  assert.equal(fmt.actorDisplay(row({ source: 'db', dbUser: 'postgres / psql @ 1.2.3.4' })).badge, 'database (psql)');
  assert.equal(fmt.actorDisplay(row({ source: 'db', dbUser: 'chit / ?' })).badge, 'database');
  assert.equal(fmt.actorDisplay(row({ actorUserId: 4, actorName: null })).name, 'User #4');
});

test('recordHref: record or parent page, none for deletes', () => {
  assert.equal(fmt.recordHref(row({ tableName: 'Loan', recordId: 57 })), '/loans/57');
  assert.equal(fmt.recordHref(row({ tableName: 'Repayment', recordId: 1, newData: { loanId: 57 } })), '/loans/57');
  assert.equal(fmt.recordHref(row({ tableName: 'Contribution', recordId: 1, newData: { chitFundId: 3 } })), '/chit-funds/3');
  assert.equal(fmt.recordHref(row({ tableName: 'Loan', recordId: 57, operation: 'DELETE' })), null);
  assert.equal(fmt.recordHrefLabel('/loans/57'), 'Open loan');
});

test('parseAuditListQuery: defaults, caps, whitelist errors (no database)', () => {
  const { parseAuditListQuery, AuditQueryError } = require('../lib/auditList');
  const q = (s) => parseAuditListQuery(new URLSearchParams(s));
  const d = q('');
  assert.deepEqual([d.page, d.pageSize, d.order, d.entity, d.actor, d.kind], [1, 10, 'desc', null, null, 'changes']);
  assert.equal(q('kind=').kind, 'changes', 'default: record changes only');
  assert.equal(q('kind=signins').kind, 'signins');
  assert.equal(q('kind=exports').kind, 'exports');
  assert.equal(q('kind=everything').kind, 'everything');
  assert.equal(q('kind=all').kind, 'everything', "'all' means everything, not the default");
  assert.equal(q('pageSize=1000').pageSize, 100);
  assert.equal(q('page=abc').page, 1, 'paging is lenient (list contract)');
  assert.equal(q('entity=all&operation=all').entity, null);
  assert.equal(q('actor=system').actor, 'system');
  assert.equal(q('actor=12').actor, 12);
  for (const bad of ['entity=foo', 'operation=x', 'source=web', 'actor=abc', 'actor=0', 'from=2026-13-01', 'to=2026-02-30', 'from=2026-02-02&to=2026-02-01', 'sort=amount', 'order=up', 'kind=foo']) {
    assert.throws(() => q(bad), AuditQueryError, bad);
  }
});

test('parseRecordQuery + describeFilters (no database)', () => {
  const { parseRecordQuery, parseAuditListQuery, describeFilters, AuditQueryError } = require('../lib/auditList');
  const r = (s) => parseRecordQuery(new URLSearchParams(s));
  assert.deepEqual(r(''), { page: 1, pageSize: 10, scope: 'related' });
  assert.deepEqual(r('page=3&pageSize=25&scope=record'), { page: 3, pageSize: 25, scope: 'record' });
  assert.equal(r('pageSize=5000').pageSize, 100);
  assert.equal(r('page=-2').page, 1);
  assert.throws(() => r('scope=everything'), AuditQueryError);
  assert.deepEqual(describeFilters(parseAuditListQuery(new URLSearchParams('entity=loan'))), { kind: 'changes', entity: 'loan' });
  assert.deepEqual(describeFilters(parseAuditListQuery(new URLSearchParams('kind=all&order=asc'))), { kind: 'everything', order: 'asc' });
});

// ───────────────────────────────────────────────────────────── integration

if (integration) {
  const jwt = require('jsonwebtoken');
  const XLSX = require('xlsx');
  const { NextRequest } = require('next/server');
  const prisma = require('../lib/prisma').default;
  const { withAudit, recordEvent } = require('../lib/audit/withAudit');
  const { clearActorNameCache } = require('../lib/audit/context');
  const list = require('../lib/auditList');
  const route = require('../app/api/audit/route');

  const tag = randomUUID().slice(0, 8);
  const sign = (payload) => jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '1h' });
  const get = (path, token) => route.GET(new NextRequest(`http://localhost:3055${path}`, { headers: token ? { cookie: `auth_token=${token}`, 'user-agent': `AuditListTest/${tag}` } : {} }));
  const json = async (res) => ({ status: res.status, body: await res.json() });
  const ctx = (over) => ({ source: 'app', reason: null, actorPartnerId: null, ip: '203.0.113.5', userAgent: 'test', requestId: randomUUID(), ...over });
  const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  // lib/auth logs the missing-token request of the 401 check; drop only that line.
  const originalError = console.error;
  console.error = (...args) => { if (!String(args[0] ?? '').startsWith('Error decoding auth token')) originalError(...args); };

  test('integration: list, event, record, export and scoping over real trigger rows', async (t) => {
    clearActorNameCache();
    // ---- setup: two orgs. Plain writes (no context) are logged as source 'db', which is fine.
    const ownerA = await prisma.user.create({ data: { name: `Owner A ${tag}`, email: `a-${tag}@test.invalid`, password: 'x', role: 'admin' } });
    const ownerB = await prisma.user.create({ data: { name: `Owner B ${tag}`, email: `b-${tag}@test.invalid`, password: 'x', role: 'admin' } });
    const partnerA = await prisma.partner.create({ data: { name: `Partner A ${tag}`, createdById: ownerA.id } });
    const patA = await prisma.user.create({ data: { name: `Pat ${tag}`, email: `pat-${tag}@test.invalid`, password: 'x', role: 'partner', dataOwnerId: ownerA.id, partnerId: partnerA.id } });
    const people = [];
    for (let i = 0; i < 4; i++) people.push(await prisma.globalMember.create({ data: { name: `Person ${i} ${tag}`, contact: `90000000${i}`, createdById: ownerA.id } }));
    const loanTx = await prisma.transaction.create({ data: { type: 'LOAN_DISBURSEMENT', amount: 10000, action_performer: 'x', entered_by: 'x', date: new Date(), createdById: ownerA.id } });
    const loan = await prisma.loan.create({
      data: { borrowerId: people[0].id, loanType: 'Monthly', amount: 10000, interestRate: 100, installmentAmount: 1100, duration: 10, disbursementDate: new Date(), repaymentType: 'Monthly', remainingAmount: 10000, createdById: ownerA.id, transactionId: loanTx.id },
    });

    // ---- a chit fund with 3 members and 3 contributions (each with its transaction), before go-live.
    const fund = await prisma.chitFund.create({ data: { name: `Fund ${tag}`, totalAmount: 30000, monthlyContribution: 3000, duration: 10, membersCount: 10, startDate: new Date(), createdById: ownerA.id } });
    const fundMembers = [];
    for (let i = 1; i <= 3; i++) fundMembers.push(await prisma.member.create({ data: { globalMemberId: people[i].id, chitFundId: fund.id, contribution: 3000 } }));
    const contributions = [];
    for (const m of fundMembers) {
      const ct = await prisma.transaction.create({ data: { type: 'CONTRIBUTION', amount: 3000, action_performer: 'x', entered_by: 'x', date: new Date(), createdById: ownerA.id } });
      contributions.push(await prisma.contribution.create({ data: { amount: 3000, month: 1, paidDate: new Date(), memberId: m.id, chitFundId: fund.id, createdById: ownerA.id, transactionId: ct.id } }));
    }

    // ---- baseline: SNAPSHOT rows of owner A's people, loan, partner, fund, chit members,
    // contributions and transactions in ONE transaction (as the migration does).
    const baselineCount = await prisma.$transaction(async (tx) => {
      let n = 0;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'GlobalMember', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "GlobalMember" t WHERE t."createdById" = ${ownerA.id}`;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Loan', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "Loan" t WHERE t."createdById" = ${ownerA.id}`;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Partner', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "Partner" t WHERE t."createdById" = ${ownerA.id}`;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'ChitFund', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "ChitFund" t WHERE t."createdById" = ${ownerA.id}`;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', c."createdById", 'Member', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "Member" t JOIN "ChitFund" c ON c.id = t."chitFundId" WHERE c."createdById" = ${ownerA.id}`;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Contribution', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "Contribution" t WHERE t."createdById" = ${ownerA.id}`;
      n += await tx.$executeRaw`INSERT INTO "AuditLog" ("txId","source","action","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Transaction', t.id, 'SNAPSHOT', to_jsonb(t), '{}' FROM "Transaction" t WHERE t."createdById" = ${ownerA.id}`;
      return n;
    });
    // 4 people + 1 loan + 1 partner + 1 fund + 3 chit members + 3 contributions + 4 transactions.
    assert.equal(baselineCount, 17);

    const asPat = { actorUserId: patA.id, actorName: patA.name, actorPartnerId: partnerA.id, dataOwnerId: ownerA.id };
    const asOwnerA = { actorUserId: ownerA.id, actorName: ownerA.name, dataOwnerId: ownerA.id };

    // ---- repayment.create (partner): Transaction + Repayment + Loan remaining.
    const repayment = await withAudit(ctx({ action: 'repayment.create', ...asPat }), async (tx) => {
      const rt = await tx.transaction.create({ data: { type: 'LOAN_REPAYMENT', amount: 1100, action_performer: 'x', entered_by: 'x', date: new Date(), createdById: ownerA.id } });
      const rep = await tx.repayment.create({ data: { amount: 1100, paidDate: new Date(), period: 1, paymentType: 'full', loanId: loan.id, createdById: ownerA.id, transactionId: rt.id } });
      await tx.loan.update({ where: { id: loan.id }, data: { remainingAmount: 8900 } });
      return rep;
    });
    // ---- repayment.delete (partner, with reason): the Transaction goes first, so Postgres nulls
    // Repayment.transactionId (an FK side-effect UPDATE), then the Repayment is deleted.
    await withAudit(ctx({ action: 'repayment.delete', reason: `duplicate ${tag}`, ...asPat }), async (tx) => {
      await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`; // legacy-style fixture: "Transaction" is append-only (docs/ledger-rules.md)
      await tx.transaction.delete({ where: { id: repayment.transactionId } });
      await tx.repayment.delete({ where: { id: repayment.id } });
      await tx.loan.update({ where: { id: loan.id }, data: { remainingAmount: 10000 } });
    });
    // ---- member.update (owner).
    await withAudit(ctx({ action: 'member.update', ...asOwnerA }), (tx) => tx.globalMember.update({ where: { id: people[1].id }, data: { contact: '9111111111' } }));
    // ---- one request, two transactions: two events with the same requestId.
    const sharedRequest = randomUUID();
    await withAudit(ctx({ action: 'member.update', requestId: sharedRequest, ...asOwnerA }), (tx) => tx.globalMember.update({ where: { id: people[2].id }, data: { notes: 'one' } }));
    await withAudit(ctx({ action: 'member.update', requestId: sharedRequest, ...asOwnerA }), (tx) => tx.globalMember.update({ where: { id: people[2].id }, data: { notes: 'two' } }));
    // ---- a psql-style write without context: source 'db'.
    await prisma.globalMember.update({ where: { id: people[3].id }, data: { address: 'Direct street' } });
    // ---- chit fund changes after go-live: fund edit, contribution edit (partner), contribution
    // delete with a reason (owner), a member added; and an export event.
    await withAudit(ctx({ action: 'chitfund.update', ...asOwnerA }), (tx) => tx.chitFund.update({ where: { id: fund.id }, data: { description: `Edited ${tag}` } }));
    await withAudit(ctx({ action: 'contribution.update', ...asPat }), async (tx) => {
      await tx.contribution.update({ where: { id: contributions[0].id }, data: { amount: 3500 } });
      await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`; // legacy-style fixture: "Transaction" is append-only (docs/ledger-rules.md)
      await tx.transaction.update({ where: { id: contributions[0].transactionId }, data: { amount: 3500 } });
    });
    await withAudit(ctx({ action: 'contribution.delete', reason: `wrong member ${tag}`, ...asOwnerA }), async (tx) => {
      await tx.contribution.delete({ where: { id: contributions[1].id } });
      await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`; // legacy-style fixture: "Transaction" is append-only (docs/ledger-rules.md)
      await tx.transaction.delete({ where: { id: contributions[1].transactionId } });
    });
    const addedMember = await withAudit(ctx({ action: 'chitfund.member.add', ...asOwnerA }), (tx) =>
      tx.member.create({ data: { globalMemberId: people[0].id, chitFundId: fund.id, contribution: 3000 } }));
    await recordEvent(ctx({ action: 'export.loans', ...asOwnerA }), 'export.loans', { count: 3 });
    // ---- sign-in event (partner).
    await recordEvent(ctx({ action: 'auth.partner-login', ...asPat }), 'auth.partner-login', { email: patA.email, role: 'partner' });
    // ---- owner B: never visible to A.
    const personB = await withAudit(ctx({ action: 'member.create', actorUserId: ownerB.id, actorName: ownerB.name, dataOwnerId: ownerB.id }), (tx) =>
      tx.globalMember.create({ data: { name: `B person ${tag}`, contact: '9222222222', createdById: ownerB.id } }));
    await recordEvent(ctx({ action: 'auth.login', actorUserId: ownerB.id, actorName: ownerB.name, dataOwnerId: ownerB.id }), 'auth.login', { email: ownerB.email });

    const tokenA = sign({ id: ownerA.id, actorId: ownerA.id, partnerId: null, email: ownerA.email, role: 'admin' });
    const tokenPat = sign({ id: ownerA.id, actorId: patA.id, partnerId: partnerA.id, email: patA.email, role: 'partner' });
    const tokenB = sign({ id: ownerB.id, actorId: ownerB.id, partnerId: null, email: ownerB.email, role: 'admin' });

    // Independent expectation: every row of owner A grouped in JS.
    const allA = (await prisma.$queryRaw`SELECT * FROM "AuditLog" WHERE "dataOwnerId" = ${ownerA.id} ORDER BY id`).map(list.toAuditRow);
    const expected = fmt.groupRowsIntoEvents(allA);
    const bTx = new Set((await prisma.auditLog.findMany({ where: { dataOwnerId: ownerB.id }, select: { txId: true, occurredAt: true } }))
      .map((r) => fmt.eventKeyOf({ txId: String(r.txId), occurredAt: r.occurredAt.toISOString() })));
    assert.ok(bTx.size >= 2);

    await t.test('list: one row per txId, pages count events, primary row agrees with pickPrimaryRow', async () => {
      const seen = [];
      let total = null;
      for (let page = 1; page <= 30; page++) {
        const { status, body } = await json(await get(`/api/audit?kind=everything&pageSize=3&page=${page}`, tokenA));
        assert.equal(status, 200);
        total = body.meta.totalCount;
        assert.ok(body.events.length <= 3);
        seen.push(...body.events);
        if (!body.meta.hasNext) break;
      }
      assert.equal(total, expected.length, 'totalCount counts events');
      assert.ok(total < allA.length, 'fewer events than rows');
      assert.deepEqual(seen.map((e) => e.key), expected.map((e) => e.key), 'same events, newest first');
      assert.deepEqual(seen.map((e) => e.primary.id), expected.map((e) => e.primary.id), 'SQL primary row = JS primary row');
      assert.deepEqual(seen.map((e) => e.rowCount), expected.map((e) => e.rowCount));
      for (const e of seen) assert.ok(!bTx.has(e.key), 'no event of owner B');
    });

    await t.test('kind: record changes by default (baseline included), sign-ins, exports, everything', async () => {
      const isAuth = (e) => (e.primary.action ?? '').startsWith('auth.');
      const isExport = (e) => (e.primary.action ?? '').startsWith('export.');
      const body = async (qs) => (await json(await get(`/api/audit?pageSize=100${qs}`, tokenA))).body;
      const def = await body('');
      assert.equal(def.meta.totalCount, expected.filter((e) => !isAuth(e) && !isExport(e)).length);
      assert.ok(def.events.length > 0 && def.events.every((e) => !isAuth(e) && !isExport(e)), 'no sign-ins or exports by default');
      assert.ok(def.events.some((e) => e.primary.operation === 'SNAPSHOT'), 'the baseline counts as a change');
      assert.equal((await body('&kind=changes')).meta.totalCount, def.meta.totalCount);
      assert.deepEqual((await body('&kind=signins')).events.map((e) => e.primary.action), ['auth.partner-login']);
      assert.deepEqual((await body('&kind=exports')).events.map((e) => e.primary.action), ['export.loans']);
      assert.equal((await body('&kind=everything')).meta.totalCount, expected.length);
      assert.equal((await body('&kind=all')).meta.totalCount, expected.length, "'all' = everything");
      assert.deepEqual((await body('&kind=everything&entity=auth')).events.map((e) => e.primary.action), ['auth.partner-login']);
      assert.equal((await body('&entity=auth')).meta.totalCount, 0, 'sign-ins are not changes');
      assert.equal((await body(`&kind=signins&actor=${patA.id}`)).meta.totalCount, 1);
    });

    await t.test('grouping: repayment delete headlined by the Repayment DELETE; FK side effect folded', async () => {
      const { body } = await json(await get(`/api/audit?q=${encodeURIComponent(`duplicate ${tag}`)}`, tokenA));
      assert.equal(body.events.length, 1);
      const e = body.events[0];
      assert.equal(e.primary.tableName, 'Repayment');
      assert.equal(e.primary.operation, 'DELETE');
      assert.equal(e.primary.oldData.amount, 1100, 'deleted record readable through oldData');
      assert.equal(e.rowCount, 4);
      assert.deepEqual(
        e.children.map((c) => `${c.tableName} ${c.operation} ${c.count} ${c.sideEffect}`).sort(),
        ['Loan UPDATE 1 false', 'Repayment UPDATE 1 true', 'Transaction DELETE 1 false'],
      );
      assert.equal(e.refs[`Loan:${loan.id}`], people[0].name, 'loan named after its borrower');
      assert.match(fmt.describeEvent(e), new RegExp(`^deleted Repayment #${repayment.id} \\(period 1\\) on Loan #${loan.id} \\(Person 0`));
      assert.equal(e.entity, 'repayment');
      assert.equal(e.op, 'delete');

      assert.equal(e.key, `${e.txId}:${Date.parse(e.occurredAt)}`, 'event key = txId:epochMs');
      const detail = await json(await get(`/api/audit?action=event&key=${e.key}`, tokenA));
      assert.equal(detail.status, 200);
      assert.equal(detail.body.rows.length, 4);
      assert.equal(detail.body.rows[0].id, e.primary.id, 'primary first');
      assert.equal(detail.body.event.primary.id, e.primary.id);
      assert.equal(detail.body.truncated, false);
      assert.ok(detail.body.rows.some((r) => fmt.isSideEffectRow(r) && r.tableName === 'Repayment'));
    });

    await t.test('baseline snapshot is one event of N records', async () => {
      const { body } = await json(await get('/api/audit?source=system&pageSize=100', tokenA));
      const snaps = body.events.filter((e) => e.primary.operation === 'SNAPSHOT');
      assert.equal(snaps.length, 1);
      assert.equal(snaps[0].rowCount, baselineCount);
      assert.equal(fmt.describeEvent(snaps[0]), `Baseline snapshot at go-live: ${baselineCount} records`);
      assert.ok(body.summary.historyStart, 'history start reported');
    });

    await t.test('one request with two transactions stays two events', async () => {
      const { body } = await json(await get(`/api/audit?q=${sharedRequest}`, tokenA));
      assert.equal(body.events.length, 2);
      assert.notEqual(body.events[0].txId, body.events[1].txId);
      assert.notEqual(body.events[0].key, body.events[1].key);
    });

    await t.test('filters: entity, operation, actor (person / system / database), source, q, dates', async () => {
      const count = async (qs) => (await json(await get(`/api/audit?pageSize=100&${qs}`, tokenA))).body;
      const repay = await count('entity=repayment');
      assert.deepEqual(repay.events.map((e) => e.primary.action).sort(), ['repayment.create', 'repayment.delete']);
      const deletes = await count('operation=delete');
      assert.ok(deletes.events.every((e) => e.op === 'delete'));
      assert.ok(deletes.events.some((e) => e.primary.action === 'repayment.delete'));
      const byPat = await count(`kind=everything&actor=${patA.id}`);
      assert.deepEqual(byPat.events.map((e) => e.primary.action).sort(), ['auth.partner-login', 'contribution.update', 'repayment.create', 'repayment.delete']);
      const db = await count('actor=database');
      assert.ok(db.events.length >= 1 && db.events.every((e) => e.primary.source === 'db'));
      assert.ok(db.events.some((e) => e.primary.recordId === people[3].id && e.primary.operation === 'UPDATE'));
      assert.equal((await count('source=db')).meta.totalCount, db.meta.totalCount);
      const sys = await count('actor=system');
      assert.ok(sys.events.every((e) => e.primary.source === 'system'));
      const auth = await count('kind=signins');
      assert.deepEqual(auth.events.map((e) => e.primary.action), ['auth.partner-login']);
      const byId = await count(`q=%23${repayment.id}`);
      assert.ok(byId.events.some((e) => e.primary.action === 'repayment.create'));
      assert.ok(byId.events.some((e) => e.primary.action === 'repayment.delete'));
      const byName = await count(`q=${encodeURIComponent(`Person 3 ${tag}`)}`);
      assert.ok(byName.events.length >= 1);
      const today = localDay(new Date());
      const tomorrow = localDay(new Date(Date.now() + 86_400_000));
      assert.equal((await count(`kind=everything&from=${today}&to=${today}`)).meta.totalCount, expected.length);
      assert.equal((await count(`kind=everything&from=${tomorrow}`)).meta.totalCount, 0);
      const asc = await count('kind=everything&order=asc');
      assert.deepEqual(asc.events.map((e) => e.key), [...expected].reverse().map((e) => e.key), 'oldest first');
      const combined = await count(`entity=member&operation=edit&actor=${ownerA.id}`);
      assert.equal(combined.meta.totalCount, 3, 'three member.update events by owner A');
    });

    await t.test('partner login of the org sees the same log; owner B sees only its own', async () => {
      const a = await json(await get('/api/audit?pageSize=100', tokenA));
      const p = await json(await get('/api/audit?pageSize=100', tokenPat));
      assert.equal(p.status, 200);
      assert.deepEqual(p.body.events.map((e) => e.key), a.body.events.map((e) => e.key));
      const b = await json(await get('/api/audit?kind=everything&pageSize=100', tokenB));
      assert.ok(b.body.events.length >= 2);
      for (const e of b.body.events) assert.ok(bTx.has(e.key), 'B sees only B');
      // A cannot open B's event or record.
      const bEvent = [...bTx][0];
      assert.equal((await get(`/api/audit?action=event&key=${bEvent}`, tokenA)).status, 404);
      const bRecord = await json(await get(`/api/audit?action=record&table=GlobalMember&recordId=${personB.id}`, tokenA));
      assert.equal(bRecord.status, 200);
      assert.equal(bRecord.body.rows.length, 0);
      assert.equal(bRecord.body.events.length, 0);
      const actorsA = (await json(await get('/api/audit?action=actors', tokenA))).body.actors;
      assert.deepEqual(actorsA.map((x) => x.id).sort(), [ownerA.id, patA.id].sort());
      assert.equal(actorsA.find((x) => x.id === patA.id).partner, true);
    });

    await t.test('record history: loan with its repayments and their transactions; deleted repayment; member', async () => {
      const loanHistory = (await json(await get(`/api/audit?action=record&table=Loan&recordId=${loan.id}`, tokenA))).body;
      assert.deepEqual(loanHistory.rows.map((r) => r.operation), ['INSERT', 'SNAPSHOT', 'UPDATE', 'UPDATE']);
      const childKeys = loanHistory.childRows.map((r) => `${r.tableName} ${r.operation}`);
      assert.ok(childKeys.includes('Repayment INSERT') && childKeys.includes('Repayment DELETE') && childKeys.includes('Repayment UPDATE'));
      assert.ok(loanHistory.childRows.some((r) => r.tableName === 'Transaction' && r.recordId === repayment.transactionId && r.operation === 'DELETE'), "repayment's transaction");
      assert.ok(loanHistory.childRows.some((r) => r.tableName === 'Transaction' && r.recordId === loanTx.id), "the loan's own transaction");
      assert.equal(loanHistory.deleted, false);
      assert.equal(loanHistory.events[0].primary.action, 'repayment.delete', 'newest first');
      assert.equal(loanHistory.events[0].primary.tableName, 'Repayment');

      const repHistory = (await json(await get(`/api/audit?action=record&table=Repayment&recordId=${repayment.id}`, tokenA))).body;
      assert.equal(repHistory.deleted, true);
      assert.equal(repHistory.lastKnown.amount, 1100);
      assert.ok(repHistory.childRows.some((r) => r.tableName === 'Transaction'));

      const personHistory = (await json(await get(`/api/audit?action=record&table=GlobalMember&recordId=${people[0].id}`, tokenA))).body;
      assert.ok(personHistory.childRows.some((r) => r.tableName === 'Loan' && r.recordId === loan.id), 'loans by borrowerId');
    });

    await t.test('record history: baseline collapsed to one entry, paging by events, scope, related children', async () => {
      const rec = async (qs, token = tokenA) => {
        const res = await json(await get(`/api/audit?action=record&${qs}`, token));
        assert.equal(res.status, 200, qs);
        return res.body;
      };
      const foreignSnapshots = (h) =>
        [...h.rows, ...h.childRows, ...h.events.map((e) => e.primary)].filter((r) => r.operation === 'SNAPSHOT' && !(r.tableName === h.table && r.recordId === h.recordId));

      // ---- chit fund: members, contributions (one deleted) and their transactions.
      const fundAll = await rec(`table=ChitFund&recordId=${fund.id}&pageSize=100`);
      const bases = fundAll.events.filter((e) => e.primary.operation === 'SNAPSHOT');
      assert.equal(bases.length, 1, 'one baseline entry');
      const base = bases[0];
      assert.equal(base.recordSnapshot, true);
      assert.deepEqual([base.primary.tableName, base.primary.recordId, base.primary.newData.name], ['ChitFund', fund.id, fund.name], "the fund's own snapshot, with its data");
      assert.equal(base.rowCount, 10, 'fund + 3 chit members + 3 contributions + 3 transactions');
      assert.deepEqual(Object.fromEntries(base.children.map((c) => [c.tableName, c.count])), { Member: 3, Contribution: 3, Transaction: 3 });
      assert.equal(fmt.describeEvent(base), `Baseline at go-live: Chit fund #${fund.id} (Fund ${tag}) and 9 related records`);
      assert.deepEqual(foreignSnapshots(fundAll), [], 'no snapshot rows of children in the payload');
      assert.deepEqual(fundAll.events.slice(0, 4).map((e) => e.primary.action), ['chitfund.member.add', 'contribution.delete', 'contribution.update', 'chitfund.update'], 'newest first');
      // 10 fixture writes before go-live (fund, 3 members, 3 transactions, 3 contributions) + baseline + 4 changes.
      assert.equal(fundAll.meta.totalCount, 15);
      assert.deepEqual(fundAll.summary.counts, { related: 15, record: 3 });
      assert.ok(fundAll.summary.historyStart, 'history start');
      const del = fundAll.events.find((e) => e.primary.action === 'contribution.delete');
      assert.deepEqual([del.primary.tableName, del.primary.operation, del.primary.recordId, del.primary.reason], ['Contribution', 'DELETE', contributions[1].id, `wrong member ${tag}`]);
      assert.ok(fundAll.childRows.some((r) => r.tableName === 'Transaction' && r.recordId === contributions[1].transactionId && r.operation === 'DELETE'), "the deleted contribution's transaction");
      assert.ok(fundAll.childRows.some((r) => r.tableName === 'Member' && r.recordId === addedMember.id && r.operation === 'INSERT'), 'member added');

      // scope=record: only events that touched the fund row itself.
      const fundOwn = await rec(`table=ChitFund&recordId=${fund.id}&pageSize=100&scope=record`);
      assert.equal(fundOwn.scope, 'record');
      assert.deepEqual(fundOwn.events.map((e) => [e.primary.tableName, e.primary.operation]), [['ChitFund', 'UPDATE'], ['ChitFund', 'SNAPSHOT'], ['ChitFund', 'INSERT']]);
      assert.equal(fundOwn.meta.totalCount, 3);

      // paging by events: pages of 4 cover the same events in the same order, without overlap.
      const paged = [];
      for (let page = 1; page <= 5; page++) {
        const body = await rec(`table=ChitFund&recordId=${fund.id}&pageSize=4&page=${page}`);
        assert.equal(body.meta.totalCount, 15);
        assert.equal(body.meta.totalPages, 4);
        assert.ok(body.events.length <= 4);
        paged.push(...body.events);
        assert.equal(body.meta.hasNext, page < 4);
        if (!body.meta.hasNext) break;
      }
      assert.deepEqual(paged.map((e) => e.key), fundAll.events.map((e) => e.key));
      assert.deepEqual((await rec(`table=ChitFund&recordId=${fund.id}&pageSize=4&page=9`)).events, [], 'past the end: empty page');
      const firstPage = await rec(`table=ChitFund&recordId=${fund.id}&pageSize=4`);
      const pageKeys = new Set(firstPage.events.map((e) => e.key));
      assert.ok(firstPage.childRows.every((r) => pageKeys.has(fmt.eventKeyOf(r))), "childRows only for the page's events");

      // ---- a deleted contribution: still readable, its baseline and its delete.
      const gone = await rec(`table=Contribution&recordId=${contributions[1].id}&pageSize=100`);
      assert.equal(gone.deleted, true);
      assert.equal(gone.lastKnown.amount, 3000);
      assert.equal(gone.events[0].primary.reason, `wrong member ${tag}`);
      assert.equal(gone.events.filter((e) => e.recordSnapshot).length, 1);

      // ---- loan: repayments and transactions; baseline = loan + its transaction.
      const loanAll = await rec(`table=Loan&recordId=${loan.id}&pageSize=100`);
      assert.deepEqual(loanAll.summary.counts, { related: 5, record: 4 }, 'loan insert, its transaction insert, baseline, repayment create + delete');
      const loanBase = loanAll.events.find((e) => e.primary.operation === 'SNAPSHOT');
      assert.equal(loanBase.recordSnapshot, true);
      assert.equal(loanBase.rowCount, 2);
      assert.deepEqual(foreignSnapshots(loanAll), []);
      assert.deepEqual(loanAll.events.slice(0, 2).map((e) => e.primary.action), ['repayment.delete', 'repayment.create']);
      const loanOwn = await rec(`table=Loan&recordId=${loan.id}&pageSize=100&scope=record`);
      assert.ok(loanOwn.events.some((e) => e.primary.action === 'repayment.delete'), 'repayment delete edited the loan row too');
      assert.ok(!loanOwn.events.some((e) => e.primary.tableName === 'Transaction' && e.primary.recordId === loanTx.id), "the loan's own transaction is related, not the record");

      // ---- member: chit memberships and loans.
      const personAll = await rec(`table=GlobalMember&recordId=${people[0].id}&pageSize=100`);
      const personActions = personAll.events.map((e) => e.primary.action);
      assert.ok(personActions.includes('chitfund.member.add') && personActions.includes('repayment.create') && personActions.includes('repayment.delete'));
      assert.deepEqual(personAll.summary.counts, { related: 6, record: 2 }, 'person insert, loan insert, baseline, repayment create + delete, membership');
      const personDelete = personAll.events.find((e) => e.primary.action === 'repayment.delete');
      assert.deepEqual([personDelete.primary.tableName, personDelete.primary.operation, personDelete.primary.reason], ['Repayment', 'DELETE', `duplicate ${tag}`], "a member's repayment headlines its event");
      const personBase = personAll.events.find((e) => e.primary.operation === 'SNAPSHOT');
      assert.deepEqual([personBase.recordSnapshot, personBase.rowCount, personBase.primary.tableName], [true, 2, 'GlobalMember']);
      const chitPerson = await rec(`table=GlobalMember&recordId=${people[1].id}&pageSize=100`);
      const contribEdit = chitPerson.events.find((e) => e.primary.action === 'contribution.update');
      assert.deepEqual([contribEdit.primary.tableName, contribEdit.primary.recordId], ['Contribution', contributions[0].id], "a member's contribution (through the chit membership)");
      assert.equal(chitPerson.events.filter((e) => e.primary.operation === 'SNAPSHOT').length, 1);
      const personOwn = await rec(`table=GlobalMember&recordId=${people[0].id}&pageSize=100&scope=record`);
      assert.deepEqual(personOwn.events.map((e) => e.primary.operation), ['SNAPSHOT', 'INSERT']);

      // ---- owner scoping: owner B sees nothing of A's fund.
      const asB = await rec(`table=ChitFund&recordId=${fund.id}`, tokenB);
      assert.deepEqual([asB.events.length, asB.meta.totalCount, asB.rows.length, asB.summary.counts.related], [0, 0, 0, 0]);
    });

    await t.test('export: xlsx with the same filters, and an export.audit event', async () => {
      const before = (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id;
      const res = await get('/api/audit?action=export&entity=repayment&page=3&pageSize=1', tokenPat);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /spreadsheetml/);
      assert.match(res.headers.get('content-disposition'), /attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.xlsx"/);
      const wb = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets['Audit log']);
      assert.equal(rows.length, 2, 'every matching event, not one page');
      assert.ok(rows.some((r) => r.Reason === `duplicate ${tag}` && /^deleted Repayment/.test(r.What)));
      assert.equal(rows[0].Role, 'partner');
      const logged = await prisma.auditLog.findMany({ where: { id: { gt: before } } });
      assert.equal(logged.length, 1);
      assert.equal(logged[0].action, 'export.audit');
      assert.equal(logged[0].operation, 'EVENT');
      assert.equal(logged[0].actorUserId, patA.id);
      assert.equal(logged[0].dataOwnerId, ownerA.id);
      assert.equal(logged[0].newData.count, 2);
      assert.deepEqual(logged[0].newData.filters, { kind: 'changes', entity: 'repayment' });

      // The export honours kind like any other filter.
      const signins = await get('/api/audit?action=export&kind=signins', tokenA);
      assert.equal(signins.status, 200);
      const wb2 = XLSX.read(Buffer.from(await signins.arrayBuffer()), { type: 'buffer' });
      const rows2 = XLSX.utils.sheet_to_json(wb2.Sheets['Audit log']);
      assert.deepEqual(rows2.map((r) => r.Action), ['auth.partner-login']);
      const about = XLSX.utils.sheet_to_json(wb2.Sheets.About);
      assert.ok(about.some((r) => r.Item === 'Filter: kind' && r.Value === 'signins'));
    });

    await t.test('events are keyed by txId + occurredAt: a txId repeated after a restore stays two events', async () => {
      // Rows inserted directly (AuditLog allows INSERT), for a separate org so A's counts stay put.
      const ownerC = await prisma.user.create({ data: { name: `Owner C ${tag}`, email: `owner-c-${tag}@test.invalid`, password: 'x', role: 'admin' } });
      const tokenC = sign({ id: ownerC.id, actorId: ownerC.id, partnerId: null, email: ownerC.email, role: 'admin' });
      const txId = 987654321n + BigInt(ownerC.id);
      const t1 = new Date('2026-01-01T10:00:00.250Z');
      const t2 = new Date('2026-06-01T10:00:00.750Z');
      const fake = 900000 + ownerC.id;
      const add = (at, action, table, op, data) => prisma.$executeRaw`INSERT INTO "AuditLog"
          ("occurredAt","txId","source","action","actorUserId","actorName","dataOwnerId","tableName","recordId","operation","newData","changedFields")
        VALUES (${at}, ${txId}, 'app', ${action}, ${ownerC.id}, ${ownerC.name}, ${ownerC.id}, ${table}, ${data.id}, ${op}, ${JSON.stringify(data)}::jsonb, '{}')`;
      await add(t1, 'member.create', 'GlobalMember', 'INSERT', { id: fake, name: `Old person ${tag}`, createdById: ownerC.id });
      await add(t1, 'member.create', 'Transaction', 'INSERT', { id: fake, amount: 5, createdById: ownerC.id });
      await add(t2, 'member.update', 'GlobalMember', 'INSERT', { id: fake, name: `New person ${tag}`, createdById: ownerC.id });
      const k1 = `${txId}:${t1.getTime()}`;
      const k2 = `${txId}:${t2.getTime()}`;

      const listC = (await json(await get('/api/audit?kind=everything&pageSize=100', tokenC))).body;
      const shared = listC.events.filter((e) => e.txId === String(txId));
      assert.deepEqual(shared.map((e) => e.key), [k2, k1], 'two events, newest first');
      assert.deepEqual(shared.map((e) => [e.rowCount, e.children.length]), [[1, 0], [2, 1]], 'rows and children counted per event');
      assert.equal(shared[1].primary.tableName, 'GlobalMember');

      const e1 = await json(await get(`/api/audit?action=event&key=${k1}`, tokenC));
      assert.equal(e1.status, 200);
      assert.deepEqual(e1.body.rows.map((r) => r.tableName), ['GlobalMember', 'Transaction']);
      assert.equal(e1.body.event.key, k1);
      const e2 = await json(await get(`/api/audit?action=event&key=${k2}`, tokenC));
      assert.deepEqual([e2.body.rows.length, e2.body.rows[0].action, e2.body.event.rowCount], [1, 'member.update', 1]);
      assert.equal((await get(`/api/audit?action=event&key=${txId}:${t1.getTime() + 1}`, tokenC)).status, 404, 'right txId, wrong time');
      assert.equal((await get(`/api/audit?action=event&key=${k1}`, tokenA)).status, 404, 'other org');

      const hist = (await json(await get(`/api/audit?action=record&table=GlobalMember&recordId=${fake}&pageSize=100`, tokenC))).body;
      assert.deepEqual(hist.events.map((e) => e.key), [k2, k1], 'record history keeps them apart');
      assert.deepEqual(hist.summary.counts, { related: 2, record: 2 });
    });

    await t.test('bad parameters → 400, no token → 401', async () => {
      for (const qs of ['action=nope', 'entity=foo', 'operation=x', 'source=web', 'actor=abc', 'from=2026-13-01', 'to=2026-02-30', 'order=up', 'sort=amount',
        'action=event', 'action=event&key=abc', 'action=event&key=1;drop', 'action=event&key=123', 'action=event&txId=123', 'action=event&key=1:abc', 'action=record&table=Foo&recordId=1', 'action=record&table=Loan&recordId=0',
        'action=record&table=Loan&recordId=abc', 'action=record&table=Loan&recordId=1&scope=foo', 'kind=foo', 'action=export&kind=nope', 'action=export&entity=foo']) {
        const res = await get(`/api/audit?${qs}`, tokenA);
        assert.equal(res.status, 400, qs);
        assert.ok((await res.json()).error, qs);
      }
      assert.equal((await get('/api/audit?action=event&key=999999999999:1765530000000', tokenA)).status, 404);
      assert.equal((await get('/api/audit')).status, 401);
    });

    await prisma.$disconnect();
  });
}
