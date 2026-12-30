// node tests/test-audit-context.js [--integration]
// Audit log context plumbing (lib/audit/context.ts, lib/audit/withAudit.ts): reason / user agent
// handling, token -> actor / owner / partner mapping, actor-name cache, the set_config statement,
// and (with --integration) attribution of real trigger rows, no context leak across pooled
// transactions, recordEvent and systemContext.
// Integration mode exclusively targets the disposable local PostgreSQL instance below (the same one
// tests/test-audit-triggers.js uses), which must have the audit migration applied. Unit mode points
// DATABASE_URL at a closed port so nothing can ever reach a real database.
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
const DB_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${process.env.AUDIT_TEST_DB || 'chit_recovery'}?host=/tmp/chit-recovery-pg-socket`;
// A small pool, so the leak checks really reuse connections.
process.env.DATABASE_URL = integration ? `${DB_URL}&connection_limit=3` : 'postgresql://nobody@127.0.0.1:1/unit_tests_have_no_db';
process.env.JWT_SECRET = 'audit-context-test-secret';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const ctxMod = require('../lib/audit/context');
const { auditContext, systemContext, resolveReason, getActorName, clearActorNameCache, REASON_MAX, USER_AGENT_MAX } = ctxMod;
const { setAuditContext, withAudit, recordEvent } = require('../lib/audit/withAudit');
const { clientIp } = require('../lib/clientIp');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const token = (payload) => jwt.sign({ email: 'x@test.invalid', role: 'admin', ...payload }, process.env.JWT_SECRET, { expiresIn: '1h' });
const request = (url, { auth, headers = {} } = {}) => new NextRequest(url, {
  headers: { ...(auth ? { cookie: `auth_token=${auth}` } : {}), ...headers },
});
const quiet = async (fn) => { // silence expected console.error noise
  const original = console.error; console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
};

test('reason: explicit > x-audit-reason header > ?reason=, trimmed, max 500, blank -> null', () => {
  const r = (url, headers, explicit) => resolveReason(request(url, { headers }), explicit);
  assert.equal(r('http://l/api?reason=query', { 'x-audit-reason': 'header' }, 'explicit'), 'explicit');
  assert.equal(r('http://l/api?reason=query', { 'x-audit-reason': 'header' }), 'header');
  assert.equal(r('http://l/api?reason=query', {}), 'query');
  assert.equal(r('http://l/api?reason=query', { 'x-audit-reason': '   ' }, '  '), 'query', 'blank candidates fall through');
  assert.equal(r('http://l/api?reason=%20%20', { 'x-audit-reason': '' }, null), null);
  assert.equal(r('http://l/api', {}), null);
  assert.equal(r('http://l/api', {}, '  duplicate entry \n'), 'duplicate entry');
  assert.equal(r('http://l/api?reason=+spaced+out+', {}), 'spaced out');
  assert.equal(r('http://l/api', { 'x-audit-reason': encodeURIComponent('தவறு – wrong amount') }), 'தவறு – wrong amount', 'header is percent-decoded');
  assert.equal(r('http://l/api', { 'x-audit-reason': '50% done' }), '50% done', 'invalid percent-encoding is kept as is');
  const long = 'x'.repeat(REASON_MAX + 100);
  assert.equal(REASON_MAX, 500);
  assert.equal(r('http://l/api', {}, `  ${long}`).length, 500);
  assert.equal(r(`http://l/api?reason=${long}`, {}).length, 500);
});

test('clientIp keeps the right-most X-Forwarded-For rule', () => {
  const ip = (headers) => clientIp(request('http://l/', { headers }));
  assert.equal(ip({ 'x-forwarded-for': '6.6.6.6, 10.0.0.1 , 203.0.113.9' }), '203.0.113.9');
  assert.equal(ip({ 'x-real-ip': ' 198.51.100.4 ' }), '198.51.100.4');
  assert.equal(ip({}), 'unknown');
});

