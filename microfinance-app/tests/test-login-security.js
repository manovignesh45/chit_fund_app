// node tests/test-login-security.js [--integration]
// Sign-in hardening: where the login page may send people (lib/safeRedirect.ts), the pause after
// repeated wrong passwords (lib/loginThrottle.ts), and, with --integration (TEST_DATABASE_URL =
// a THROWAWAY local database with every migration applied), the login route itself.
const integration = process.argv.includes('--integration');
const DB_URL = process.env.TEST_DATABASE_URL;
if (integration && (!DB_URL || !['localhost', '127.0.0.1'].includes(new URL(DB_URL).hostname))) {
  throw new Error('TEST_DATABASE_URL must be a throwaway database on localhost');
}
Object.assign(process.env, {
  DATABASE_URL: integration ? DB_URL : 'postgresql://nobody@127.0.0.1:1/unit_tests_have_no_db',
  JWT_SECRET: 'login-security-test-secret',
  TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' }),
});
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { safeRedirectPath } = require('../lib/safeRedirect');
const throttle = require('../lib/loginThrottle');
const { beginAttempt, clearAttempts, attemptKey, accountKey, createDevice, FREE_ATTEMPTS, MAX_PAUSE_MS, DEVICE_COOKIE } = throttle;

test('safeRedirectPath: only pages of this site', () => {
  const O = 'https://app.test';
  for (const ok of ['/loans', '/loans/5?tab=dues#x', '/dashboard?next=https://evil.test']) assert.equal(safeRedirectPath(ok, O), ok);
  for (const bad of [null, undefined, '', 'https://evil.test', 'HTTPS://evil.test/x', '//evil.test', '/\\evil.test', '\\\\evil.test', '/\t/evil.test', '/\n/evil.test',
    '/.//evil.test', '/x/..//evil.test', 'javascript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'loans', `${O}.evil.test`, `${O}/loans`]) {
    assert.equal(safeRedirectPath(bad, O), '/dashboard', JSON.stringify(bad));
  }
});

test('pause: after 5 wrong passwords, doubling to 15 minutes, never extended by attempts during it', () => {
  const key = 'account:unit';
  let now = 1_000_000;
  for (let i = 0; i < FREE_ATTEMPTS; i++) assert.equal(beginAttempt(key, now), true, `attempt ${i + 1}`);
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    const end = now + minutes * 60_000;
    for (let t = now; t < end; t += 10_000) assert.equal(beginAttempt(key, t), false, `paused for ${minutes} min`);
    assert.equal(beginAttempt(key, end - 1), false);
    assert.equal(beginAttempt(key, end), true, `ends after ${minutes} min`);
    now = end;
  }
  assert.equal(MAX_PAUSE_MS, 15 * 60_000);
  clearAttempts(key);
  assert.equal(beginAttempt(key, now), true, 'cleared by a right password');
  // A few old mistakes are forgotten after an hour.
  for (let i = 0; i < FREE_ATTEMPTS - 2; i++) beginAttempt(key, now);
  now += 61 * 60_000;
  for (let i = 0; i < FREE_ATTEMPTS; i++) assert.equal(beginAttempt(key, now), true);
  assert.equal(beginAttempt(key, now), false);
});

test('device cookie: only a signed one, for the same account, has its own count', () => {
  const device = createDevice(7);
  assert.match(attemptKey(7, device), /^device:7\./);
  assert.notEqual(attemptKey(7, device), attemptKey(7, createDevice(7)), 'one count per browser');
  const [id, uuid, signature] = device.split('.');
  for (const bad of [undefined, '', 'x', '7', `7.${uuid}`, `7.other.${signature}`, `7.${uuid}.x`, `8.${uuid}.${signature}`, createDevice(8), `${id}.${uuid}.${signature}x`]) {
    assert.equal(attemptKey(7, bad), accountKey(7), String(bad));
  }
  assert.equal(attemptKey(8, `8.${uuid}.${signature}`), accountKey(8), 'cannot be moved to another account');
});

