// node tests/test-two-step.js [--integration]
// Two-step login of the superadmin (lib/twoStep.ts): the codes themselves (RFC 6238), and, with
// --integration (TEST_DATABASE_URL = a THROWAWAY local database with every migration applied),
// setup, signing in, remembered devices and the ways around it, through the real route handlers.
const integration = process.argv.includes('--integration');
const DB_URL = process.env.TEST_DATABASE_URL;
if (integration && (!DB_URL || !['localhost', '127.0.0.1'].includes(new URL(DB_URL).hostname))) {
  throw new Error('TEST_DATABASE_URL must be a throwaway database on localhost');
}
Object.assign(process.env, {
  DATABASE_URL: integration ? DB_URL : 'postgresql://nobody@127.0.0.1:1/unit_tests_have_no_db',
  JWT_SECRET: 'two-step-test-secret',
  TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' }),
});
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { base32, totp, matchTotp, encryptSecret, decryptSecret, createChallenge, createTrustedDevice, isTrustedDevice, isChallengeFor, challengeUserId } = require('../lib/twoStep');

const RFC = Buffer.from('12345678901234567890');
const unbase32 = (text) => {
  const bits = [...text].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
};
const stepNow = () => Math.floor(Date.now() / 30000);

test('codes match RFC 6238', () => {
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
    assert.equal(totp(RFC, Math.floor(seconds / 30)), code);
    assert.equal(matchTotp(RFC, code, seconds * 1000), Math.floor(seconds / 30));
    assert.equal(matchTotp(RFC, code, (seconds + 30) * 1000), Math.floor(seconds / 30), 'one step late');
    assert.equal(matchTotp(RFC, code, (seconds + 60) * 1000), null, 'two steps late');
  }
  assert.equal(base32(RFC), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
});

test('the secret is encrypted, and a changed value is refused', () => {
  const stored = encryptSecret(RFC);
  assert.ok(!Buffer.from(stored, 'base64').includes(RFC));
  assert.notEqual(stored, encryptSecret(RFC));
  assert.deepEqual(decryptSecret(stored), RFC);
  const raw = Buffer.from(stored, 'base64'); raw[raw.length - 1] ^= 1;
  assert.throws(() => decryptSecret(raw.toString('base64')));
});

test('cookies hold only for their purpose, login, session version and setup', () => {
  const user = { id: 7, sessionVersion: 3 }, on = new Date(1000);
  const trusted = createTrustedDevice(user, on), challenge = createChallenge(user, on);
  assert.equal(isTrustedDevice(trusted, user, on), true);
  assert.equal(isChallengeFor(challenge, user, on), true);
  assert.equal(isTrustedDevice(challenge, user, on), false, 'a challenge is not a trusted device');
  assert.equal(challengeUserId(trusted), null);
  assert.equal(isTrustedDevice(trusted, { ...user, id: 8 }, on), false);
  assert.equal(isTrustedDevice(trusted, { ...user, sessionVersion: 4 }, on), false, 'after a password reset');
  assert.equal(isTrustedDevice(trusted, user, new Date(2000)), false, 'after setting it up again');
  for (const bad of [undefined, '', '.', 'x.y', trusted.replace(/^7/, '8'), `${trusted}x`]) assert.equal(isTrustedDevice(bad, user, on), false);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 29 * 86400_000; assert.equal(isTrustedDevice(trusted, user, on), true, '29 days');
    Date.now = () => realNow() + 31 * 86400_000; assert.equal(isTrustedDevice(trusted, user, on), false, '31 days');
    Date.now = () => realNow() + 6 * 60_000; assert.equal(isChallengeFor(challenge, user, on), false, '6 minutes');
  } finally { Date.now = realNow; }
});

