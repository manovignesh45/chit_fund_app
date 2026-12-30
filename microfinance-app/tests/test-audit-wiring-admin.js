// node tests/test-audit-wiring-admin.js --integration
// Audit wiring of the admin-side write paths and events: members, partners, chit fund templates,
// users (create / delete / passwords, partner logins), login / failed login / logout events, and
// the members + dashboard exports. Calls the real route handlers with a signed auth_token cookie,
// as the primary admin and as a partner login, and checks the AuditLog rows each call leaves.
//
// Integration only, and only against the disposable local PostgreSQL instance (port 55439, socket
// /tmp/chit-recovery-pg-socket) with the audit migration applied; pick the database with
// AUDIT_TEST_DB (e.g. a DB made by ~/.cache/chit-fund-ui-standard/make-test-db.sh).
// Never sends mail: SMTP is pinned to a closed local port and nodemailer is stubbed in-process.
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-audit-wiring-admin: integration-only, run with --integration (and AUDIT_TEST_DB=<throwaway db>)');
  process.exit(0);
}

// Everything Prisma / the routes might read is pinned BEFORE anything is loaded: Prisma's runtime
// .env loader would otherwise fill unset variables from the real microfinance-app/.env.
const DB_NAME = process.env.AUDIT_TEST_DB || 'chit_recovery';
const DB_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
Object.assign(process.env, {
  DATABASE_URL: DB_URL,
  JWT_SECRET: 'audit-wiring-admin-test-secret',
  APP_URL: 'http://localhost:3055',
  TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' }),
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_SECURE: 'false', SMTP_USER: 'x', SMTP_PASS: 'x',
  SMTP_FROM: 'test@example.invalid', SMTP_FROM_NAME: 'test', DEFAULT_EMAIL_RECIPIENTS: 'test@example.invalid',
  AUTO_MONTHLY_EMAIL_ENABLED: 'false', AUTO_WEEKLY_EMAIL_ENABLED: 'false', EMAIL_RECOVERY_ENABLED: 'false',
  AUTO_MONTHLY_DB_BACKUP_ENABLED: 'false', START_BACKUP_DB: 'false', INTERNAL_API_KEY: 'test-internal-key',
  DATABASE_URL_MYSQL: '', DATABASE_URL_POSTGRES: '', MYSQL_PASSWORD: '', MYSQL_ROOT_PASSWORD: '',
});

// Belt and braces: no SMTP connection can be made from this process.
const sentMail = [];
const nodemailer = require('nodemailer');
nodemailer.createTransport = (config) => {
  if (config?.host !== '127.0.0.1') throw new Error(`test refused SMTP host ${config?.host}`);
  return {
    verify: async () => true,
    sendMail: async (mail) => { sentMail.push(mail); return { messageId: `stub-${sentMail.length}` }; },
  };
};

require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { NextRequest } = require('next/server');

// lib/auth logs every request without a token (login attempts) and nodemailer stub chatter;
// drop only those expected lines.
const originalError = console.error;
console.error = (...args) => {
  const first = String(args[0] ?? '');
  if (first.startsWith('Error decoding auth token') || first.startsWith('Error creating partner login')) return;
  originalError(...args);
};
const originalLog = console.log;
console.log = (...args) => { if (!String(args[0] ?? '').startsWith('Email sent successfully')) originalLog(...args); };

const prisma = require('../lib/prisma').default;
const { clearActorNameCache } = require('../lib/audit/context');
const userRoute = require('../app/api/user/route');
const membersRoute = require('../app/api/members/consolidated/route');
const membersExport = require('../app/api/members/export/route');
const partnersRoute = require('../app/api/partners/route');
const partnerRoute = require('../app/api/partners/[id]/route');
const templatesRoute = require('../app/api/chit-fund-templates/consolidated/route');
const dashboardRoute = require('../app/api/dashboard/consolidated/route');