test('login route', { skip: !integration }, async (t) => {
  const { NextRequest } = require('next/server');
  const bcrypt = require('bcrypt');
  const { randomUUID } = require('node:crypto');
  const prisma = require('../lib/prisma').default;
  const route = require('../app/api/user/route');
  t.after(() => prisma.$disconnect());
  const tag = randomUUID().slice(0, 8);
  const admin = await prisma.user.create({ data: { name: `Sec ${tag}`, email: `sec-${tag}@corp.test`, password: await bcrypt.hash('Right-pass-1', 4), role: 'admin' } });
  const partner = await prisma.user.create({ data: { name: `Par ${tag}`, email: `par-${tag}@corp.test`, password: await bcrypt.hash('Right-pass-1', 4), role: 'partner', dataOwnerId: admin.id } });
  const post = (action, body, cookie) => route.POST(new NextRequest(`https://app.test/api/user?action=${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://app.test', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  }));
  const login = (email, password, cookie) => post('login', { email, password }, cookie);
  const answer = async (res) => [res.status, await res.text(), [...res.headers].filter(([k]) => k !== 'date').sort()];
  const lastReason = async () => (await prisma.auditLog.findFirst({ where: { dataOwnerId: admin.id, action: 'auth.login.failed' }, orderBy: { id: 'desc' } })).newData.reason;

  await t.test('the partner list and sign-in by partner id are gone', async () => {
    const list = await route.GET(new NextRequest('https://app.test/api/user?action=login-partners'));
    assert.equal(list.status, 400);
    assert.ok(!(await list.text()).includes('partners'));
    assert.equal((await post('partner-login', { partnerId: 1, password: 'x' })).status, 400);
  });

  await t.test('strangers are paused, even many at once; a known browser is not', async () => {
    const good = await login(admin.email, 'Right-pass-1');
    assert.equal(good.status, 200);
    const cookie = good.cookies.get(DEVICE_COOKIE);
    assert.ok(cookie.httpOnly && cookie.sameSite === 'strict' && cookie.path === '/api/user');

    const unknown = await answer(await login(`nobody-${tag}@corp.test`, 'x'));
    // Twenty guesses at once: five are checked, no more.
    const results = await Promise.all(Array.from({ length: 20 }, () => login(admin.email, 'Wrong-pass')));
    for (const res of results) assert.deepEqual(await answer(res), unknown, 'same answer as for an unknown account');
    assert.deepEqual(await answer(await login(admin.email, 'Right-pass-1')), unknown, 'paused: refused even with the right password');
    assert.equal(await lastReason(), 'too-many-attempts');
    assert.equal(await prisma.auditLog.count({ where: { dataOwnerId: admin.id, action: 'auth.login.failed', newData: { path: ['reason'], equals: 'bad-password' } } }), FREE_ATTEMPTS);

    const known = await login(admin.email, 'Right-pass-1', `${DEVICE_COOKIE}=${cookie.value}`);
    assert.equal(known.status, 200, 'the real user still gets in on their own browser');
    assert.equal((await login(admin.email, 'Right-pass-1')).status, 401, 'which does not end the pause for strangers');
    assert.equal((await login(partner.email, 'Right-pass-1')).status, 200, 'other accounts are not affected');

    // The known browser has a limit of its own.
    for (let i = 0; i < FREE_ATTEMPTS; i++) await login(admin.email, 'Wrong-pass', `${DEVICE_COOKIE}=${cookie.value}`);
    assert.equal((await login(admin.email, 'Right-pass-1', `${DEVICE_COOKIE}=${cookie.value}`)).status, 401);
  });

  await t.test('the device cookie is not a session', async () => {
    const device = createDevice(admin.id);
    const me = await route.GET(new NextRequest('https://app.test/api/user?action=me', { headers: { cookie: `auth_token=${device}; ${DEVICE_COOKIE}=${device}` } }));
    assert.equal(me.status, 401);
  });

  await t.test('using a password link ends the pause', async () => {
    for (let i = 0; i < FREE_ATTEMPTS; i++) await login(partner.email, 'Wrong-pass');
    assert.equal((await login(partner.email, 'Right-pass-1')).status, 401);
    const { createLink } = require('../lib/accountLinks');
    assert.equal((await post('set-password', { token: await createLink(partner.id, 'set-password', null), newPassword: 'New-pass-12' })).status, 200);
    assert.equal((await login(partner.email, 'New-pass-12')).status, 200);
  });
});
