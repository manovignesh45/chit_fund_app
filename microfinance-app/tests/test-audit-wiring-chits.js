// node tests/test-audit-wiring-chits.js --integration
// Audit wiring of the chit fund write paths (plan: ~/.claude/plans/audit-log-plan.md, Phase 2):
// app/api/chit-funds/consolidated (every write action), chit-funds/[id]/auction-bookings, and the
// chit fund export routes. Each real route handler is called with a signed auth cookie, once as
// the primary admin and once as a partner login acting on the admin's data, and every AuditLog row
// the call produced must carry source='app', the action name, the real actor, the data owner and
// one request id. No row produced by a call may have source='db' (that would be an unwired write).
// Integration only. It exclusively targets the disposable local PostgreSQL instance below
// (AUDIT_TEST_DB picks the database), which must have the audit migration applied. It never uses
// the application DATABASE_URL.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-audit-wiring-chits: integration only, run with --integration');
  process.exit(0);
}
process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${process.env.AUDIT_TEST_DB || 'chit_recovery'}?host=/tmp/chit-recovery-pg-socket`;
process.env.JWT_SECRET = 'audit-wiring-chits-test-secret';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const prisma = require('../lib/prisma').default;
const consolidated = require('../app/api/chit-funds/consolidated/route');
const bookings = require('../app/api/chit-funds/[id]/auction-bookings/route');
const exportMany = require('../app/api/chit-funds/export/route');
const exportOne = require('../app/api/chit-funds/[id]/export/route');
const exportMembers = require('../app/api/chit-funds/[id]/members/export/route');

after(() => prisma.$disconnect());

const BASE = 'http://localhost/api/chit-funds';
const token = (payload) => jwt.sign({ email: 'x@test.invalid', role: 'admin', ...payload }, process.env.JWT_SECRET, { expiresIn: '1h' });
const maxAuditId = async () => (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;
const auditSince = (id) => prisma.auditLog.findMany({ where: { id: { gt: id } }, orderBy: { id: 'asc' } });
const quiet = async (fn) => { // silence the routes' expected console noise
  const original = [console.log, console.error];
  console.log = () => {}; console.error = () => {};
  try { return await fn(); } finally { [console.log, console.error] = original; }
};

/** Calls a route handler as `who`; returns the response, its parsed body and the audit rows it wrote. */
async function call(who, handler, url, { method = 'GET', body, params, contentType = 'application/json' } = {}) {
  const request = new NextRequest(url, {
    method,
    headers: {
      cookie: `auth_token=${who.token}`,
      'content-type': contentType,
      'x-active-partner': 'Me',
      'user-agent': 'audit-wiring-test',
      'x-forwarded-for': '203.0.113.7',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const before = await maxAuditId();
  const response = await quiet(() => (params ? handler(request, { params: Promise.resolve(params) }) : handler(request)));
  const rows = await auditSince(before);
  const type = response.headers.get('content-type') || '';
  const json = type.includes('json') ? await response.json() : null;
  return { status: response.status, json, rows };
}

/** Every row of one call: app source, one action, the caller's identity, one request id, one txId. */
function assertAttributed(result, who, action, expected, { oneTx = true } = {}) {
  const { rows } = result;
  assert.ok(rows.length > 0, `${action}: wrote no audit rows`);
  assert.deepEqual(rows.filter(r => r.source === 'db').map(r => `${r.tableName} ${r.operation}`), [], `${action}: unwired writes (source=db)`);
  for (const r of rows) {
    assert.equal(r.source, 'app', `${action}: ${r.tableName} ${r.operation} source`);
    assert.equal(r.action, action, `${action}: ${r.tableName} ${r.operation} action`);
    assert.equal(r.actorUserId, who.actorId, `${action}: actor`);
    assert.equal(r.actorName, who.actorName, `${action}: actor name`);
    assert.equal(r.actorPartnerId, who.partnerId, `${action}: actor partner`);
    assert.equal(r.dataOwnerId, who.ownerId, `${action}: data owner`);
    assert.equal(r.ip, '203.0.113.7', `${action}: ip`);
    assert.equal(r.userAgent, 'audit-wiring-test', `${action}: user agent`);
  }
  const requestIds = new Set(rows.map(r => r.requestId));
  assert.equal(requestIds.size, 1, `${action}: one request id`);
  assert.match([...requestIds][0], /^[0-9a-f-]{36}$/);
  if (oneTx) assert.equal(new Set(rows.map(r => String(r.txId))).size, 1, `${action}: one transaction`);
  const got = rows.map(r => `${r.tableName} ${r.operation}`).sort();
  assert.deepEqual(got, [...expected].sort(), `${action}: rows`);
}

const times = (n, label) => Array.from({ length: n }, () => label);
const jsonRow = async (table, id) => (await prisma.$queryRawUnsafe(`SELECT to_jsonb(t) AS j FROM "${table}" t WHERE id = $1`, id))[0]?.j;

async function setupOrg(tag) {
  const owner = await prisma.user.create({ data: { name: `Wiring owner ${tag}`, email: `wiring-${randomUUID()}@test.invalid`, password: 'unused', role: 'admin' } });
  const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
  const partner = await prisma.partner.create({ data: { name: `Partner ${tag}`, createdById: owner.id } });
  const partnerUser = await prisma.user.create({ data: { name: `Partner login ${tag}`, email: `wiring-p-${randomUUID()}@test.invalid`, password: 'unused', role: 'partner', partnerId: partner.id, dataOwnerId: owner.id } });
  return {
    owner, me, partner, partnerUser,
    admin: { token: token({ id: owner.id }), actorId: owner.id, actorName: owner.name, ownerId: owner.id, partnerId: null },
    partnerLogin: { token: token({ id: owner.id, actorId: partnerUser.id, partnerId: partner.id, role: 'partner' }), actorId: partnerUser.id, actorName: partnerUser.name, ownerId: owner.id, partnerId: partner.id },
  };
}

async function chitFundFlow(org, who) {
  const C = consolidated;
  const url = (action, id, extra = '') => `${BASE}/consolidated?action=${action}${id ? `&id=${id}` : ''}${extra}`;

  // create (Fixed: the fund and its fixed amounts are one audited transaction)
  const created = await call(who, C.POST, url('create'), { method: 'POST', body: {
    name: 'Wiring Fund', totalAmount: 30000, monthlyContribution: 10000, duration: 3, membersCount: 3,
    startDate: '2026-01-01', chitFundType: 'Fixed', fixedAmounts: { 1: 28000, 2: 29000, 3: 30000 },
  } });
  assert.equal(created.status, 201);
  const fundId = created.json.id;
  assert.equal(created.json.name, 'Wiring Fund'); assert.equal(created.json.createdById, org.owner.id);
  assertAttributed(created, who, 'chitfund.create', ['ChitFund INSERT', ...times(3, 'ChitFundFixedAmount INSERT')]);
  assert.equal(await prisma.chitFundFixedAmount.count({ where: { chitFundId: fundId } }), 3);

  // A refused request writes nothing.
  const otherOwner = await prisma.user.create({ data: { name: 'Stranger', email: `wiring-s-${randomUUID()}@test.invalid`, password: 'unused' } });
  const refused = await call({ ...who, token: token({ id: otherOwner.id }) }, C.PUT, url('update', fundId), { method: 'PUT', body: { name: 'Hijack' } });
  assert.equal(refused.status, 403); assert.deepEqual(refused.rows, []);

  // update (fund update + replace fixed amounts, now atomic)
  const updated = await call(who, C.PUT, url('update', fundId), { method: 'PUT', body: { name: 'Wiring Fund 2', chitFundType: 'Fixed', fixedAmounts: { 1: 27000, 2: 28500, 3: 30000 } } });
  assert.equal(updated.status, 200); assert.equal(updated.json.name, 'Wiring Fund 2');
  assertAttributed(updated, who, 'chitfund.update', ['ChitFund UPDATE', ...times(3, 'ChitFundFixedAmount DELETE'), ...times(3, 'ChitFundFixedAmount INSERT')]);
  assert.deepEqual(updated.rows.find(r => r.tableName === 'ChitFund').changedFields, ['name']);

  // add-member: new person (GlobalMember + Member in one transaction), and an existing person
  const addNew = async (name) => call(who, C.POST, url('add-member', fundId), { method: 'POST', body: { name, contact: '9000000000' } });
  const m1 = await addNew('Member One');
  assert.equal(m1.status, 201); assert.equal(m1.json.globalMember.name, 'Member One');
  assertAttributed(m1, who, 'chitfund.member.add', ['GlobalMember INSERT', 'Member INSERT']);
  const person = await prisma.globalMember.create({ data: { name: 'Member Two', contact: '9000000002', createdById: org.owner.id } });
  const m2 = await call(who, C.POST, url('add-member', fundId), { method: 'POST', body: { globalMemberId: person.id } });
  assert.equal(m2.status, 201); assert.equal(m2.json.globalMemberId, person.id);
  assertAttributed(m2, who, 'chitfund.member.add', ['Member INSERT']);
  const m3 = await addNew('Member Three');
  const [member1, member2, member3] = [m1.json, m2.json, m3.json];

  // update-member
  const um = await call(who, C.PUT, url('update-member', fundId, `&memberId=${member1.id}`), { method: 'PUT', body: { contribution: 9500 } });
  assert.equal(um.status, 200); assert.equal(um.json.contribution, 9500);
  assertAttributed(um, who, 'chitfund.member.update', ['Member UPDATE']);

  // add-contribution: the contribution, its ledger entry (linked by contributionId), then its 1:1 link
  const ac = await call(who, C.POST, url('add-contribution', fundId), { method: 'POST', body: { memberId: member1.id, month: 2, amount: 4000, paidDate: '2026-02-10' } });
  assert.equal(ac.status, 201); assert.equal(ac.json.balance, 6000); assert.equal(ac.json.balancePaymentStatus, 'Pending');
  assertAttributed(ac, who, 'contribution.create', ['Contribution INSERT', 'Transaction INSERT', 'Contribution UPDATE']);
  const contributionId = ac.json.id;
  assert.equal((await prisma.transaction.findUnique({ where: { id: ac.json.transactionId } })).contributionId, contributionId, 'entry linked');

  // pay-contribution-balance (existing advisory-locked transaction)
  const pb = await call(who, C.POST, url('pay-contribution-balance', fundId), { method: 'POST', body: { contributionId, amount: 6000, paidDate: '2026-03-01' } });
  assert.equal(pb.status, 200); assert.equal(pb.json.balance, 0); assert.equal(pb.json.balancePaymentStatus, 'Paid');
  assertAttributed(pb, who, 'contribution.balance-payment', ['Transaction INSERT', 'Contribution UPDATE']);
  const pbEntry = await prisma.transaction.findFirst({ where: { balanceContributionId: contributionId } });
  assert.equal(pbEntry.contributionId, contributionId, 'balance payment linked by contributionId too');

  // update-contribution
  const uc = await call(who, C.PUT, url('update-contribution', fundId), { method: 'PUT', body: { contributionId, notes: 'checked' } });
  assert.equal(uc.status, 200); assert.equal(uc.json.notes, 'checked');
  assertAttributed(uc, who, 'contribution.update', ['Contribution UPDATE']);

  // add-auction (existing transaction; the fund's currentMonth change is noise and logs nothing)
  const aa = await call(who, C.POST, url('add-auction', fundId), { method: 'POST', body: { winnerId: member2.id, month: 1, amount: 27000, date: '2026-01-20' } });
  assert.equal(aa.status, 201); assert.equal(aa.json.winner.id, member2.id);
  assertAttributed(aa, who, 'auction.create', ['Auction INSERT', 'Transaction INSERT', 'Auction UPDATE']);
  const auctionId = aa.json.id;
  assert.equal((await prisma.transaction.findUnique({ where: { id: aa.json.transactionId } })).auctionId, auctionId, 'entry linked');

  // update-auction (auction + the fund's next auction date, one transaction)
  const ua = await call(who, C.PUT, url('update-auction', fundId), { method: 'PUT', body: { auctionId, notes: 'moved', nextAuctionDate: '2026-02-20' } });
  assert.equal(ua.status, 200); assert.equal(ua.json.notes, 'moved');
  assertAttributed(ua, who, 'auction.update', ['Auction UPDATE', 'ChitFund UPDATE']);

  // auction bookings
  const bUrl = `${BASE}/${fundId}/auction-bookings`;
  const params = { id: String(fundId) };
  const bc = await call(who, bookings.POST, bUrl, { method: 'POST', body: { month: 3, memberId: member3.id }, params });
  assert.equal(bc.status, 200); assert.equal(bc.json.memberName, 'Member Three');
  assertAttributed(bc, who, 'auction-booking.create', ['AuctionBooking INSERT']);
  const bu = await call(who, bookings.PATCH, bUrl, { method: 'PATCH', body: { bookingId: bc.json.id, month: 2 }, params });
  assert.equal(bu.status, 200); assert.equal(bu.json.month, 2);
  assertAttributed(bu, who, 'auction-booking.update', ['AuctionBooking UPDATE']);
  const bd = await call(who, bookings.DELETE, bUrl, { method: 'DELETE', body: { bookingId: bc.json.id }, params });
  assert.equal(bd.status, 200); assert.deepEqual(bd.json, { success: true });
  assertAttributed(bd, who, 'auction-booking.delete', ['AuctionBooking DELETE']);
  assert.equal(bd.rows[0].oldData.month, 2);

  // delete-auction: the payout entry gets a reversal (no running balance is replayed), then the
  // auction goes and the FK sets the auctionId link of the entry and its reversal to NULL.
  const da = await call(who, C.DELETE, url('delete-auction', fundId, '&reason=Wrong%20winner'), { method: 'DELETE', body: { auctionId } });
  assert.equal(da.status, 200);
  assert.deepEqual(da.json, { success: true, reversedTransactionIds: [aa.json.transactionId] });
  assert.ok(da.rows.every(r => r.reason === 'Wrong winner'), 'auction.delete reason recorded');
  assertAttributed(da, who, 'auction.delete', ['Transaction INSERT', 'Transaction UPDATE', 'Transaction UPDATE', 'Auction DELETE']);
  assert.equal(da.rows.find(r => r.operation === 'INSERT').newData.amount, -27000);
  assert.equal(await prisma.auction.count({ where: { id: auctionId } }), 0);

  // delete-contribution (with its balance payment entry)
  const extra = await call(who, C.POST, url('add-contribution', fundId), { method: 'POST', body: { memberId: member2.id, month: 2, amount: 3000, paidDate: '2026-02-11' } });
  await call(who, C.POST, url('pay-contribution-balance', fundId), { method: 'POST', body: { contributionId: extra.json.id, amount: 1000, paidDate: '2026-02-15' } });
  const dc = await call(who, C.DELETE, url('delete-contribution', fundId, '&reason=Entered%20twice'), { method: 'DELETE', body: { contributionId: extra.json.id } });
  assert.equal(dc.status, 200);
  assert.ok(dc.rows.every(r => r.reason === 'Entered twice'), 'contribution.delete reason recorded');
  // Two reversals; the FKs then null contributionId on all four rows and balanceContributionId on
  // the balance payment and its reversal (one UPDATE per FK action).
  assertAttributed(dc, who, 'contribution.delete', ['Transaction INSERT', 'Transaction INSERT', ...times(6, 'Transaction UPDATE'), 'Contribution DELETE']);
  assert.equal(dc.json.reversedTransactionIds.length, 2);

  // delete-member and remove-member
  const m4 = await addNew('Member Four');
  const dm = await call(who, C.DELETE, url('delete-member', fundId, `&memberId=${m4.json.id}&reason=Added%20by%20mistake`), { method: 'DELETE' });
  assert.equal(dm.status, 200);
  assertAttributed(dm, who, 'chitfund.member.delete', ['Member DELETE']);
  const m5 = await addNew('Member Five');
  const rm = await call(who, C.DELETE, url('remove-member', fundId, `&memberId=${m5.json.id}&reason=Left%20the%20group`), { method: 'DELETE' });
  assert.equal(rm.status, 200);
  assertAttributed(rm, who, 'chitfund.member.remove', ['Member DELETE']);

  // exports: one EVENT row each, ids and counts only
  const e1 = await call(who, exportOne.GET, `${BASE}/${fundId}/export`, { params });
  assert.equal(e1.status, 200);
  assertAttributed(e1, who, 'export.chitfund', ['_event EVENT']);
  assert.deepEqual(e1.rows[0].newData, { format: 'xlsx', count: 1, chitFundId: fundId, memberCount: 3, contributionCount: 1, auctionCount: 0 });
  const e2 = await call(who, exportMany.POST, `${BASE}/export`, { method: 'POST', body: { chitFundIds: [fundId] } });
  assert.equal(e2.status, 200);
  assertAttributed(e2, who, 'export.chitfunds', ['_event EVENT']);
  assert.deepEqual(e2.rows[0].newData, { format: 'xlsx', count: 1, chitFundIds: [fundId] });
  const e3 = await call(who, exportMembers.POST, `${BASE}/${fundId}/members/export`, { method: 'POST', body: { memberIds: [member1.id] }, params });
  assert.equal(e3.status, 200);
  assertAttributed(e3, who, 'export.chitfund-members', ['_event EVENT']);
  assert.deepEqual(e3.rows[0].newData, { format: 'xlsx', count: 1, chitFundId: fundId, memberIds: [member1.id] });

  // delete: every cascaded row keeps its full old values, all under one txId
  await call(who, C.POST, url('add-auction', fundId), { method: 'POST', body: { winnerId: member2.id, month: 1, amount: 27000, date: '2026-01-20' } });
  await call(who, bookings.POST, bUrl, { method: 'POST', body: { month: 3, memberId: member3.id }, params });
  const snapshot = {};
  for (const [table, where] of [['Contribution', '"chitFundId"'], ['Auction', '"chitFundId"'], ['Member', '"chitFundId"'], ['ChitFundFixedAmount', '"chitFundId"'], ['AuctionBooking', '"chitFundId"'], ['ChitFund', 'id']]) {
    const found = await prisma.$queryRawUnsafe(`SELECT to_jsonb(t) AS j FROM "${table}" t WHERE ${where} = $1 ORDER BY id`, fundId);
    snapshot[table] = found.map(r => r.j);
  }
  assert.equal(snapshot.Contribution.length, 1); assert.equal(snapshot.Auction.length, 1); assert.equal(snapshot.Member.length, 3);
  assert.equal(snapshot.ChitFundFixedAmount.length, 3); assert.equal(snapshot.AuctionBooking.length, 1);
  const balanceEntry = await prisma.transaction.findFirst({ where: { balanceContributionId: contributionId } });
  assert.ok(balanceEntry, 'the balance payment entry points at the contribution');

  // The fund's live ledger entries (decision D6): the contribution's own entry, its balance
  // payment and the auction payout. Each gets a reversal; nothing in the ledger is deleted.
  const originals = await prisma.transaction.findMany({
    where: { OR: [{ contributionId: contributionId }, { balanceContributionId: contributionId }, { auctionId: snapshot.Auction[0].id }] },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  assert.deepEqual(originals.map(o => o.id).sort((a, b) => a - b),
    [snapshot.Contribution[0].transactionId, balanceEntry.id, snapshot.Auction[0].transactionId].sort((a, b) => a - b), 'three live entries');
  const links = originals.reduce((n, o) => n + ['contributionId', 'balanceContributionId', 'auctionId'].filter(k => o[k] !== null).length, 0);
  assert.equal(links, 4);

  const del = await call(who, C.DELETE, `${url('delete', fundId)}&reason=${encodeURIComponent('test cleanup')}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.deepEqual(del.json, { success: true, reversedTransactionIds: originals.map(o => o.id) }, 'reversals in entry order');
  assertAttributed(del, who, 'chitfund.delete', [
    'Contribution DELETE', 'Auction DELETE', ...times(3, 'Member DELETE'), 'AuctionBooking DELETE',
    ...times(3, 'ChitFundFixedAmount DELETE'), 'ChitFund DELETE',
    // one reversal per live entry (same type, partners and links, amount negated)
    ...times(3, 'Transaction INSERT'),
    // then the FKs null the links of the entries and of their reversals: contributionId on the
    // contribution's entry and its balance payment, balanceContributionId on the balance payment,
    // auctionId on the payout (4 on the originals, 4 on the reversals)
    ...times(8, 'Transaction UPDATE'),
  ]);
  assert.ok(del.rows.every(r => r.reason === 'test cleanup'), 'reason recorded');
  for (const [table, rows] of Object.entries(snapshot)) {
    const logged = del.rows.filter(r => r.tableName === table && r.operation === 'DELETE').map(r => r.oldData).sort((a, b) => a.id - b.id);
    assert.deepEqual(logged, rows, `${table}: full oldData kept`);
  }
  const fk = del.rows.filter(r => r.tableName === 'Transaction' && r.operation === 'UPDATE' && r.recordId === balanceEntry.id).map(r => r.changedFields[0]).sort();
  assert.deepEqual(fk, ['balanceContributionId', 'contributionId']);
  assert.ok(del.rows.filter(r => r.tableName === 'Transaction' && r.operation === 'UPDATE').every(r => r.changedFields.length === 1), 'only links change');
  assert.equal(await prisma.chitFund.count({ where: { id: fundId } }), 0);
  for (const o of originals) {
    const kept = await jsonRow('Transaction', o.id);
    assert.ok(kept, `entry #${o.id} is kept`);
    assert.equal(kept.amount, o.amount, `entry #${o.id} keeps its amount`);
    const rev = await prisma.transaction.findUnique({ where: { reversesId: o.id } });
    assert.ok(rev, `entry #${o.id} has a reversal`);
    assert.equal(rev.amount, -o.amount); assert.equal(rev.type, o.type); assert.equal(rev.entryKind, 'REVERSAL');
    assert.equal(rev.from_partner_id, o.from_partner_id); assert.equal(rev.to_partner_id, o.to_partner_id);
    assert.equal(rev.date.getTime(), o.date.getTime(), 'dated like the original (decision D1)');
  }
}