const tag = randomUUID().slice(0, 8);
const BASE = 'http://localhost:3055';
const sign = (payload) => jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '1h' });
const UA = `AuditWiringTest/${tag}`;
const req = (path, { method = 'GET', token, body, headers = {} } = {}) => new NextRequest(`${BASE}${path}`, {
  method,
  headers: {
    'user-agent': UA,
    'x-forwarded-for': '10.0.0.1, 203.0.113.77',
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(token ? { cookie: `auth_token=${token}` } : {}),
    ...headers,
  },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

const maxAuditId = async () => (await prisma.auditLog.aggregate({ _max: { id: true } }))._max.id ?? 0n;
const rowsAfter = (id) => prisma.auditLog.findMany({ where: { id: { gt: id } }, orderBy: { id: 'asc' } });

/**
 * Runs `call`, then checks every AuditLog row it wrote: at least one, all source 'app' (an
 * unwired write would show up as 'db'), the expected action / actor / owner / partner, one shared
 * request id, ip and user agent from the request. Returns { res, rows }.
 */
async function audited(call, expect) {
  const before = await maxAuditId();
  const res = await call();
  const rows = await rowsAfter(before);
  const label = expect.action ?? expect.actions.join(' + ');
  if (expect.status) assert.equal(res.status, expect.status, `${label}: HTTP ${res.status} ${res.status >= 400 ? await res.clone().text() : ''}`);
  assert.ok(rows.length >= (expect.min ?? 1), `${label}: expected audit rows, got ${rows.length}`);
  assert.deepEqual(rows.filter(r => r.source !== 'app').map(r => `${r.source} ${r.tableName} ${r.operation}`), [], `${label}: every row is source=app`);
  const requestIds = new Set(rows.map(r => r.requestId));
  assert.equal(requestIds.size, expect.actions ? new Set(expect.actions).size : 1, `${label}: one request id per action`);
  assert.ok(rows[0].requestId, `${label}: request id set`);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.action, expect.action ?? expect.actions[i], `${label}: action on ${row.tableName} ${row.operation}`);
    assert.equal(row.actorUserId, expect.actor, `${label}: actor`);
    assert.equal(row.dataOwnerId, expect.owner, `${label}: owner`);
    assert.equal(row.actorPartnerId, expect.partner ?? null, `${label}: partner`);
    assert.equal(row.ip, '203.0.113.77', `${label}: ip`);
    assert.equal(row.userAgent, UA, `${label}: user agent`);
    assert.equal(row.dbUser, null, `${label}: no db user on app rows`);
  }
  if (expect.tables) {
    assert.deepEqual(rows.map(r => `${r.tableName} ${r.operation}`), expect.tables, `${label}: rows`);
  }
  return { res, rows };
}

/** Same as audited() for calls that must leave no audit row at all. */
async function silent(call, label) {
  const before = await maxAuditId();
  const res = await call();
  const rows = await rowsAfter(before);
  assert.deepEqual(rows.map(r => `${r.action} ${r.tableName}`), [], `${label}: no audit rows`);
  return res;
}

const HASH = /\$2[aby]\$\d\d\$/;

