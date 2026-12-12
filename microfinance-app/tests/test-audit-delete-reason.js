// node tests/test-audit-delete-reason.js --integration   (AUDIT_TEST_DB=<throwaway db>)
// Required delete reasons (plan: ~/.claude/plans/audit-log-plan.md §3.5, Phase 6a). Deleting a money
// record (loan, repayment, contribution, auction, chit fund, chit fund member (delete and remove),
// member, partner, user) must carry a reason of at least 5 characters, as `?reason=` or the
// URI-encoded `x-audit-reason` header. For each of the 10 deletes the real route handler is called:
//   - without a reason, with a blank one and with a too-short one: HTTP 400 with the message, the
//     record and the ledger are unchanged, and no AuditLog row is written;
//   - with a reason: success, and every AuditLog row of the call carries exactly that reason.
// A non-ASCII reason sent percent-encoded in the header round-trips unchanged.
// Also: delete-auction recalculates running balances only AFTER its transaction has committed
// (as delete-contribution does), and the balances come out the same as a full replay.
// Integration only. It exclusively targets the disposable local PostgreSQL instance below and
// builds fixtures with the raw client, so tests/run-audit-suite.sh runs it after
// test-audit-no-db-source.js. It never uses the application DATABASE_URL.
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-audit-delete-reason: integration only, run with --integration (skipped)');
  process.exit(0);
}
const DB_NAME = process.env.AUDIT_TEST_DB || 'chit_recovery';
Object.assign(process.env, {
  DATABASE_URL: `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`,
  JWT_SECRET: 'audit-delete-reason-test-secret',
  TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' }),
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_SECURE: 'false', SMTP_USER: 'x', SMTP_PASS: 'x',
  SMTP_FROM: 'test@example.invalid', DEFAULT_EMAIL_RECIPIENTS: 'test@example.invalid',
  AUTO_MONTHLY_EMAIL_ENABLED: 'false', AUTO_WEEKLY_EMAIL_ENABLED: 'false', EMAIL_RECOVERY_ENABLED: 'false',
  AUTO_MONTHLY_DB_BACKUP_ENABLED: 'false', START_BACKUP_DB: 'false',
});
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { randomUUID } = require('node:crypto');
const Module = require('node:module');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');

const prisma = require('../lib/prisma').default;
const { clearActorNameCache } = require('../lib/audit/context');
const { DELETE_REASON_REQUIRED_MESSAGE } = require('../lib/audit/reason');

// Observe the post-delete balance replay: when it starts, a separate connection (the shared
// client) must already see the deletion, i.e. the delete transaction has committed.
const replayProbe = { auctionId: null, seen: [] };
function loadRoutes() {
  const originalLoad = Module._load;
  try {
    Module._load = function (request, parent, isMain) {
      const loaded = originalLoad.call(this, request, parent, isMain);
      if (request.endsWith('/lib/balanceCalculator')) {
        return {
          ...loaded,
          recalculateBalancesAfterDeletion: async (...args) => {
            if (replayProbe.auctionId !== null) {
              replayProbe.seen.push(await prisma.auction.count({ where: { id: replayProbe.auctionId } }));
            }
            return loaded.recalculateBalancesAfterDeletion(...args);
          },
        };
      }
      return loaded;
    };
    return {
      loans: require('../app/api/loans/consolidated/route'),
      chits: require('../app/api/chit-funds/consolidated/route'),
      members: require('../app/api/members/consolidated/route'),
      partner: require('../app/api/partners/[id]/route'),
      user: require('../app/api/user/route'),
      recalculate: require('../app/api/recalculate-balances/route'),
    };
  } finally { Module._load = originalLoad; }
}
const routes = loadRoutes();

after(() => prisma.$disconnect());

