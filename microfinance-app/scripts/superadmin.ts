/**
 * Create the superadmin (the primary admin account), reset its password, or turn off its two-step
 * login (lost phone). This script is the only way to do any of these: the web app has no page or API
 * for them, so a stolen superadmin session or password cannot be used to take the account over or
 * to add another one.
 *
 * It runs on the server and asks for the password there. The password is typed twice, never shown,
 * and never taken from an argument, an environment variable or a pipe, so it does not end up in
 * the shell history, the process list or a log. Resetting signs the superadmin out on every device
 * (within half a minute); two-step login stays on. All of it is recorded in the audit log.
 *
 * In the production container (Dokploy > app > Docker Terminal, working directory /app):
 *   node node_modules/jiti/lib/jiti-cli.mjs maintenance/scripts/superadmin.ts create
 *   node node_modules/jiti/lib/jiti-cli.mjs maintenance/scripts/superadmin.ts reset-password
 *   node node_modules/jiti/lib/jiti-cli.mjs maintenance/scripts/superadmin.ts turn-off-two-step
 *
 * From a checkout (microfinance-app/, with DATABASE_URL in .env):
 *   npm run superadmin -- create
 *   npm run superadmin -- reset-password
 *   npm run superadmin -- turn-off-two-step
 */
import { randomUUID } from 'crypto';
import { createInterface } from 'readline';
import { hash } from 'bcrypt';
import prisma from '../lib/prisma';
import { withAudit } from '../lib/audit/withAudit';

const MIN_LENGTH = 12;
const MAX_BYTES = 72; // bcrypt ignores anything after this

class Stop extends Error {}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    rl.once('SIGINT', () => { rl.close(); reject(new Stop('Cancelled. Nothing was changed.')); });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

/** Reads a line without showing it. */
function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (done: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      done();
    };
    const onData = (chunk: string) => {
      if (chunk.startsWith('\u001b')) return; // arrow and function keys
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(() => resolve(value));
        if (char === '\u0003' || char === '\u0004') return finish(() => reject(new Stop('Cancelled. Nothing was changed.')));
        if (char === '\u007f' || char === '\b') value = [...value].slice(0, -1).join('');
        else if (char >= ' ') value += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function askNewPassword(): Promise<string> {
  for (;;) {
    const password = await askHidden(`New password (at least ${MIN_LENGTH} characters, not shown): `);
    if ([...password].length < MIN_LENGTH) { console.log(`Too short: use at least ${MIN_LENGTH} characters.`); continue; }
    if (Buffer.byteLength(password) > MAX_BYTES) { console.log(`Too long: use at most ${MAX_BYTES} characters.`); continue; }
    if ((await askHidden('Same password again: ')) !== password) { console.log('The passwords do not match.'); continue; }
    return password;
  }
}

const auditAs = (action: string, dataOwnerId: number | null) => ({ source: 'system' as const, action, dataOwnerId, requestId: randomUUID() });

const findSuperadmins = () => prisma.user.findMany({
  where: { role: 'admin', dataOwnerId: null },
  orderBy: { id: 'asc' },
  select: { id: true, name: true, email: true, createdAt: true, twoStep: { select: { enabledAt: true } } },
});

async function create() {
  const [existing] = await findSuperadmins();
  if (existing) throw new Stop(`There is already a superadmin: ${existing.name} <${existing.email}>. Use reset-password for a forgotten password.`);

  const name = await ask('Name: ');
  const email = (await ask('Email: ')).toLowerCase();
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Stop('A name and a valid email are required. Nothing was changed.');
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    throw new Stop('Another login already uses this email. Nothing was changed.');
  }
  const password = await hash(await askNewPassword(), 10);
  await withAudit(auditAs('user.create-superadmin', null), (tx) =>
    tx.user.create({ data: { name, email, password, role: 'admin' } }));
  console.log(`Superadmin created: ${name} <${email}>`);
}

async function chooseSuperadmin() {
  const admins = await findSuperadmins();
  if (admins.length === 0) throw new Stop('There is no superadmin yet. Use create.');

  if (admins.length > 1) {
    console.log('WARNING: there should be one superadmin, but several accounts have that role. Check that you know each one:');
    for (const a of admins) console.log(`  ${a.name} <${a.email}>, created ${a.createdAt.toISOString().slice(0, 10)}`);
    const email = await ask('Email of the one you mean: ');
    const chosen = admins.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (!chosen) throw new Stop('No superadmin has that email. Nothing was changed.');
    return chosen;
  }
  return admins[0];
}

async function resetPassword() {
  const admin = await chooseSuperadmin();
  console.log(`Resetting the password of ${admin.name} <${admin.email}>`);
  const password = await hash(await askNewPassword(), 10);
  await withAudit(auditAs('user.reset-superadmin-password', admin.id), (tx) =>
    tx.user.update({ where: { id: admin.id }, data: { password, sessionVersion: { increment: 1 } } }));
  console.log('Password changed. Every device that was signed in as the superadmin is signed out within half a minute.');
}

async function turnOffTwoStep() {
  const admin = await chooseSuperadmin();
  if (!admin.twoStep?.enabledAt) throw new Stop(`Two-step login is not on for ${admin.name} <${admin.email}>.`);
  console.log(`After this, ${admin.name} <${admin.email}> signs in with only the password.`);
  if ((await ask('Turn off two-step login? Type yes: ')).toLowerCase() !== 'yes') throw new Stop('Cancelled. Nothing was changed.');
  await withAudit(auditAs('user.two-step-off', admin.id), async (tx) => {
    await tx.twoStep.delete({ where: { userId: admin.id } });
    await tx.user.update({ where: { id: admin.id }, data: { sessionVersion: { increment: 1 } } });
  });
  console.log('Two-step login is off, and the superadmin is signed out on every device. Set it up again in Settings.');
}

const COMMANDS: Record<string, () => Promise<void>> = { create, 'reset-password': resetPassword, 'turn-off-two-step': turnOffTwoStep };

async function main() {
  const run = Object.hasOwn(COMMANDS, process.argv[2] ?? '') ? COMMANDS[process.argv[2]] : null;
  if (!run || process.argv.length > 3) throw new Stop(`Usage: superadmin.ts ${Object.keys(COMMANDS).join(' | ')}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Stop('Run this in an interactive terminal: the password is typed, never piped.');
  await run();
}

main()
  .catch((error) => {
    console.error(error instanceof Stop ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