test('setup and sign-in', { skip: !integration }, async (t) => {
  const { NextRequest } = require('next/server');
  const bcrypt = require('bcrypt');
  const { randomUUID } = require('node:crypto');
  const prisma = require('../lib/prisma').default;
  const route = require('../app/api/user/route');
  t.after(() => prisma.$disconnect());
  const tag = randomUUID().slice(0, 8);
  const PW = 'Right-pass-1';
  const admin = await prisma.user.create({ data: { name: `Two ${tag}`, email: `two-${tag}@corp.test`, password: await bcrypt.hash(PW, 4), role: 'admin' } });
  const partner = await prisma.user.create({ data: { name: `Par ${tag}`, email: `par2-${tag}@corp.test`, password: await bcrypt.hash(PW, 4), role: 'partner', dataOwnerId: admin.id } });

  /** A browser: keeps cookies between calls. */
  const browser = () => {
    const jar = new Map();
    const send = async (method, action, body) => {
      const headers = { origin: 'https://app.test', 'content-type': 'application/json', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
      const res = await route[method](new NextRequest(`https://app.test/api/user?action=${action}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }));
      for (const c of res.cookies.getAll()) { if (c.maxAge === 0) jar.delete(c.name); else jar.set(c.name, c.value); }
      return { status: res.status, body: await res.json() };
    };
    return { jar, post: (a, b) => send('POST', a, b), get: (a) => send('GET', a), login: (pw = PW, email = admin.email) => send('POST', 'login', { email, password: pw }) };
  };
  let secret;
  // Each code works once, so a test that needs another moves the last-used step back.
  const nextCode = async () => { await prisma.twoStep.update({ where: { userId: admin.id }, data: { lastStep: 0 } }); return totp(secret, stepNow()); };
  const main = browser();
  let backupCodes;

  await t.test('only the superadmin can set it up, and only with the password', async () => {
    const other = browser();
    await other.login(PW, partner.email);
    for (const who of [browser(), other]) {
      assert.equal((await who.get('two-step')).status, 403);
      assert.equal((await who.post('two-step-setup', { password: PW })).status, 403);
      assert.equal((await who.post('two-step-enable', { code: '000000' })).status, 403);
    }
    await main.login();
    assert.deepEqual((await main.get('two-step')).body, { enabledAt: null, backupCodesLeft: 0 });
    assert.equal((await main.post('two-step-setup', { password: 'wrong' })).status, 400);
    assert.equal((await main.post('two-step-setup', {})).status, 400);
    assert.equal((await main.post('two-step-enable', { code: '000000' })).status, 400, 'nothing to finish');
  });

  await t.test('turned on with a first code; an unfinished setup changes nothing', async () => {
    const elsewhere = browser();
    assert.equal((await elsewhere.login()).status, 200);
    const first = (await main.post('two-step-setup', { password: PW })).body;
    assert.equal((await browser().login()).body.twoStepRequired, undefined, 'not on yet');
    const second = (await main.post('two-step-setup', { password: PW })).body;
    assert.match(second.uri, /^otpauth:\/\/totp\/AM%20Fincorp%3A.+\?secret=[A-Z2-7]{32}&issuer=AM%20Fincorp$/);
    assert.equal((await main.post('two-step-enable', { code: totp(unbase32(first.secret), stepNow()) })).status, 400, 'code of the replaced setup');
    secret = unbase32(second.secret);
    const code = totp(secret, stepNow());
    const done = await main.post('two-step-enable', { code: `${code.slice(0, 3)} ${code.slice(3)}` });
    assert.equal(done.status, 200);
    backupCodes = done.body.backupCodes;
    assert.equal(new Set(backupCodes).size, 10);
    assert.equal((await main.get('me')).status, 200, 'this browser stays signed in');
    assert.equal((await elsewhere.get('me')).status, 401, 'others are signed out');
    assert.equal((await main.get('two-step')).body.backupCodesLeft, 10);
    // Cannot be replaced from the web, even with the password.
    assert.equal((await main.post('two-step-setup', { password: PW })).status, 409);
    assert.equal((await main.post('two-step-enable', { code })).status, 400);
    const row = await prisma.twoStep.findUnique({ where: { userId: admin.id } });
    assert.ok(!JSON.stringify(row).includes(second.secret) && !backupCodes.some((c) => JSON.stringify(row).includes(c.replace('-', ''))));
  });

  await t.test('the password alone gives no session', async () => {
    const b = browser();
    const res = await b.login();
    assert.deepEqual([res.status, res.body], [200, { twoStepRequired: true }]);
    assert.deepEqual([...b.jar.keys()], ['login_challenge']);
    assert.equal((await b.get('me')).status, 401);
    b.jar.set('auth_token', b.jar.get('login_challenge'));
    assert.equal((await b.get('me')).status, 401, 'the challenge is not a session');
    assert.equal((await browser().login('wrong')).status, 401);
    assert.equal((await browser().post('two-step-login', { code: await nextCode() })).status, 401, 'a code without the password');
    const forged = browser(); forged.jar.set('login_challenge', `${admin.id}.9.9.${Date.now() + 60000}.x`);
    assert.equal((await forged.post('two-step-login', { code: await nextCode() })).body.restart, true);
    assert.equal((await browser().login(PW, partner.email)).body.twoStepRequired, undefined, 'partners sign in as before');
  });

  await t.test('right code signs in; each code works once', async () => {
    const [a, b] = [browser(), browser()];
    await a.login(); await b.login();
    const code = await nextCode();
    const both = await Promise.all([a.post('two-step-login', { code }), b.post('two-step-login', { code })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 401], 'used at the same moment');
    const winner = both[0].status === 200 ? a : b;
    assert.equal((await winner.get('me')).body.id, admin.id);
    assert.ok(!winner.jar.has('trusted_device') && !winner.jar.has('login_challenge'));
    await winner.post('logout');
    assert.equal((await winner.login()).body.twoStepRequired, true, 'not remembered: asked again');
  });

  await t.test('a remembered device needs only the password, until the password is reset', async () => {
    const b = browser();
    await b.login();
    assert.equal((await b.post('two-step-login', { code: await nextCode(), remember: true })).status, 200);
    await b.post('logout');
    assert.equal((await b.login('wrong')).status, 401, 'still needs the password');
    assert.equal((await b.login()).body.id, admin.id);
    await prisma.user.update({ where: { id: admin.id }, data: { sessionVersion: { increment: 1 } } }); // as the server script does
    assert.equal((await b.login()).body.twoStepRequired, true);
  });

  await t.test('backup codes work once, typed any way', async () => {
    const b = browser();
    await b.login();
    assert.equal((await b.post('two-step-login', { code: ` ${backupCodes[0].toLowerCase()} ` })).status, 200);
    await b.post('logout'); await b.login();
    assert.equal((await b.post('two-step-login', { code: backupCodes[0] })).status, 401, 'used');
    const [c, d] = [browser(), browser()];
    await c.login(); await d.login();
    const both = await Promise.all([c, d].map((x) => x.post('two-step-login', { code: backupCodes[1].replace('-', '') })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 401], 'used at the same moment');
    assert.equal((await prisma.twoStep.findUnique({ where: { userId: admin.id } })).backupCodes.length, 8);
  });

  await t.test('guessing codes is paused, and entering the password again does not end the pause', async () => {
    globalThis.__loginAttempts.clear();
    const b = browser();
    await b.login();
    const right = await nextCode();
    const wrong = right === '123456' ? '654321' : '123456';
    const guesses = await Promise.all(Array.from({ length: 12 }, () => b.post('two-step-login', { code: wrong })));
    assert.deepEqual([guesses.filter((r) => r.status === 401).length, guesses.filter((r) => r.status === 429).length], [5, 7]);
    await b.login();
    assert.equal((await b.post('two-step-login', { code: await nextCode() })).status, 429, 'even the right code');
    for (const code of [undefined, 5, '', 'x'.repeat(5000)]) assert.equal((await b.post('two-step-login', { code })).status, 429);
    globalThis.__loginAttempts.clear();
    for (const code of [undefined, 5, '', '１２３４５６']) assert.equal((await b.post('two-step-login', { code })).status, 401);
    globalThis.__loginAttempts.clear();
  });

  await t.test('audit log: what happened, never the secret or a code', async () => {
    const rows = await prisma.auditLog.findMany({ where: { dataOwnerId: admin.id }, orderBy: { id: 'asc' } });
    assert.ok(rows.some((r) => r.action === 'user.two-step-on' && r.actorUserId === admin.id && r.source === 'app'));
    const logins = rows.filter((r) => r.action === 'auth.login').map((r) => r.newData.twoStep);
    assert.ok(logins.includes('app') && logins.includes('backup-code'));
    const reasons = rows.filter((r) => r.action === 'auth.login.failed').map((r) => r.newData.reason);
    assert.ok(reasons.includes('wrong-two-step-code') && reasons.includes('too-many-wrong-codes'));
    const text = JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
    assert.ok(!text.includes(base32(secret)) && !backupCodes.some((c) => text.includes(c)));
  });
});