const tag = randomUUID().slice(0, 8);
const sign = (payload) => jwt.sign({ email: 'x@test.invalid', role: 'admin', ...payload }, process.env.JWT_SECRET, { expiresIn: '1h' });
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
};
const maxAuditId = async () => (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;

async function setupOrg(label) {
  const owner = await prisma.user.create({ data: { name: `Reason owner ${label} ${tag}`, email: `reason-${label}-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
  const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
  clearActorNameCache();
  const token = sign({ id: owner.id });
  const req = (path, { method = 'GET', body, headers = {} } = {}) => new NextRequest(`http://localhost${path}`, {
    method,
    headers: { cookie: `auth_token=${token}`, 'x-active-partner': 'Me', 'user-agent': 'AuditReasonTest/1.0', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  /** Runs one route call; returns status, JSON body and the AuditLog rows it wrote. */
  const call = async (fn) => {
    const mark = await maxAuditId();
    const res = await quiet(fn);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    const rows = await prisma.auditLog.findMany({ where: { id: { gt: mark } }, orderBy: { id: 'asc' } });
    return { status: res.status, json, rows };
  };
  /** The owner's ledger, for "nothing changed" checks. */
  const ledger = () => prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: { id: 'asc' }, select: { id: true, amount: true, totalBalance: true, partnerBalance: true } });
  return { owner, me, req, call, ledger };
}

const withReason = (path, reason) => `${path}${path.includes('?') ? '&' : '?'}reason=${encodeURIComponent(reason)}`;

/**
 * One delete, three ways: refused without a reason, with a blank one (header) and with a 4-character
 * one (query), each with no audit row and no data change; then accepted with a reason that every
 * audit row of the call carries.
 */
async function checkDelete(org, { label, action, path, run, exists, reason, viaHeader = false, extraState = async () => null }) {
  const stateBefore = { exists: await exists(), ledger: await org.ledger(), extra: await extraState() };
  assert.equal(stateBefore.exists, true, `${label}: fixture exists`);

  const refusals = [
    ['no reason', path, {}],
    ['blank header reason', path, { 'x-audit-reason': encodeURIComponent('    ') }],
    ['4-character reason', withReason(path, '  abcd  '), {}],
  ];
  for (const [how, url, headers] of refusals) {
    const refused = await org.call(() => run(url, headers));
    assert.equal(refused.status, 400, `${label} (${how}): HTTP 400, got ${refused.status} ${JSON.stringify(refused.json)}`);
    assert.deepEqual(refused.json, { error: DELETE_REASON_REQUIRED_MESSAGE }, `${label} (${how}): message`);
    assert.deepEqual(refused.rows.map(r => `${r.source} ${r.action} ${r.tableName} ${r.operation}`), [], `${label} (${how}): no audit row`);
    assert.equal(await exists(), true, `${label} (${how}): record kept`);
    assert.deepEqual(await org.ledger(), stateBefore.ledger, `${label} (${how}): ledger unchanged`);
    assert.deepEqual(await extraState(), stateBefore.extra, `${label} (${how}): related data unchanged`);
  }

  const accepted = await org.call(() => (viaHeader
    ? run(path, { 'x-audit-reason': encodeURIComponent(reason) })
    : run(withReason(path, reason), {})));
  assert.ok(accepted.status >= 200 && accepted.status < 300, `${label}: accepted, got ${accepted.status} ${JSON.stringify(accepted.json)}`);
  assert.equal(await exists(), false, `${label}: record deleted`);
  const appRows = accepted.rows.filter(r => r.source === 'app');
  assert.ok(appRows.length > 0, `${label}: audit rows written`);
  assert.deepEqual(accepted.rows.filter(r => r.source === 'db').map(r => `${r.tableName} ${r.operation}`), [], `${label}: no unattributed rows`);
  for (const r of appRows) {
    assert.equal(r.action, action, `${label}: action`);
    assert.equal(r.reason, reason, `${label}: reason on ${r.tableName} ${r.operation}`);
  }
  return accepted;
}

test('the 10 money-record deletes require a reason (400, nothing written) and store it', async (t) => {
  const org = await setupOrg('main');
  const { owner, me, req, call } = org;
  const loansDelete = (url, headers, body) => routes.loans.DELETE(req(url, { method: 'DELETE', body: body ?? {}, headers }));
  const chitsDelete = (url, headers, body) => routes.chits.DELETE(req(url, { method: 'DELETE', body: body ?? {}, headers }));

  const disbursementDate = new Date();
  disbursementDate.setMonth(disbursementDate.getMonth() - 2);
  disbursementDate.setDate(1);
  const createLoan = async () => {
    const created = await call(() => routes.loans.POST(req('/api/loans/consolidated?action=create', { method: 'POST', body: {
      borrowerName: `Borrower ${randomUUID().slice(0, 6)}`, contact: '9000000001', amount: 10000, interestRate: 500,
      loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 2500, duration: 6, disbursementDate: disbursementDate.toISOString(),
    } })));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return created.json;
  };

  await t.test('loan.delete', async () => {
    const loan = await createLoan();
    await checkDelete(org, {
      label: 'loan.delete', action: 'loan.delete', reason: 'Entered for the wrong borrower',
      path: `/api/loans/consolidated?action=delete&id=${loan.id}`,
      run: (url, headers) => loansDelete(url, headers),
      exists: async () => (await prisma.loan.count({ where: { id: loan.id } })) === 1,
    });
  });

  await t.test('repayment.delete', async () => {
    const loan = await createLoan();
    const added = await call(() => routes.loans.POST(req(`/api/loans/consolidated?action=add-repayment&id=${loan.id}`, { method: 'POST',
      body: { amount: 2500, paidDate: new Date().toISOString(), paymentType: 'REGULAR', scheduleId: 1, collected_by: me.id } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const repaymentId = added.json.loan.id;
    await checkDelete(org, {
      label: 'repayment.delete', action: 'repayment.delete', reason: 'Duplicate receipt',
      path: `/api/loans/consolidated?action=delete-repayment&id=${loan.id}`,
      run: (url, headers) => loansDelete(url, headers, { repaymentId }),
      exists: async () => (await prisma.repayment.count({ where: { id: repaymentId } })) === 1,
      extraState: async () => (await prisma.loan.findUnique({ where: { id: loan.id }, select: { remainingAmount: true } })).remainingAmount,
    });
    assert.equal((await prisma.loan.findUnique({ where: { id: loan.id } })).remainingAmount, 10000);
  });

  // A chit fund with three members for the chit deletes.
  const person = (name) => prisma.globalMember.create({ data: { name: `${name} ${tag}`, contact: '9000000002', createdById: owner.id } });
  const fund = await prisma.chitFund.create({ data: { name: `Reason Fund ${tag}`, totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3, startDate: new Date('2026-01-01'), createdById: owner.id } });
  const memberOf = async (fundId, name) => prisma.member.create({ data: { globalMemberId: (await person(name)).id, chitFundId: fundId, contribution: 10000 } });
  const payer = await memberOf(fund.id, 'Payer');
  const winner = await memberOf(fund.id, 'Winner');
  const chitUrl = (action, extra = '') => `/api/chit-funds/consolidated?action=${action}&id=${fund.id}${extra}`;

  await t.test('contribution.delete', async () => {
    const added = await call(() => routes.chits.POST(req(chitUrl('add-contribution'), { method: 'POST', body: { memberId: payer.id, month: 1, amount: 10000, paidDate: '2026-01-10' } })));
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const contributionId = added.json.id;
    await checkDelete(org, {
      label: 'contribution.delete', action: 'contribution.delete', reason: 'Paid by a different member',
      path: chitUrl('delete-contribution'),
      run: (url, headers) => chitsDelete(url, headers, { contributionId }),
      exists: async () => (await prisma.contribution.count({ where: { id: contributionId } })) === 1,
    });
  });

  await t.test('auction.delete', async () => {
    const added = await call(() => routes.chits.POST(req(chitUrl('add-auction'), { method: 'POST', body: { winnerId: winner.id, month: 1, amount: 27000, date: '2026-01-20' } })));
    assert.ok(added.status === 200 || added.status === 201, JSON.stringify(added.json));
    const auctionId = added.json.id;
    await checkDelete(org, {
      label: 'auction.delete', action: 'auction.delete', reason: 'Auction recorded in the wrong fund',
      path: chitUrl('delete-auction'),
      run: (url, headers) => chitsDelete(url, headers, { auctionId }),
      exists: async () => (await prisma.auction.count({ where: { id: auctionId } })) === 1,
    });
  });

  await t.test('chitfund.member.delete', async () => {
    const member = await memberOf(fund.id, 'Delete me');
    await checkDelete(org, {
      label: 'chitfund.member.delete', action: 'chitfund.member.delete', reason: 'Added by mistake',
      path: chitUrl('delete-member', `&memberId=${member.id}`),
      run: (url, headers) => chitsDelete(url, headers),
      exists: async () => (await prisma.member.count({ where: { id: member.id } })) === 1,
    });
  });

  await t.test('chitfund.member.remove', async () => {
    const member = await memberOf(fund.id, 'Remove me');
    await checkDelete(org, {
      label: 'chitfund.member.remove', action: 'chitfund.member.remove', reason: 'Left the group',
      path: chitUrl('remove-member', `&memberId=${member.id}`),
      run: (url, headers) => chitsDelete(url, headers),
      exists: async () => (await prisma.member.count({ where: { id: member.id } })) === 1,
    });
  });

  await t.test('chitfund.delete (cascade keeps the reason on every row)', async () => {
    const memberCount = () => prisma.member.count({ where: { chitFundId: fund.id } });
    const accepted = await checkDelete(org, {
      label: 'chitfund.delete', action: 'chitfund.delete', reason: 'Group never started',
      path: chitUrl('delete'),
      run: (url, headers) => chitsDelete(url, headers),
      exists: async () => (await prisma.chitFund.count({ where: { id: fund.id } })) === 1,
      extraState: memberCount,
    });
    assert.ok(accepted.rows.some(r => r.tableName === 'Member' && r.operation === 'DELETE'), 'members deleted with the fund');
  });

  await t.test('member.delete (non-ASCII reason via the URI-encoded header)', async () => {
    const gm = await person('Global');
    const reason = 'தவறான பதிவு — நகல் (duplicate)';
    await checkDelete(org, {
      label: 'member.delete', action: 'member.delete', reason, viaHeader: true,
      path: `/api/members/consolidated?action=delete&id=${gm.id}`,
      run: (url, headers) => routes.members.DELETE(req(url, { method: 'DELETE', body: {}, headers })),
      exists: async () => (await prisma.globalMember.count({ where: { id: gm.id } })) === 1,
    });
  });

  await t.test('partner.delete', async () => {
    const partner = await prisma.partner.create({ data: { name: `Closing ${tag}`, createdById: owner.id } });
    await checkDelete(org, {
      label: 'partner.delete', action: 'partner.delete', reason: 'Partnership ended',
      path: `/api/partners/${partner.id}`,
      run: (url, headers) => routes.partner.DELETE(req(url, { method: 'DELETE', headers }), { params: { id: String(partner.id) } }),
      exists: async () => (await prisma.partner.count({ where: { id: partner.id } })) === 1,
    });
  });

  await t.test('user.delete', async () => {
    const login = await prisma.user.create({ data: { name: `Old login ${tag}`, email: `old-login-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin', dataOwnerId: owner.id } });
    await checkDelete(org, {
      label: 'user.delete', action: 'user.delete', reason: 'Staff member left',
      path: '/api/user?action=delete-user',
      run: (url, headers) => routes.user.POST(req(url, { method: 'POST', body: { userId: login.id }, headers })),
      exists: async () => (await prisma.user.count({ where: { id: login.id } })) === 1,
    });
  });

  await t.test('edits and non-money deletes still need no reason', async () => {
    const loan = await createLoan();
    const edited = await call(() => routes.loans.PUT(req(`/api/loans/consolidated?action=update&id=${loan.id}`, { method: 'PUT', body: { purpose: 'Seeds' } })));
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    assert.ok(edited.rows.every(r => r.reason === null));
  });
});

test('delete-auction: balances are recalculated after the delete commits, and match a full replay', async () => {
  const org = await setupOrg('auction');
  const { owner, req, call, ledger } = org;
  const fund = await prisma.chitFund.create({ data: { name: `Replay Fund ${tag}`, totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3, startDate: new Date('2026-01-01'), createdById: owner.id } });
  const members = [];
  for (const name of ['A', 'B', 'C']) {
    const gm = await prisma.globalMember.create({ data: { name: `Replay ${name} ${tag}`, contact: '9000000003', createdById: owner.id } });
    members.push(await prisma.member.create({ data: { globalMemberId: gm.id, chitFundId: fund.id, contribution: 10000 } }));
  }
  const url = (action) => `/api/chit-funds/consolidated?action=${action}&id=${fund.id}`;
  const post = async (action, body) => {
    const res = await call(() => routes.chits.POST(req(url(action), { method: 'POST', body })));
    assert.ok(res.status === 200 || res.status === 201, `${action}: ${res.status} ${JSON.stringify(res.json)}`);
    return res.json;
  };

  // Ledger: contributions before and after the auction, so the replay has later entries to fix.
  for (const m of members) await post('add-contribution', { memberId: m.id, month: 1, amount: 10000, paidDate: '2026-01-10' });
  const auction = await post('add-auction', { winnerId: members[0].id, month: 1, amount: 27000, date: '2026-01-20' });
  for (const m of members) await post('add-contribution', { memberId: m.id, month: 2, amount: 10000, paidDate: '2026-02-10' });
  const before = await ledger();
  const payout = await prisma.transaction.findFirst({ where: { createdById: owner.id, type: 'AUCTION_PAYOUT' } });
  assert.ok(payout, 'the auction has a payout entry');
  assert.equal(before.at(-1).totalBalance, 60000 - payout.amount, 'before: running balance includes the payout');

  replayProbe.auctionId = auction.id;
  replayProbe.seen = [];
  let res;
  try {
    res = await call(() => routes.chits.DELETE(req(url('delete-auction'), { method: 'DELETE', body: { auctionId: auction.id }, headers: { 'x-audit-reason': encodeURIComponent('Wrong winner recorded') } })));
  } finally { replayProbe.auctionId = null; }
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(replayProbe.seen, [0], 'the replay ran once, after the delete was committed (visible to another connection)');
  assert.equal(await prisma.auction.count({ where: { id: auction.id } }), 0);
  assert.equal(await prisma.transaction.count({ where: { id: payout.id } }), 0);

  // Running balances: every later entry no longer counts the payout.
  const afterDelete = await ledger();
  assert.equal(afterDelete.length, before.length - 1);
  let running = 0;
  const ordered = await prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], select: { id: true, amount: true, totalBalance: true, partnerBalance: true } });
  for (const entry of ordered) {
    running += entry.amount;
    assert.equal(entry.totalBalance, running, `entry ${entry.id}: running total`);
    assert.equal(entry.partnerBalance, running, `entry ${entry.id}: partner running total`);
  }
  assert.equal(running, 60000);
  for (const entry of afterDelete) {
    const old = before.find(b => b.id === entry.id);
    const delta = old.totalBalance - entry.totalBalance;
    assert.ok(delta === 0 || delta === -payout.amount, `entry ${entry.id}: only the payout is taken out`);
  }

  // A full replay of the ledger changes nothing: the post-commit replay left the same balances.
  const replay = await call(() => routes.recalculate.POST(req('/api/recalculate-balances', { method: 'POST' })));
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.deepEqual(await ledger(), afterDelete);
});