test('actor name cache: one lookup per actor, 5 minute TTL, failures not cached', async () => {
  clearActorNameCache();
  const calls = [];
  const lookup = async (id) => { calls.push(id); return `User ${id}`; };
  assert.equal(await getActorName(null, lookup), null);
  assert.equal(await getActorName(1, lookup), 'User 1');
  assert.equal(await getActorName(1, lookup), 'User 1');
  assert.equal(await getActorName(2, lookup), 'User 2');
  assert.deepEqual(calls, [1, 2]);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 4 * 60_000;
    assert.equal(await getActorName(1, lookup), 'User 1');
    assert.deepEqual(calls, [1, 2], 'still fresh after 4 minutes');
    Date.now = () => realNow() + 6 * 60_000;
    assert.equal(await getActorName(1, lookup), 'User 1');
    assert.deepEqual(calls, [1, 2, 1], 'refetched after 5 minutes');
  } finally { Date.now = realNow; }
  let fail = true;
  const flaky = async (id) => { calls.push(id); if (fail) throw new Error('db down'); return 'Recovered'; };
  assert.equal(await quiet(() => getActorName(3, flaky)), null);
  fail = false;
  assert.equal(await getActorName(3, flaky), 'Recovered', 'a failed lookup is retried');
  const missing = async () => null;
  assert.equal(await getActorName(4, missing), null);
  assert.equal(await getActorName(4, lookup), null, 'an unknown user is cached as null');
  // Bounded: many distinct actors never grow the cache without limit (observable via refetches).
  for (let id = 1000; id < 1700; id++) await getActorName(id, lookup);
  const before = calls.length;
  await getActorName(1000, lookup);
  assert.equal(calls.length, before + 1, 'oldest entries were evicted');
  clearActorNameCache();
});

test('auditContext: token -> actor / owner / partner, user agent cap, ip, request id', async () => {
  clearActorNameCache();
  // Pre-fill the name cache so no database lookup is attempted in unit mode.
  await getActorName(5, async () => 'Owner Olivia');
  await getActorName(9, async () => 'Partner Pat');
  // Likewise the session check of lib/auth: both logins exist and are signed in.
  for (const id of [5, 9]) globalThis.__sessionVersions.set(id, { version: 0, expires: Date.now() + 60_000 });
  const ua = 'Mozilla/5.0 (X11; Linux) ' + 'A'.repeat(400);
  const admin = await auditContext(request('http://l/api/loans?action=delete&reason=dup', {
    auth: token({ id: 5 }), headers: { 'user-agent': ua, 'x-forwarded-for': '1.1.1.1, 203.0.113.7' },
  }), 'loan.delete');
  assert.equal(admin.source, 'app');
  assert.equal(admin.action, 'loan.delete');
  assert.equal(admin.actorUserId, 5);
  assert.equal(admin.dataOwnerId, 5);
  assert.equal(admin.actorPartnerId, null);
  assert.equal(admin.actorName, 'Owner Olivia');
  assert.equal(admin.reason, 'dup');
  assert.equal(admin.ip, '203.0.113.7');
  assert.equal(admin.userAgent.length, USER_AGENT_MAX);
  assert.equal(USER_AGENT_MAX, 300);
  assert.equal(admin.userAgent, ua.slice(0, 300));
  assert.match(admin.requestId, UUID);

  // Partner login: id is the data owner, actorId the person, partnerId their partner record.
  const partner = await auditContext(request('http://l/api/x', {
    auth: token({ id: 5, actorId: 9, partnerId: 3, role: 'partner' }), headers: { 'x-audit-reason': 'typo' },
  }), 'contribution.update', { reason: 'explicit wins' });
  assert.equal(partner.actorUserId, 9);
  assert.equal(partner.dataOwnerId, 5);
  assert.equal(partner.actorPartnerId, 3);
  assert.equal(partner.actorName, 'Partner Pat');
  assert.equal(partner.reason, 'explicit wins');
  assert.equal(partner.ip, null, 'no forwarding headers -> null, not "unknown"');
  assert.equal(partner.userAgent, null);
  assert.notEqual(partner.requestId, admin.requestId);

  // Bad signature: no identity (lib/auth logs and returns null).
  const forged = jwt.sign({ id: 5 }, 'wrong-secret');
  const anon = await quiet(() => auditContext(request('http://l/api/x', { auth: forged }), 'user.login'));
  assert.equal(anon.actorUserId, null);
  assert.equal(anon.dataOwnerId, null);
  assert.equal(anon.actorPartnerId, null);
  assert.equal(anon.actorName, null);
  clearActorNameCache();
});

test('systemContext: source system, no actor', () => {
  const ctx = systemContext('loan.update-overdue', 7);
  assert.equal(ctx.source, 'system');
  assert.equal(ctx.action, 'loan.update-overdue');
  assert.equal(ctx.dataOwnerId, 7);
  assert.equal(ctx.actorUserId, null);
  assert.equal(ctx.actorName, null);
  assert.match(ctx.requestId, UUID);
  assert.equal(systemContext('job.x').dataOwnerId, null);
});

