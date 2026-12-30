// node tests/test-account-links.js --integration   (TEST_DATABASE_URL=<throwaway database>)
//
// Partner email change + verification, password links, ending sessions, and the rules that keep the
// superadmin account out of the web API. Calls the real route handlers against a THROWAWAY
// PostgreSQL database that has every migration applied. Never sends mail (nodemailer is stubbed).
if (!process.argv.includes('--integration')) {
  console.log('test-account-links: integration-only, run with --integration (and TEST_DATABASE_URL=<throwaway db>)');
  process.exit(0);
}
const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL || !['localhost', '127.0.0.1'].includes(new URL(DB_URL).hostname)) {
  throw new Error('TEST_DATABASE_URL must be a throwaway database on localhost');
}
// Set before anything loads, so Prisma's .env loader cannot fill in real settings.
Object.assign(process.env, {
  DATABASE_URL: DB_URL, JWT_SECRET: 'account-links-test-secret', APP_URL: '',
  TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' }),
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_SECURE: 'false', SMTP_USER: 'x', SMTP_PASS: 'x', SMTP_FROM_NAME: 'Test',
});
const mails = [];
let mailFails = false;
require('nodemailer').createTransport = () => ({
  verify: async () => { if (mailFails) throw new Error('smtp down'); return true; },
  sendMail: async (mail) => { mails.push(mail); return { messageId: 'stub' }; },
});
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const log = console.log;
console.log = (...a) => { if (!String(a[0]).startsWith('Email sent')) log(...a); };
const error = console.error;
console.error = (...a) => { if (!/^Error (sending|decoding)/.test(String(a[0]))) error(...a); };

const prisma = require('../lib/prisma').default;
const userRoute = require('../app/api/user/route');
const partnerRoute = require('../app/api/partners/[id]/route');
const { findUserByEmailOrUsername } = require('../lib/partnerLogins');