test('audit wiring: members, partners, templates, users, auth events, exports', async (t) => {
  const passwords = { owner: `Owner-pw-${tag}`, admin2: `Admin2-pw-${tag}`, partner: `Partner-pw-${tag}`, created: `Created-pw-${tag}`, reset: `Reset-pw-${tag}`, changed: `Changed-pw-${tag}` };
  let owner, partnerRow, partnerUser, admin2, ownerToken, partnerToken;
  try {
    // ---- setup (direct writes, outside every checked window) ----
    // The routes' partner-login helpers use the primary admin (first root admin by id); reuse it
    // when this database already has one, so partner logins are created for our partners.
    owner = await prisma.user.findFirst({ where: { role: 'admin', dataOwnerId: null }, orderBy: { id: 'asc' } });
    if (!owner) {
      owner = await prisma.user.create({ data: { name: `Owner ${tag}`, email: `owner-${tag}@test.invalid`, password: await bcrypt.hash(passwords.owner, 4), role: 'admin' } });
    }
    partnerRow = await prisma.partner.create({ data: { name: `Pat ${tag}`, createdById: owner.id } });
    partnerUser = await prisma.user.create({ data: { name: `Partner Pat ${tag}`, email: `pat-${tag}@test.invalid`, password: await bcrypt.hash(passwords.partner, 4), role: 'partner', dataOwnerId: owner.id, partnerId: partnerRow.id } });
    admin2 = await prisma.user.create({ data: { name: `Other admin ${tag}`, email: `admin2-${tag}@test.invalid`, password: await bcrypt.hash(passwords.admin2, 4), role: 'admin' } });
    ownerToken = sign({ id: owner.id, actorId: owner.id, partnerId: null, email: owner.email, role: 'admin' });
    partnerToken = sign({ id: owner.id, actorId: partnerUser.id, partnerId: partnerRow.id, email: partnerUser.email, role: 'partner' });
    const asOwner = { actor: owner.id, owner: owner.id, partner: null };
    const asPartner = { actor: partnerUser.id, owner: owner.id, partner: partnerRow.id };
    clearActorNameCache();

    // ---------------- members ----------------
    await t.test('members: create / update / delete as admin and as partner login', async () => {
      for (const [who, token, ids] of [['admin', ownerToken, asOwner], ['partner', partnerToken, asPartner]]) {
        const { res, rows } = await audited(
          () => membersRoute.POST(req('/api/members/consolidated?action=create', { method: 'POST', token, body: { name: `M ${who} ${tag}`, contact: '9000000001' } })),
          { action: 'member.create', status: 201, tables: ['GlobalMember INSERT'], ...ids });
        const member = await res.json();
        assert.equal(rows[0].recordId, member.id);
        assert.equal(rows[0].actorName, who === 'admin' ? owner.name : partnerUser.name);
        await audited(
          () => membersRoute.PUT(req(`/api/members/consolidated?action=update&id=${member.id}`, { method: 'PUT', token, body: { name: `M ${who} ${tag}`, contact: '9000000002' } })),
          { action: 'member.update', status: 200, tables: ['GlobalMember UPDATE'], ...ids });
        const del = await audited(
          () => membersRoute.DELETE(req(`/api/members/consolidated?action=delete&id=${member.id}&reason=duplicate`, { method: 'DELETE', token })),
          { action: 'member.delete', status: 200, tables: ['GlobalMember DELETE'], ...ids });
        assert.equal(del.rows[0].reason, 'duplicate');
        assert.equal(del.rows[0].oldData.contact, '9000000002', 'full old row kept');
      }
      // Validation failures write nothing.
      await silent(() => membersRoute.POST(req('/api/members/consolidated?action=create', { method: 'POST', token: ownerToken, body: { name: 'no contact' } })), 'member.create invalid');
    });

    // ---------------- templates ----------------
    await t.test('templates: create / update / archive (PUT and DELETE) / hard delete', async () => {
      for (const [who, token, ids] of [['admin', ownerToken, asOwner], ['partner', partnerToken, asPartner]]) {
        const body = { name: `T ${who} ${tag}`, totalAmount: 100000, monthlyContribution: 10000, duration: 10, membersCount: 10, chitFundType: 'Auction' };
        const { res } = await audited(
          () => templatesRoute.POST(req('/api/chit-fund-templates/consolidated?action=create', { method: 'POST', token, body })),
          { action: 'template.create', status: 201, tables: ['ChitFundTemplate INSERT'], ...ids });
        const tpl = await res.json();
        await audited(
          () => templatesRoute.PUT(req(`/api/chit-fund-templates/consolidated?action=update&id=${tpl.id}`, { method: 'PUT', token, body: { ...body, name: `T2 ${who} ${tag}` } })),
          { action: 'template.update', status: 200, tables: ['ChitFundTemplate UPDATE'], ...ids });
        await audited(
          () => templatesRoute.PUT(req(`/api/chit-fund-templates/consolidated?action=update&id=${tpl.id}`, { method: 'PUT', token, body: { metadataOnly: true, isArchived: true } })),
          { action: 'template.archive', status: 200, tables: ['ChitFundTemplate UPDATE'], ...ids });
        await audited(
          () => templatesRoute.PUT(req(`/api/chit-fund-templates/consolidated?action=update&id=${tpl.id}`, { method: 'PUT', token, body: { metadataOnly: true, isArchived: false } })),
          { action: 'template.update', status: 200, tables: ['ChitFundTemplate UPDATE'], ...ids });
        await audited(
          () => templatesRoute.DELETE(req(`/api/chit-fund-templates/consolidated?action=delete&id=${tpl.id}`, { method: 'DELETE', token })),
          { action: 'template.archive', status: 200, tables: ['ChitFundTemplate UPDATE'], ...ids });
        await audited(
          () => templatesRoute.DELETE(req(`/api/chit-fund-templates/consolidated?action=delete&id=${tpl.id}&hard=true`, { method: 'DELETE', token })),
          { action: 'template.delete', status: 200, tables: ['ChitFundTemplate DELETE'], ...ids });
      }
    });

    // ---------------- partners ----------------
    let createdPartner;
    await t.test('partners: create (with its login, one transaction) / update / reactivate / delete', async () => {
      const { res, rows } = await audited(
        () => partnersRoute.POST(req('/api/partners', { method: 'POST', token: ownerToken, body: { name: `Newp ${tag}` } })),
        { action: 'partner.create', status: 201, tables: ['Partner INSERT', 'User INSERT'], ...asOwner });
      createdPartner = (await res.json()).partner;
      assert.equal(rows[0].txId, rows[1].txId, 'partner and its login in one transaction');
      assert.equal(rows[1].newData.partnerId, createdPartner.id);
      assert.equal(rows[1].newData.password, '[redacted]');

      await audited(
        () => partnerRoute.PATCH(req(`/api/partners/${createdPartner.id}`, { method: 'PATCH', token: ownerToken, body: { name: `Newp2 ${tag}` } }), { params: { id: String(createdPartner.id) } }),
        { action: 'partner.update', status: 200, tables: ['Partner UPDATE'], ...asOwner });

      // Partner logins may not manage partners: no write, no row.
      await silent(() => partnersRoute.POST(req('/api/partners', { method: 'POST', token: partnerToken, body: { name: `Nope ${tag}` } })), 'partner.create by partner');

      // A failing login must not undo the partner: it runs under a savepoint.
      await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD CONSTRAINT audit_w3_block_login CHECK (email NOT LIKE 'blockme${tag}%') NOT VALID`);
      let blocked;
      try {
        const out = await audited(
          () => partnersRoute.POST(req('/api/partners', { method: 'POST', token: ownerToken, body: { name: `Blockme ${tag}` } })),
          { action: 'partner.create', status: 201, tables: ['Partner INSERT'], ...asOwner });
        blocked = (await out.res.json()).partner;
        assert.ok(await prisma.partner.findUnique({ where: { id: blocked.id } }), 'partner kept although its login failed');
        assert.equal(await prisma.user.count({ where: { partnerId: blocked.id } }), 0);
      } finally {
        await prisma.$executeRawUnsafe('ALTER TABLE "User" DROP CONSTRAINT IF EXISTS audit_w3_block_login');
      }

      // Deactivate, then reactivate: the reactivation creates the missing login in the same transaction.
      await audited(
        () => partnerRoute.PATCH(req(`/api/partners/${blocked.id}`, { method: 'PATCH', token: ownerToken, body: { isActive: false } }), { params: { id: String(blocked.id) } }),
        { action: 'partner.update', status: 200, tables: ['Partner UPDATE'], ...asOwner });
      const re = await audited(
        () => partnerRoute.PATCH(req(`/api/partners/${blocked.id}`, { method: 'PATCH', token: ownerToken, body: { isActive: true } }), { params: { id: String(blocked.id) } }),
        { action: 'partner.update', status: 200, tables: ['Partner UPDATE', 'User INSERT'], ...asOwner });
      assert.equal(re.rows[0].txId, re.rows[1].txId);

      // Unknown partner: 404, nothing written.
      const missing = await silent(() => partnerRoute.PATCH(req('/api/partners/99999999', { method: 'PATCH', token: ownerToken, body: { name: 'x' } }), { params: { id: '99999999' } }), 'partner.update missing');
      assert.equal(missing.status, 404);

      // Delete: the partner row, and its login is unlinked (FK set null) under the same action.
      await audited(
        () => partnerRoute.DELETE(req(`/api/partners/${blocked.id}?reason=closed`, { method: 'DELETE', token: ownerToken }), { params: { id: String(blocked.id) } }),
        { action: 'partner.delete', status: 200, ...asOwner });
    });

    // ---------------- users ----------------
    await t.test('users: list-users creates missing partner logins; create / change-email / change-password / delete', async () => {
      const bare = await prisma.partner.create({ data: { name: `Bare ${tag}`, createdById: owner.id } });
      const list = await audited(
        () => userRoute.GET(req('/api/user?action=list-users', { token: ownerToken })),
        { action: 'user.create', status: 200, ...asOwner });
      assert.ok(list.rows.some(r => r.tableName === 'User' && r.operation === 'INSERT' && r.newData.partnerId === bare.id), 'missing login created and logged');
      // Nothing missing now: the list is a read, no rows.
      await silent(() => userRoute.GET(req('/api/user?action=list-users', { token: ownerToken })), 'list-users (nothing to create)');

      const { res } = await audited(
        () => userRoute.POST(req('/api/user?action=create-user', { method: 'POST', token: ownerToken, body: { name: `Created ${tag}`, email: `created-${tag}@test.invalid` } })),
        { status: 201, tables: ['User INSERT', '_event EVENT'], actions: ['user.create', 'user.send-verification'], ...asOwner });
      const created = await res.json();

      const email = await audited(
        () => userRoute.POST(req('/api/user?action=change-email', { method: 'POST', token: ownerToken, body: { userId: created.id, email: `moved-${tag}@test.invalid` } })),
        { status: 200, tables: ['User UPDATE', '_event EVENT'], actions: ['user.change-email', 'user.send-verification'], ...asOwner });
      assert.deepEqual(email.rows[0].changedFields, ['pendingEmail'], 'the login email itself is unchanged until verified');

      const change = await audited(
        () => userRoute.POST(req('/api/user?action=change-password', { method: 'POST', token: partnerToken, body: { currentPassword: passwords.partner, newPassword: passwords.changed } })),
        { action: 'user.change-password', status: 200, tables: ['User UPDATE'], ...asPartner });
      assert.equal(change.rows[0].recordId, partnerUser.id);
      passwords.partner = passwords.changed;
      partnerToken = change.res.cookies.get('auth_token').value; // older tokens are signed out
      const wrongCurrent = await silent(() => userRoute.POST(req('/api/user?action=change-password', { method: 'POST', token: partnerToken, body: { currentPassword: 'wrong-wrong', newPassword: 'whatever123' } })), 'change-password wrong current');
      assert.equal(wrongCurrent.status, 401);

      const del = await audited(
        () => userRoute.POST(req(`/api/user?action=delete-user&reason=${encodeURIComponent('Login no longer needed')}`, { method: 'POST', token: ownerToken, body: { userId: created.id } })),
        { action: 'user.delete', status: 200, ...asOwner });
      assert.ok(del.rows.some(r => r.tableName === 'User' && r.operation === 'DELETE' && r.recordId === created.id));
      assert.ok(del.rows.every(r => r.reason === 'Login no longer needed'), 'user.delete reason recorded');

      // Partner logins cannot manage users.
      const denied = await silent(() => userRoute.POST(req('/api/user?action=create-user', { method: 'POST', token: partnerToken, body: { name: 'x', email: `x-${tag}@test.invalid`, password: 'longenough1' } })), 'create-user by partner');
      assert.equal(denied.status, 403);
      sentMail.length = 0; // the verification mails above
    });

    await t.test('list-users: one commit per created partner login; rows land in the org the logins are for (two orgs)', async () => {
      // admin2 is a root admin of another org. Opening the user list as admin2 creates the missing
      // logins of the primary admin's partners; those audit rows belong to the primary admin's org
      // (actor stays admin2). One login failing must not roll back the others.
      const admin2Token = sign({ id: admin2.id, actorId: admin2.id, partnerId: null, email: admin2.email, role: 'admin' });
      const first = await prisma.partner.create({ data: { name: `Aa ${tag}`, createdById: owner.id } });
      const boom = await prisma.partner.create({ data: { name: `Ab boom ${tag}`, createdById: owner.id } });
      const last = await prisma.partner.create({ data: { name: `Ac ${tag}`, createdById: owner.id } });
      const fn = `test_boom_${tag.replace(/[^a-z0-9]/g, '')}`;
      await prisma.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN IF NEW."partnerId" = ${boom.id} THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $f$`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON "User" FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      try {
        const { rows } = await audited(
          () => userRoute.GET(req('/api/user?action=list-users', { token: admin2Token })),
          { action: 'user.create', status: 200, actor: admin2.id, owner: owner.id, partner: null, tables: ['User INSERT', 'User INSERT'] });
        assert.deepEqual(rows.map(r => r.newData.partnerId).sort(), [first.id, last.id].sort(), 'the other logins were created');
        assert.ok(rows.every(r => r.newData.dataOwnerId === owner.id));
        assert.notEqual(rows[0].txId, rows[1].txId, 'one transaction per login');
        assert.equal(await prisma.user.count({ where: { partnerId: boom.id } }), 0, 'the failed login rolled back alone');
        assert.equal(await prisma.auditLog.count({ where: { dataOwnerId: admin2.id, action: 'user.create', id: { gt: rows[0].id - 1n } } }), 0,
          'nothing landed in the viewer\'s org');
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON "User"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
      }
      // The next visit creates the one that failed.
      const retry = await audited(
        () => userRoute.GET(req('/api/user?action=list-users', { token: ownerToken })),
        { action: 'user.create', status: 200, tables: ['User INSERT'], ...asOwner });
      assert.equal(retry.rows[0].newData.partnerId, boom.id);
    });

    // ---------------- auth events ----------------
    const eventAfter = async (before) => {
      const rows = await rowsAfter(before);
      assert.equal(rows.length, 1, `one event row, got ${rows.map(r => r.action)}`);
      const [row] = rows;
      assert.equal(row.operation, 'EVENT');
      assert.equal(row.tableName, '_event');
      assert.equal(row.source, 'app');
      assert.ok(row.requestId);
      assert.equal(row.ip, '203.0.113.77');
      assert.equal(row.userAgent, UA);
      const text = JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      for (const pw of Object.values(passwords)) assert.ok(!text.includes(pw), 'no password in the event');
      assert.ok(!HASH.test(text), 'no password hash in the event');
      assert.ok(!/eyJ[\w-]+\.[\w-]+\./.test(text), 'no token in the event');
      assert.equal(row.newData?.password, undefined);
      return row;
    };
    const login = (body, token) => userRoute.POST(req('/api/user?action=login', { method: 'POST', body, token }));

    await t.test('login success: admin, partner by email, partner-login', async () => {
      let before = await maxAuditId();
      let res = await login({ email: `  ${admin2.email} `, password: passwords.admin2 });
      assert.equal(res.status, 200);
      let row = await eventAfter(before);
      assert.equal(row.action, 'auth.login');
      assert.equal(row.actorUserId, admin2.id);
      assert.equal(row.actorName, admin2.name);
      assert.equal(row.dataOwnerId, admin2.id);
      assert.equal(row.actorPartnerId, null);
      assert.deepEqual(row.newData, { email: admin2.email, role: 'admin' });

      // A stale session cookie of someone else does not leak into the event.
      before = await maxAuditId();
      res = await login({ email: partnerUser.email, password: passwords.partner }, ownerToken);
      assert.equal(res.status, 200);
      row = await eventAfter(before);
      assert.equal(row.action, 'auth.login');
      assert.equal(row.actorUserId, partnerUser.id);
      assert.equal(row.dataOwnerId, owner.id);
      assert.equal(row.actorPartnerId, partnerRow.id);
      assert.deepEqual(row.newData, { email: partnerUser.email, role: 'partner' });

      before = await maxAuditId();
      res = await userRoute.POST(req('/api/user?action=partner-login', { method: 'POST', body: { partnerId: partnerRow.id, password: passwords.partner } }));
      assert.equal(res.status, 200);
      row = await eventAfter(before);
      assert.equal(row.action, 'auth.partner-login');
      assert.equal(row.actorUserId, partnerUser.id);
      assert.equal(row.dataOwnerId, owner.id);
      assert.equal(row.actorPartnerId, partnerRow.id);
    });

    await t.test('login failures: no actor, org owner when the account exists, reason, identical responses, nothing typed stored', async () => {
      const snapshot = async (res) => ({
        status: res.status,
        body: await res.text(),
        headers: [...res.headers.entries()].filter(([k]) => k !== 'date').sort(),
      });

      let before = await maxAuditId();
      const unknown = await snapshot(await login({ email: `  nobody-${tag}@test.invalid  `, password: 'Whatever-1' }));
      let row = await eventAfter(before);
      assert.equal(row.action, 'auth.login.failed');
      assert.equal(row.actorUserId, null);
      assert.equal(row.actorName, null);
      assert.equal(row.actorPartnerId, null);
      assert.equal(row.dataOwnerId, null);
      assert.deepEqual(row.newData, { reason: 'unknown-user' }, 'an identifier that matched no account is not stored');

      before = await maxAuditId();
      const wrong = await snapshot(await login({ email: admin2.email, password: 'Whatever-1' }));
      row = await eventAfter(before);
      assert.equal(row.action, 'auth.login.failed');
      assert.equal(row.actorUserId, null);
      assert.equal(row.dataOwnerId, admin2.id, 'the org of the targeted account sees the attempt');
      assert.deepEqual(row.newData, { email: admin2.email, reason: 'bad-password' });

      // Matched by display name (any case): the account's email from the DB is stored, not the typed name.
      before = await maxAuditId();
      const byName = await snapshot(await login({ email: `  ${partnerUser.name.toUpperCase()} `, password: 'Whatever-1' }));
      row = await eventAfter(before);
      assert.deepEqual(row.newData, { email: partnerUser.email, reason: 'bad-password' });
      assert.ok(!JSON.stringify(row.newData).includes(partnerUser.name.toUpperCase()), 'typed name not stored');
      assert.deepEqual(byName, unknown);

      assert.deepEqual(wrong, unknown, 'unknown account and wrong password get byte-identical responses');
      assert.equal(unknown.status, 401);

      before = await maxAuditId();
      const wrongPartner = await snapshot(await login({ email: partnerUser.email, password: 'Whatever-1' }));
      row = await eventAfter(before);
      assert.equal(row.dataOwnerId, owner.id, 'partner login attempts belong to the owner org');
      assert.equal(row.actorPartnerId, null);
      assert.deepEqual(wrongPartner, unknown);

      // A long unknown identifier is not stored at all.
      before = await maxAuditId();
      await login({ email: `${'a'.repeat(300)}@test.invalid`, password: 'Whatever-1' });
      row = await eventAfter(before);
      assert.deepEqual(row.newData, { reason: 'unknown-user' });

      // The password typed is never stored, even when it is a real one for another account.
      before = await maxAuditId();
      await login({ email: `nobody-${tag}@test.invalid`, password: passwords.owner });
      row = await eventAfter(before);
      assert.ok(!JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(passwords.owner));

      // A password typed into the identifier box (matches no account) is not stored either.
      before = await maxAuditId();
      const swapped = await snapshot(await login({ email: passwords.owner, password: 'owner@test.invalid' }));
      row = await eventAfter(before);
      assert.deepEqual(row.newData, { reason: 'unknown-user' });
      assert.ok(!JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(passwords.owner), 'password typed as identifier is not stored');
      assert.deepEqual(swapped, unknown);

      // Partner-login failures.
      before = await maxAuditId();
      const pUnknown = await snapshot(await userRoute.POST(req('/api/user?action=partner-login', { method: 'POST', body: { partnerId: 99999999, password: 'Whatever-1' } })));
      row = await eventAfter(before);
      assert.equal(row.action, 'auth.partner-login.failed');
      assert.equal(row.actorUserId, null);
      assert.equal(row.dataOwnerId, null);
      assert.deepEqual(row.newData, { reason: 'unknown-user' });
      before = await maxAuditId();
      const pWrong = await snapshot(await userRoute.POST(req('/api/user?action=partner-login', { method: 'POST', body: { partnerId: partnerRow.id, password: 'Whatever-1' } })));
      row = await eventAfter(before);
      assert.equal(row.dataOwnerId, owner.id);
      assert.deepEqual(row.newData, { email: partnerUser.email, reason: 'bad-password' }, 'the matched login\'s email from the DB');
      assert.deepEqual(pWrong, pUnknown);
      assert.deepEqual(pWrong, unknown, 'same 401 as the email login');

      // Missing fields: a 400 before any credential check, not a login attempt.
      const missing = await silent(() => login({ email: admin2.email }), 'login without password');
      assert.equal(missing.status, 400);
    });

    await t.test('logout: actor from the token before it is cleared; no session -> no event', async () => {
      for (const [token, ids] of [[ownerToken, asOwner], [partnerToken, asPartner]]) {
        const before = await maxAuditId();
        const res = await userRoute.POST(req('/api/user?action=logout', { method: 'POST', token }));
        assert.equal(res.status, 200);
        assert.match(res.headers.get('set-cookie') || '', /auth_token=;/, 'cookie cleared');
        const row = await eventAfter(before);
        assert.equal(row.action, 'auth.logout');
        assert.equal(row.actorUserId, ids.actor);
        assert.equal(row.dataOwnerId, ids.owner);
        assert.equal(row.actorPartnerId, ids.partner);
      }
      const anon = await silent(() => userRoute.POST(req('/api/user?action=logout', { method: 'POST' })), 'logout without session');
      assert.equal(anon.status, 200);
    });

    // ---------------- exports ----------------
    await t.test('exports: members, dashboard, dashboard email (GET and POST): one event each, no row data', async () => {
      const m1 = await prisma.globalMember.create({ data: { name: `Exp1 ${tag}`, contact: '9111111111', createdById: owner.id } });
      const m2 = await prisma.globalMember.create({ data: { name: `Exp2 ${tag}`, contact: '9222222222', createdById: owner.id } });

      const exp = await audited(
        () => membersExport.POST(req('/api/members/export', { method: 'POST', token: partnerToken, body: { memberIds: [m1.id, String(m2.id)] } })),
        { action: 'export.members', status: 200, tables: ['_event EVENT'], ...asPartner });
      assert.deepEqual(exp.rows[0].newData, { format: 'xlsx', count: 2, memberIds: [m1.id, m2.id].sort((a, b) => a - b) });
      assert.ok(!JSON.stringify(exp.rows[0].newData).includes('9111111111'), 'no member data in the event');
      // Nothing found: 404, no event.
      await silent(() => membersExport.POST(req('/api/members/export', { method: 'POST', token: ownerToken, body: { memberIds: [99999999] } })), 'export.members none found');

      const dash = await audited(
        () => dashboardRoute.GET(req('/api/dashboard/consolidated?action=export&duration=monthly&limit=3', { token: ownerToken })),
        { action: 'export.dashboard', status: 200, tables: ['_event EVENT'], ...asOwner });
      const d = dash.rows[0].newData;
      assert.equal(d.format, 'xlsx'); assert.equal(d.duration, 'monthly'); assert.equal(d.limit, 3); assert.equal(d.period, null);
      assert.ok(d.startDate && d.endDate);

      const single = await audited(
        () => dashboardRoute.GET(req('/api/dashboard/consolidated?action=export&duration=single&period=Nov%202026&startDate=2026-11-01&endDate=2026-11-30', { token: partnerToken })),
        { action: 'export.dashboard', status: 200, tables: ['_event EVENT'], ...asPartner });
      assert.equal(single.rows[0].newData.period, 'Nov 2026');

      const mailsBefore = sentMail.length;
      const getMail = await audited(
        () => dashboardRoute.GET(req('/api/dashboard/consolidated?action=email-export&duration=weekly&limit=2', { token: ownerToken })),
        { action: 'export.dashboard-email', status: 200, tables: ['_event EVENT'], ...asOwner });
      assert.deepEqual(
        { ...getMail.rows[0].newData, startDate: undefined, endDate: undefined },
        { format: 'xlsx', method: 'GET', duration: 'weekly', limit: 2, period: null, recipientCount: 1, recipients: ['test@example.invalid'], startDate: undefined, endDate: undefined });

      const postMail = await audited(
        () => dashboardRoute.POST(req('/api/dashboard/consolidated?action=email-export', { method: 'POST', token: partnerToken, body: { duration: 'monthly', limit: 1, recipients: ['a@example.invalid', 'b@example.invalid'], customMessage: 'hello' } })),
        { action: 'export.dashboard-email', status: 200, tables: ['_event EVENT'], ...asPartner });
      assert.equal(postMail.rows[0].newData.method, 'POST');
      assert.equal(postMail.rows[0].newData.recipientCount, 2);
      assert.deepEqual(postMail.rows[0].newData.recipients, ['a@example.invalid', 'b@example.invalid']);
      assert.equal(postMail.rows[0].newData.customMessage, undefined);

      assert.equal(sentMail.length, mailsBefore + 2, 'mail went to the in-process stub only');
      for (const mail of sentMail) assert.ok(String(mail.to).split(', ').every(a => a.endsWith('@example.invalid')));
    });

    await t.test('no password hash or test password anywhere in AuditLog', async () => {
      const [{ hashes }] = await prisma.$queryRaw`SELECT count(*)::int AS hashes FROM "AuditLog"
        WHERE coalesce("oldData"::text, '') ~ '\\$2[aby]\\$[0-9][0-9]\\$' OR coalesce("newData"::text, '') ~ '\\$2[aby]\\$[0-9][0-9]\\$'`;
      assert.equal(hashes, 0);
      for (const pw of Object.values(passwords)) {
        const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM "AuditLog" WHERE "oldData"::text LIKE ${'%' + pw + '%'} OR "newData"::text LIKE ${'%' + pw + '%'}`;
        assert.equal(n, 0, 'plain password never stored');
      }
      const [{ users }] = await prisma.$queryRaw`SELECT count(*)::int AS users FROM "AuditLog" WHERE "tableName" = 'User' AND "operation" <> 'EVENT'
        AND (("oldData" IS NOT NULL AND "oldData"->>'password' <> '[redacted]') OR ("newData" IS NOT NULL AND "newData"->>'password' <> '[redacted]'))`;
      assert.equal(users, 0, 'every User row has its password redacted');
    });
  } finally {
    await prisma.$disconnect();
  }
});