test('setAuditContext: one SELECT set_config statement with bound text params, nulls as empty strings', async () => {
  const calls = [];
  const tx = { $executeRaw: async (strings, ...values) => { calls.push({ sql: strings.join('$'), values }); return 1; } };
  await setAuditContext(tx, { source: 'app', action: 'loan.delete', requestId: 'r-1', actorUserId: 9, actorName: "O'Brien", actorPartnerId: null, dataOwnerId: 5, reason: undefined, ip: '1.2.3.4', userAgent: null });
  assert.equal(calls.length, 1);
  const { sql, values } = calls[0];
  assert.match(sql, /^SELECT/);
  const names = [...sql.matchAll(/set_config\('(audit\.[a-z_]+)'/g)].map(m => m[1]);
  assert.deepEqual(names, ['audit.request_id', 'audit.source', 'audit.action', 'audit.reason', 'audit.actor_id', 'audit.actor_name', 'audit.partner_id', 'audit.owner_id', 'audit.ip', 'audit.user_agent']);
  assert.equal((sql.match(/, true\)/g) || []).length, 10, 'all transaction-local');
  assert.deepEqual(values, ['r-1', 'app', 'loan.delete', '', '9', "O'Brien", '', '5', '1.2.3.4', '']);
  assert.ok(!sql.includes("O'Brien"), 'values are bound, never inlined');
});