const tag = randomUUID().slice(0, 8);
const ORIGIN = 'https://chit.test';
const request = (path, { method = 'POST', token, body } = {}) => new NextRequest(`${ORIGIN}${path}`, {
  method,
  headers: { origin: ORIGIN, 'content-type': 'application/json', ...(token ? { cookie: `auth_token=${token}` } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
async function call(action, body, token) {
  const res = await userRoute.POST(request(`/api/user?action=${action}`, { body, token }));
  return { status: res.status, body: await res.json(), cookie: res.cookies.get('auth_token')?.value };
}
const me = async (token) => (await userRoute.GET(request('/api/user?action=me', { method: 'GET', token }))).status;
const tokenIn = (text) => /\/account-link#([\w-]+)/.exec(text)[1];
const lastMail = () => mails[mails.length - 1];
const fresh = (id) => prisma.user.findUnique({ where: { id } });

test('account links', async (t) => {
  const PW = 'Admin-pass-1234';
  // findUserByEmailOrUsername resolves usernames through the first superadmin: use it if there is one.
  const admin = await prisma.user.create({ data: { name: `Admin ${tag}`, email: `admin-${tag}@corp.test`, password: await bcrypt.hash(PW, 4), role: 'admin' } });
  const other = await prisma.user.create({ data: { name: `Other ${tag}`, email: `other-${tag}@corp.test`, password: 'x', role: 'admin' } });
  const partner = await prisma.partner.create({ data: { name: `Mano V${tag}`, createdById: admin.id } });
  const login = await prisma.user.create({ data: { name: partner.name, email: `manov${tag}@corp.test`, password: await bcrypt.hash('Old-pass-1', 4), role: 'partner', dataOwnerId: admin.id, partnerId: partner.id } });
  const adminToken = (await call('login', { email: admin.email, password: PW })).cookie;
  const signIn = async (email, password) => call('login', { email, password });
  const real = `mano.real_${tag}@mail.test`;
  t.after(() => prisma.$disconnect());

  await t.test('only the superadmin can change an email or make a link, and only for their own partners', async () => {
    const partnerToken = (await signIn(login.email, 'Old-pass-1')).cookie;
    for (const [action, body] of [['change-email', { userId: login.id, email: real }], ['password-link', { userId: login.id, delivery: 'copy' }], ['create-user', { name: 'x', email: real }]]) {
      assert.equal((await call(action, body)).status, 403, `${action} signed out`);
      assert.equal((await call(action, body, partnerToken)).status, 403, `${action} as partner`);
    }
    for (const id of [admin.id, other.id, 999999999, 'x']) {
      assert.equal((await call('password-link', { userId: id, delivery: 'copy' }, adminToken)).status, 404, `password-link for ${id}`);
      assert.equal((await call('change-email', { userId: id, email: real }, adminToken)).status, 404, `change-email for ${id}`);
    }
    assert.equal(await prisma.accountLink.count({ where: { userId: { in: [admin.id, other.id, login.id] } } }), 0);
  });

  await t.test('the web API cannot create a superadmin or change its password', async () => {
    assert.equal((await call('create-user', { name: 'x', email: `x-${tag}@mail.test`, password: 'longenough1', role: 'admin' }, adminToken)).status, 400);
    assert.equal((await call('change-password', { currentPassword: PW, newPassword: 'Another-pass-1' }, adminToken)).status, 403);
    assert.equal((await call('set-user-password', { userId: login.id, newPassword: 'Another-pass-1' }, adminToken)).status, 400, 'action is gone');
    // Even a link row for the superadmin (written straight to the database) does not work.
    const { createLink } = require('../lib/accountLinks');
    const token = await createLink(admin.id, 'set-password', null);
    assert.equal((await call('set-password', { token, newPassword: 'Another-pass-1' })).status, 410);
    assert.equal((await signIn(admin.email, PW)).status, 200);
  });

  await t.test('a new email is used only after the partner confirms it from the mail', async () => {
    assert.equal((await call('change-email', { userId: login.id, email: 'a@b.test, c@d.test' }, adminToken)).status, 400);
    assert.equal((await call('change-email', { userId: login.id, email: admin.email.toUpperCase() }, adminToken)).status, 409);
    assert.equal((await call('password-link', { userId: login.id, delivery: 'email' }, adminToken)).status, 400, 'no mail to an unverified address');

    const res = await call('change-email', { userId: login.id, email: ` ${real.toUpperCase()} ` }, adminToken);
    assert.deepEqual([res.status, res.body], [200, { email: real, verified: false, verificationSent: true }]);
    assert.ok(!JSON.stringify(res.body).includes('account-link'), 'the link is not shown to the admin');
    assert.equal(lastMail().to, real);
    let user = await fresh(login.id);
    assert.deepEqual([user.email, user.pendingEmail, user.emailVerifiedAt], [login.email, real, null]);
    assert.equal((await signIn(login.email, 'Old-pass-1')).status, 200, 'the old login works meanwhile');

    const token = tokenIn(lastMail().text);
    assert.ok(lastMail().html.includes(token));
    assert.equal(await prisma.accountLink.count({ where: { tokenHash: token } }), 0, 'only a hash is stored');
    assert.equal((await call('set-password', { token, newPassword: 'Another-pass-1' })).status, 410, 'wrong purpose');
    for (let i = 0; i < 2; i++) assert.deepEqual((await call('link-info', { token })).body, { purpose: 'verify-email', name: login.name, email: real });

    // Resending replaces the first link.
    await call('change-email', { userId: login.id, email: real }, adminToken);
    assert.equal((await call('verify-email', { token })).status, 410, 'replaced');
    const second = tokenIn(lastMail().text);
    const both = await Promise.all([call('verify-email', { token: second }), call('verify-email', { token: second })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 410], 'works once');
    user = await fresh(login.id);
    assert.deepEqual([user.email, user.pendingEmail, !!user.emailVerifiedAt], [real, null, true]);
  });

  await t.test('after the change: signs in with the real email (any case), not the made-up one', async () => {
    assert.equal((await signIn(real.toUpperCase(), 'Old-pass-1')).status, 200);
    assert.equal((await signIn(login.email, 'Old-pass-1')).status, 401);
    assert.equal((await findUserByEmailOrUsername(partner.name.toLowerCase()))?.id, login.id, 'display name');
    const first = await prisma.user.findFirst({ where: { role: 'admin', dataOwnerId: null }, orderBy: { id: 'asc' } });
    if (first.id === admin.id) assert.equal((await findUserByEmailOrUsername(`manov${tag}`))?.id, login.id, 'username without the space');
  });

  await t.test('a password link sets the password once and signs every device out', async () => {
    const session = (await signIn(real, 'Old-pass-1')).cookie;
    assert.equal(await me(session), 200);
    const copied = await call('password-link', { userId: login.id, delivery: 'copy' }, adminToken);
    assert.ok(copied.body.url.startsWith(`${ORIGIN}/account-link#`));
    const old = tokenIn(copied.body.url);
    const mailed = await call('password-link', { userId: login.id, delivery: 'email' }, adminToken);
    assert.deepEqual(mailed.body, { expiresInHours: 24, email: real });
    assert.equal(lastMail().to, real);
    const token = tokenIn(lastMail().text);
    assert.equal((await call('set-password', { token: old, newPassword: 'New-pass-12' })).status, 410, 'replaced');
    assert.equal((await call('set-password', { token, newPassword: 'short' })).status, 400);
    assert.equal(await me(session), 200, 'nothing changed yet');

    const both = await Promise.all([call('set-password', { token, newPassword: 'New-pass-12' }), call('set-password', { token, newPassword: 'New-pass-12' })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 410], 'works once');
    assert.equal(both.find((r) => r.status === 200).cookie, undefined, 'does not sign in');
    assert.equal(await me(session), 401, 'signed out');
    assert.equal((await signIn(real, 'Old-pass-1')).status, 401);
    assert.equal((await signIn(real, 'New-pass-12')).status, 200);
  });

  await t.test('expired links, links for an address that has changed, and deactivated partners', async () => {
    const link = async (delivery) => {
      const res = await call('password-link', { userId: login.id, delivery }, adminToken);
      return tokenIn(res.body.url ?? lastMail().text);
    };
    let token = await link('copy');
    await prisma.accountLink.updateMany({ where: { userId: login.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await call('link-info', { token })).status, 410, 'expired');
    for (const bad of [undefined, '', 5, {}, 'x'.repeat(5000)]) assert.equal((await call('link-info', { token: bad })).status, 410);

    token = await link('email');
    await prisma.user.update({ where: { id: login.id }, data: { email: `later-${tag}@mail.test` } });
    assert.equal((await call('set-password', { token, newPassword: 'New-pass-13' })).status, 410, 'mailed to an address no longer used');
    await prisma.user.update({ where: { id: login.id }, data: { email: real } });

    token = await link('copy');
    const session = (await signIn(real, 'New-pass-12')).cookie;
    const patch = (isActive) => partnerRoute.PATCH(request(`/api/partners/${partner.id}`, { method: 'PATCH', token: adminToken, body: { isActive } }), { params: { id: String(partner.id) } });
    assert.equal((await patch(false)).status, 200);
    assert.equal(await me(session), 401, 'deactivated: signed out');
    assert.equal((await call('set-password', { token, newPassword: 'New-pass-13' })).status, 410);
    assert.equal((await call('password-link', { userId: login.id, delivery: 'copy' }, adminToken)).status, 400);
    assert.equal((await patch(true)).status, 200);
  });

  await t.test('partner changes their own password: this device stays signed in, others and open links end', async () => {
    const [here, there] = [(await signIn(real, 'New-pass-12')).cookie, (await signIn(real, 'New-pass-12')).cookie];
    const token = tokenIn((await call('password-link', { userId: login.id, delivery: 'copy' }, adminToken)).body.url);
    const res = await call('change-password', { currentPassword: 'New-pass-12', newPassword: 'Mine-pass-1' }, here);
    assert.equal(res.status, 200);
    assert.equal(await me(res.cookie), 200);
    assert.equal(await me(there), 401);
    assert.equal((await call('link-info', { token })).status, 410);
  });

  await t.test('mail failure: the email is kept to retry, and the link can still be shared', async () => {
    mailFails = true;
    const next = `next-${tag}@mail.test`;
    assert.deepEqual((await call('change-email', { userId: login.id, email: next }, adminToken)).body, { email: next, verified: false, verificationSent: false });
    assert.equal((await call('password-link', { userId: login.id, delivery: 'email' }, adminToken)).status, 502);
    mailFails = false;
    // Entering the verified address again cancels the change.
    assert.equal((await call('change-email', { userId: login.id, email: real }, adminToken)).body.verified, true);
    assert.equal((await fresh(login.id)).pendingEmail, null);
  });

  await t.test('a created login has no password, and a deleted one is signed out', async () => {
    const email = `new-${tag}@mail.test`;
    const created = await call('create-user', { name: `New ${tag}`, email, partnerId: null, role: 'partner' }, adminToken);
    assert.deepEqual([created.status, created.body.verificationSent, lastMail().to], [201, true, email]);
    const token = tokenIn((await call('password-link', { userId: created.body.id, delivery: 'copy' }, adminToken)).body.url);
    assert.equal((await call('set-password', { token, newPassword: 'First-pass-1' })).status, 200);
    const session = (await signIn(email, 'First-pass-1')).cookie;
    assert.equal(await me(session), 200);
    const del = await userRoute.POST(request('/api/user?action=delete-user&reason=No+longer+needed', { token: adminToken, body: { userId: created.body.id } }));
    assert.equal(del.status, 200);
    assert.equal(await me(session), 401);
  });

  await t.test('sessions from before this change (no version in the token) go on until a reset', async () => {
    const before = jwt.sign({ id: admin.id, actorId: admin.id, partnerId: null, email: admin.email, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    assert.equal(await me(before), 200);
  });

  await t.test('audit log: who did it, and no token, link or password', async () => {
    const rows = await prisma.auditLog.findMany({ where: { OR: [{ dataOwnerId: admin.id }, { actorUserId: admin.id }] }, orderBy: { id: 'asc' } });
    assert.deepEqual(rows.filter((r) => r.action?.startsWith('user.') && r.source !== 'app'), []);
    const verified = rows.find((r) => r.action === 'user.verify-email');
    assert.equal(verified.actorUserId, login.id);
    assert.ok(rows.some((r) => r.action === 'user.reset-password' && r.actorUserId === login.id));
    assert.ok(rows.some((r) => r.action === 'user.password-link' && r.actorUserId === admin.id));
    const text = JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
    assert.ok(!/account-link#|\$2b\$|-pass-1/.test(text));
  });
});
