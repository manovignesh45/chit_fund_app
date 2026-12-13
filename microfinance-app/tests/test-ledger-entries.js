// Run with: node tests/test-ledger-entries.js. No database connection or writes.
// Read side of ledger corrections: lib/ledgerEntries.ts (signed amounts, labels, the "hide
// reversed pairs" filter), its use in lib/transactionWhereBuilder.ts and lib/transactionFilterUtils.ts.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');

// lib/transactionWhereBuilder.ts imports the Prisma client; stub it (only the member lookups use it).
const prismaPath = require.resolve('../lib/prisma');
const stub = new Module(prismaPath);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { default: { globalMember: { findUnique: async () => ({ id: 4, name: 'Ravi K' }) } } };
require.cache[prismaPath] = stub;

const le = require('../lib/ledgerEntries');
const { buildTransactionWhereClause } = require('../lib/transactionWhereBuilder');
const { buildTransactionFilterParams, buildTransactionFilterObject } = require('../lib/transactionFilterUtils');

test('summaryAmount: corrections keep their sign, other rows keep the old absolute value', () => {
  assert.equal(le.summaryAmount({ amount: 30000 }), 30000);
  assert.equal(le.summaryAmount({ amount: -500 }), 500, 'older rows: absolute value, as before');
  assert.equal(le.summaryAmount({ amount: -30000, entryKind: 'REVERSAL', reversesId: 12 }), -30000);
  assert.equal(le.summaryAmount({ amount: -30000, reversesId: 12 }), -30000, 'a reversesId alone marks a reversal');
  assert.equal(le.summaryAmount({ amount: -5000, entryKind: 'ADJUSTMENT' }), -5000);
  assert.equal(le.summaryAmount({ amount: 10000, entryKind: 'TOPUP' }), 10000);
  assert.equal(le.summaryAmount({ amount: null }), 0);
  assert.equal(le.summaryAmount({ amount: Number.NaN, entryKind: 'ADJUSTMENT' }), 0);
  // A pair nets to zero in a per-type total.
  const rows = [{ amount: 30000 }, { amount: -30000, entryKind: 'REVERSAL', reversesId: 1 }, { amount: 2000 }];
  assert.equal(rows.reduce((s, r) => s + le.summaryAmount(r), 0), 2000);
});

test('labels and kinds', () => {
  assert.equal(le.entryKindLabel('REVERSAL'), 'Reversal');
  assert.equal(le.entryKindLabel('ADJUSTMENT'), 'Adjustment');
  assert.equal(le.entryKindLabel('TOPUP'), 'Top-up');
  assert.equal(le.entryKindLabel(null), null);
  assert.equal(le.entryKindLabel('toString'), null, 'no prototype keys');
  assert.equal(le.isCorrectionEntry({ entryKind: null, reversesId: null }), false);
  assert.equal(le.isCorrectionEntry({ entryKind: 'TOPUP' }), true);
  assert.equal(le.ledgerTypeLabel('LOAN_DISBURSEMENT'), 'Loan disbursement');
  assert.equal(le.ledgerTypeLabel('CHIT_CONTRIBUTION'), 'Chit contribution');
  assert.equal(le.ledgerTypeLabel(''), 'Entry');
  assert.equal(le.parseHideReversed('1'), true);
  assert.equal(le.parseHideReversed('true'), true);
  assert.equal(le.parseHideReversed('0'), false);
  assert.equal(le.parseHideReversed(null), false);
});

test('hideReversed leaves out both entries of a pair, ANDed with the other filters', async () => {
  const plain = await buildTransactionWhereClause(7, {});
  assert.deepEqual(plain, { createdById: 7 }, 'default: pairs shown (decision D2)');

  const hidden = await buildTransactionWhereClause(7, { hideReversed: true });
  assert.deepEqual(hidden.AND, [{ reversesId: null, reversedBy: { is: null } }]);

  // Together with search and a partner filter (both use OR / AND): nothing is overwritten.
  const both = await buildTransactionWhereClause(7, { hideReversed: true, q: 'ravi', partner: 'Kumar' });
  assert.equal(both.AND.length, 2);
  assert.ok(both.AND[0].OR, 'search clause kept');
  assert.deepEqual(both.AND[1], le.withoutReversedPairs());
  assert.ok(Array.isArray(both.OR), 'partner OR kept');
});

test('loan entity filter includes entries linked by Transaction.loanId', async () => {
  const all = await buildTransactionWhereClause(7, { advType: 'loan', advEntity: '57' });
  assert.deepEqual(all.OR, [{ loan: { id: 57 } }, { repayment: { loanId: 57 } }, { loanId: 57 }]);
  assert.deepEqual(all.type, { in: ['LOAN_DISBURSEMENT', 'LOAN_REPAYMENT', 'DOCUMENT_CHARGE'] });
  const disb = await buildTransactionWhereClause(7, { advType: 'loan', advEntity: '57', advSubType: 'disbursement' });
  assert.deepEqual(disb.OR, [{ loan: { id: 57 } }, { loanId: 57 }]);
  assert.deepEqual(disb.type, { in: ['LOAN_DISBURSEMENT'] });
});

test('export and email filters carry hideReversed', () => {
  assert.equal(buildTransactionFilterParams({ hideReversed: true }).get('hideReversed'), '1');
  assert.equal(buildTransactionFilterParams({}).has('hideReversed'), false);
  assert.equal(buildTransactionFilterObject({ hideReversed: true }).hideReversed, true);
  assert.equal('hideReversed' in buildTransactionFilterObject({}), false);
});