if (integration) test('database: attribution, advisory-lock transactions, no context leak, recordEvent, systemContext, GET-path writes', async (t) => {
  const prisma = require('../lib/prisma').default;
  const audit = (where) => prisma.auditLog.findMany({ where, orderBy: { id: 'asc' } });
  const tag = randomUUID().slice(0, 8);
  try {
    const owner = await prisma.user.create({ data: { name: `Audit owner ${tag}`, email: `audit-owner-${tag}@test.invalid`, password: 'unused', role: 'admin' } });
    const partnerRow = await prisma.partner.create({ data: { name: `Pat ${tag}`, createdById: owner.id } });
    const partnerUser = await prisma.user.create({ data: { name: `Partner Pat ${tag}`, email: `audit-partner-${tag}@test.invalid`, password: 'unused', role: 'partner', dataOwnerId: owner.id, partnerId: partnerRow.id } });
    const member = await prisma.globalMember.create({ data: { name: `Audit member ${tag}`, contact: '9000000000', createdById: owner.id } });
    clearActorNameCache();

    await t.test('withAudit attributes every row to the partner login with all context fields', async () => {
      const req = request(`http://l/api/members?action=update&reason=${encodeURIComponent('fix contact')}`, {
        auth: token({ id: owner.id, actorId: partnerUser.id, partnerId: partnerRow.id, role: 'partner' }),
        headers: { 'user-agent': 'AuditTest/1.0', 'x-forwarded-for': '10.0.0.1, 203.0.113.50' },
      });
      const ctx = await auditContext(req, 'member.update');
      assert.equal(ctx.actorName, `Partner Pat ${tag}`, 'actor name from the database');
      const created = await withAudit(ctx, async (tx) => {
        const m = await tx.globalMember.create({ data: { name: `Created ${tag}`, contact: '1', createdById: owner.id } });
        await tx.globalMember.update({ where: { id: m.id }, data: { contact: '2' } });
        return m;
      });
      const rows = await audit({ requestId: ctx.requestId });
      assert.deepEqual(rows.map(r => r.operation), ['INSERT', 'UPDATE']);
      for (const row of rows) {
        assert.equal(row.source, 'app');
        assert.equal(row.action, 'member.update');
        assert.equal(row.reason, 'fix contact');
        assert.equal(row.actorUserId, partnerUser.id);
        assert.equal(row.actorName, `Partner Pat ${tag}`);
        assert.equal(row.actorPartnerId, partnerRow.id);
        assert.equal(row.dataOwnerId, owner.id);
        assert.equal(row.ip, '203.0.113.50');
        assert.equal(row.userAgent, 'AuditTest/1.0');
        assert.equal(row.dbUser, null);
        assert.equal(row.tableName, 'GlobalMember');
        assert.equal(row.recordId, created.id);
      }
      assert.equal(rows[0].txId, rows[1].txId, 'one transaction');
      assert.deepEqual(rows[1].changedFields, ['contact']);

      // Cached name: a rename shows up only after the cache entry goes.
      await prisma.user.update({ where: { id: partnerUser.id }, data: { name: `Renamed ${tag}` } });
      assert.equal((await auditContext(req, 'member.update')).actorName, `Partner Pat ${tag}`);
      clearActorNameCache();
      assert.equal((await auditContext(req, 'member.update')).actorName, `Renamed ${tag}`);
    });

    await t.test('setAuditContext inside an existing $transaction after pg_advisory_xact_lock', async () => {
      const ctx = { ...systemContext('member.update'), source: 'app', actorUserId: owner.id, actorName: owner.name, dataOwnerId: owner.id, reason: 'locked path' };
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('partner-balance'), ${owner.id}::integer)`;
        await setAuditContext(tx, ctx);
        await tx.globalMember.update({ where: { id: member.id }, data: { notes: `locked ${tag}` } });
      });
      const [row] = await audit({ requestId: ctx.requestId });
      assert.ok(row, 'row written');
      assert.equal(row.source, 'app');
      assert.equal(row.actorUserId, owner.id);
      assert.equal(row.reason, 'locked path');
      assert.equal(row.recordId, member.id);
    });

    await t.test('no context leaks into later transactions on pooled connections', async () => {
      const notesRow = async (notes) => (await prisma.$queryRaw`
        SELECT source, "actorUserId", "requestId", action, "dbUser" FROM "AuditLog"
         WHERE "tableName" = 'GlobalMember' AND "recordId" = ${member.id} AND "newData"->>'notes' = ${notes}`)[0];
      const ctx = () => ({ ...systemContext('member.update'), source: 'app', actorUserId: owner.id, dataOwnerId: owner.id });
      const audited = (i) => withAudit(ctx(), (tx) => tx.globalMember.update({ where: { id: member.id }, data: { notes: `app-${tag}-${i}` } }));
      const plain = (i) => prisma.globalMember.update({ where: { id: member.id }, data: { notes: `db-${tag}-${i}` } });
      for (let i = 0; i < 6; i++) { await audited(i); await plain(i); }
      const ops = [];
      for (let i = 6; i < 18; i++) ops.push(i % 2 ? audited(i) : plain(i));
      await Promise.all(ops);
      for (let i = 0; i < 18; i++) {
        const app = await notesRow(`app-${tag}-${i}`);
        const db = await notesRow(`db-${tag}-${i}`);
        if (app) { assert.equal(app.source, 'app', `app-${i}`); assert.equal(app.actorUserId, owner.id); }
        if (db) {
          assert.equal(db.source, 'db', `plain write ${i} must not inherit context`);
          assert.equal(db.actorUserId, null); assert.equal(db.requestId, null); assert.equal(db.action, null);
          assert.ok(db.dbUser, 'db-source rows record the connecting user');
        }
        assert.ok(app || db, `operation ${i} logged`);
      }
      // Outside any transaction the settings read back empty on every pooled connection.
      const reads = await Promise.all([1, 2, 3, 4, 5, 6].map(() => prisma.$queryRaw`SELECT coalesce(current_setting('audit.source', true), '') AS s, coalesce(current_setting('audit.actor_id', true), '') AS a`));
      for (const [r] of reads) { assert.equal(r.s, ''); assert.equal(r.a, ''); }
      // A failed audited transaction rolls back its context too.
      await assert.rejects(withAudit(ctx(), async (tx) => { await tx.globalMember.update({ where: { id: member.id }, data: { notes: `rolled-${tag}` } }); throw new Error('boom'); }));
      assert.equal(await notesRow(`rolled-${tag}`), undefined, 'rolled back with the write');
      await plain(99);
      assert.equal((await notesRow(`db-${tag}-99`)).source, 'db');
    });

    await t.test('systemContext rows have source system and no actor', async () => {
      const ctx = systemContext('member.system-test', owner.id);
      await withAudit(ctx, (tx) => tx.globalMember.update({ where: { id: member.id }, data: { address: `sys ${tag}` } }));
      const [row] = await audit({ requestId: ctx.requestId });
      assert.equal(row.source, 'system');
      assert.equal(row.action, 'member.system-test');
      assert.equal(row.actorUserId, null);
      assert.equal(row.actorName, null);
      assert.equal(row.dataOwnerId, owner.id);
      assert.equal(row.dbUser, null);
    });

    await t.test('recordEvent writes one EVENT row and never throws', async () => {
      const ctx = { ...systemContext('user.login'), source: 'app', actorUserId: partnerUser.id, actorName: 'Pat', actorPartnerId: partnerRow.id, dataOwnerId: owner.id, ip: '203.0.113.1', userAgent: 'UA', reason: null };
      await recordEvent(ctx, 'user.login', { method: 'password', ok: true });
      const rows = await audit({ requestId: ctx.requestId });
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.equal(row.operation, 'EVENT');
      assert.equal(row.tableName, '_event');
      assert.equal(row.recordId, null);
      assert.equal(row.action, 'user.login');
      assert.equal(row.source, 'app');
      assert.equal(row.actorUserId, partnerUser.id);
      assert.equal(row.actorName, 'Pat');
      assert.equal(row.actorPartnerId, partnerRow.id);
      assert.equal(row.dataOwnerId, owner.id);
      assert.equal(row.ip, '203.0.113.1');
      assert.equal(row.userAgent, 'UA');
      assert.deepEqual(row.newData, { method: 'password', ok: true });
      assert.equal(row.oldData, null);
      assert.deepEqual(row.changedFields, []);
      assert.ok(row.txId > 0n);

      const ctx2 = systemContext('export.excel', owner.id);
      await recordEvent(ctx2, 'export.excel', undefined, { tableName: 'Loan', recordId: 42 });
      const [exp] = await audit({ requestId: ctx2.requestId });
      assert.equal(exp.tableName, 'Loan'); assert.equal(exp.recordId, 42); assert.equal(exp.newData, null); assert.equal(exp.source, 'system');

      const ctx3 = systemContext('export.bad', owner.id);
      await quiet(async () => {
        await recordEvent(ctx3, 'export.bad', { big: 10n });                    // JSON.stringify throws
        await recordEvent(ctx3, 'export.bad', {}, { recordId: 2 ** 40 });       // integer out of range in Postgres
        await recordEvent({ ...ctx3, actorUserId: 'nope' }, 'export.bad', {});  // bad bind type
      });
      assert.equal((await audit({ requestId: ctx3.requestId })).length, 0, 'failures are swallowed, nothing written');
    });

    await t.test('GET-path writes (current month, update-overdue) are noise-only: no audit rows', async () => {
      const { autoUpdateCurrentMonths } = require('../lib/timeUtils');
      const { updateOverdueAmountFromRepayments } = require('../lib/paymentSchedule');
      const start = new Date(); start.setMonth(start.getMonth() - 4); start.setDate(1);
      const chit = await prisma.chitFund.create({ data: { name: `Chit ${tag}`, totalAmount: 100000, monthlyContribution: 10000, duration: 10, membersCount: 10, startDate: start, currentMonth: 1, createdById: owner.id } });
      const loan = await prisma.loan.create({ data: { borrowerId: member.id, createdById: owner.id, amount: 10000, remainingAmount: 10000,
        interestRate: 500, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 2500, disbursementDate: start, duration: 6, currentMonth: 1 } });
      const closed = await prisma.loan.create({ data: { borrowerId: member.id, createdById: owner.id, amount: 5000, remainingAmount: 0, status: 'Completed',
        interestRate: 0, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 1000, disbursementDate: start, duration: 5, overdueAmount: 300, missedPayments: 1 } });
      const recovering = await prisma.loan.create({ data: { borrowerId: member.id, createdById: owner.id, amount: 8000, remainingAmount: 8000,
        interestRate: 400, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 2000, disbursementDate: start, duration: 6, nonRecoverableAt: new Date() } });
      const ids = [loan.id, closed.id, recovering.id];
      const maxId = (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id;
      await autoUpdateCurrentMonths(owner.id);
      for (const id of ids) await updateOverdueAmountFromRepayments(id);
      const after = await prisma.loan.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
      assert.ok(after[0].currentMonth > 1 && after[0].overdueAmount > 0, 'loan derived columns were rewritten');
      assert.equal(after[1].overdueAmount, 0, 'closed loan overdue reset');
      assert.ok((await prisma.chitFund.findUnique({ where: { id: chit.id } })).currentMonth > 1, 'chit current month rewritten');
      const rows = await audit({ id: { gt: maxId }, OR: [{ tableName: 'Loan', recordId: { in: ids } }, { tableName: 'ChitFund', recordId: chit.id }] });
      assert.deepEqual(rows.map(r => `${r.tableName}#${r.recordId} ${r.operation} ${r.changedFields}`), [], 'noise-only updates write no audit rows');
    });
  } finally {
    await prisma.$disconnect();
  }
});