test('chit fund writes are attributed to the primary admin', async () => {
  const org = await setupOrg('admin');
  await chitFundFlow(org, org.admin);
});

test('chit fund writes by a partner login are attributed to the partner user, owned by the admin', async () => {
  const org = await setupOrg('partner');
  await chitFundFlow(org, org.partnerLogin);
});

test('the consolidated export action forwards the cookie, user agent and forwarding headers to the export route', async () => {
  const org = await setupOrg('proxy');
  const realFetch = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => { seen.push({ url: String(url), headers: init.headers }); return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Disposition': 'attachment; filename="x.xlsx"' } }); };
  try {
    const fund = await prisma.chitFund.create({ data: { name: 'Proxy Fund', totalAmount: 1000, monthlyContribution: 100, duration: 10, membersCount: 10, startDate: new Date('2026-01-01'), createdById: org.owner.id } });
    const result = await call(org.admin, consolidated.GET, `${BASE}/consolidated?action=export&id=${fund.id}`);
    assert.equal(result.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, `http://localhost/api/chit-funds/${fund.id}/export`);
    assert.deepEqual(seen[0].headers, { cookie: `auth_token=${org.admin.token}`, 'user-agent': 'audit-wiring-test', 'x-forwarded-for': '203.0.113.7' });
    assert.deepEqual(result.rows.filter(r => r.source !== 'system'), [], 'the proxy itself records no event (the export route does)');
  } finally { global.fetch = realFetch; }
});
