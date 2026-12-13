// node tests/test-audit-triggers.js [--integration]
// Audit log foundation (migration 20261212_add_audit_log): the audit_row_change() trigger on every
// audited table, noise-column skipping, password redaction, transaction-local context, the
// append-only guard on "AuditLog" and the baseline snapshot.
// Integration mode exclusively targets the disposable local PostgreSQL instance below (the same one
// tests/test-loan-recovery.js uses), which must have the audit migration applied
// (~/.cache/chit-fund-ui-standard/apply-audit.sh chit_recovery). It never uses the application DATABASE_URL.
const integration = process.argv.includes('--integration');
const PGSOCK = '/tmp/chit-recovery-pg-socket';
const PGPORT = 55439;
const DB_NAME = process.env.AUDIT_TEST_DB || 'chit_recovery';
const DB_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:${PGPORT}/${DB_NAME}?host=${PGSOCK}`;
if (integration) process.env.DATABASE_URL = DB_URL;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261212_add_audit_log', 'migration.sql');
const migrationSql = fs.readFileSync(MIGRATION, 'utf8');

// Audited tables and the noise columns passed to their trigger (besides "updatedAt").
const AUDITED = {
  Transaction: ['partnerBalance', 'totalBalance'],
  Loan: ['currentMonth', 'overdueAmount', 'missedPayments', 'nextPaymentDate'],
  ChitFund: ['currentMonth'],
  Repayment: [], Contribution: [], Auction: [], Member: [], GlobalMember: [], AuctionBooking: [],
  ChitFundFixedAmount: [], ChitFundTemplate: [], PaymentSchedule: [], Partner: [], User: [],
};
const INSERT_ONLY = ['LoanRecoveryEvent'];
const NOT_AUDITED = ['Notification', 'Message', 'MessageReadState', 'EmailLog', 'AuditLog'];

test('migration wires exactly the audited tables, with the agreed noise columns', () => {
  const triggers = [...migrationSql.matchAll(/CREATE TRIGGER (\w+) AFTER ([A-Z ]+?) ON "(\w+)"\s+FOR EACH ROW EXECUTE FUNCTION audit_row_change\(([^)]*)\)/g)]
    .map(([, name, events, table, args]) => ({ name, events: events.trim(), table, args: args.split(',').map(a => a.trim().replace(/^'|'$/g, '')).filter(Boolean) }));
  assert.deepEqual(triggers.map(t => t.table).sort(), [...Object.keys(AUDITED), ...INSERT_ONLY].sort());
  for (const t of triggers) {
    if (INSERT_ONLY.includes(t.table)) { assert.equal(t.events, 'INSERT', t.table); continue; }
    assert.equal(t.events, 'INSERT OR UPDATE OR DELETE', t.table);
    assert.deepEqual(t.args, AUDITED[t.table], `${t.table} noise columns`);
  }
  for (const table of NOT_AUDITED) assert.ok(!triggers.some(t => t.table === table), `${table} must not be audited`);
  // TRUNCATE on every audited table (insert-only LoanRecoveryEvent included) is logged by a statement trigger.
  const truncates = [...migrationSql.matchAll(/CREATE TRIGGER (\w+) AFTER TRUNCATE ON "(\w+)"\s+FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate\(\)/g)].map(m => m[2]);
  assert.deepEqual(truncates.sort(), [...Object.keys(AUDITED), ...INSERT_ONLY].sort(), 'TRUNCATE triggers');
  // Both trigger functions run with the owner's rights and a pinned search_path.
  for (const fn of ['audit_row_change', 'audit_table_truncate']) {
    const def = new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\(\\) RETURNS trigger\\s+LANGUAGE plpgsql\\s+SECURITY DEFINER\\s+SET search_path = public, pg_temp`);
    assert.match(migrationSql, def, `${fn} is SECURITY DEFINER with search_path pinned`);
  }
  assert.match(migrationSql, /REVOKE ALL ON FUNCTION audit_write\([^)]*\) FROM PUBLIC/);
  assert.match(migrationSql, /BEFORE UPDATE OR DELETE ON "AuditLog"\s+FOR EACH ROW/);
  assert.match(migrationSql, /BEFORE TRUNCATE ON "AuditLog"\s+FOR EACH STATEMENT/);
  assert.doesNotMatch(migrationSql, /^\s*(BEGIN|COMMIT)\s*;/m, 'Prisma runs the file in one transaction itself');
});

if (integration) test('database: audit triggers, context, redaction, guard and baseline', async (t) => {
  const { PrismaClient } = require('@prisma/client');
  // One connection, so "a later transaction on the same session" is really the same session.
  const db = new PrismaClient({ datasources: { db: { url: `${DB_URL}&connection_limit=1` } } });
  const q = (sql) => db.$queryRawUnsafe(sql);
  const x = (sql) => db.$executeRawUnsafe(sql);
  const one = async (sql) => (await q(sql))[0];
  const lit = (v) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
  const insert = async (table, cols) => {
    const names = Object.keys(cols);
    const row = await one(`INSERT INTO "${table}" (${names.map(n => `"${n}"`).join(', ')}) VALUES (${names.map(n => cols[n]).join(', ')}) RETURNING id`);
    return row.id;
  };
  const mark = async () => (await one(`SELECT coalesce(max(id), 0)::bigint AS m FROM "AuditLog"`)).m;
  const since = (m, where = 'true') => q(`SELECT * FROM "AuditLog" WHERE id > ${m} AND (${where}) ORDER BY id`);
  const contextSql = (ctx) => `SELECT ${Object.entries(ctx).map(([k, v], i) => `set_config('audit.${k}', ${lit(v)}, true) AS c${i}`).join(', ')}`;
  // Runs statements inside one interactive transaction with audit context set first.
  const withContext = (ctx, ...statements) => db.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(contextSql(ctx));
    for (const s of statements) await tx.$executeRawUnsafe(s);
  });
  // "Transaction" is append-only (ledger_transaction_guard, docs/ledger-rules.md): money-column
  // updates and deletes of fixtures run with the transaction-local maintenance switch, as repair
  // scripts do. The audit trigger still logs them.
  const MAINTENANCE = `SELECT set_config('ledger.maintenance', 'on', true)`;
  const maint = (...statements) => db.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(MAINTENANCE);
    for (const s of statements) await tx.$executeRawUnsafe(s);
  });

  const tag = randomUUID().slice(0, 8);
  const ids = {};
  try {
    // ---- fixtures: one row in every audited table (each INSERT is itself under test) ----
    const start = await mark();
    ids.User = await insert('User', { name: `'Audit owner ${tag}'`, email: `'audit-${tag}@test.invalid'`, password: `'secret-hash-${tag}'`, role: `'admin'`, updatedAt: 'now()' });
    const own = ids.User;
    ids.Partner = await insert('Partner', { name: `'Audit partner'`, createdById: own, updatedAt: 'now()' });
    ids.GlobalMember = await insert('GlobalMember', { name: `'Audit member'`, contact: `'9000000000'`, createdById: own, updatedAt: 'now()' });
    ids.ChitFundTemplate = await insert('ChitFundTemplate', { name: `'Audit template'`, totalAmount: 100000, monthlyContribution: 10000, duration: 10, membersCount: 10, createdById: own, updatedAt: 'now()' });
    ids.ChitFund = await insert('ChitFund', { name: `'Audit fund'`, totalAmount: 100000, monthlyContribution: 10000, duration: 10, membersCount: 10, startDate: `'2026-01-01'`, createdById: own, updatedAt: 'now()' });
    ids.Member = await insert('Member', { globalMemberId: ids.GlobalMember, chitFundId: ids.ChitFund, contribution: 10000, updatedAt: 'now()' });
    ids.ChitFundFixedAmount = await insert('ChitFundFixedAmount', { chitFundId: ids.ChitFund, month: 1, amount: 90000, updatedAt: 'now()' });
    ids.AuctionBooking = await insert('AuctionBooking', { chitFundId: ids.ChitFund, month: 2, memberId: ids.Member, updatedAt: 'now()' });
    ids.Transaction = await insert('Transaction', { type: `'RECORD_AMOUNT'`, amount: 500, action_performer: `'Audit partner'`, entered_by: `'Audit partner'`, date: `'2026-02-01'`, createdById: own, updatedAt: 'now()' });
    ids.Contribution = await insert('Contribution', { amount: 10000, month: 1, paidDate: `'2026-01-05'`, memberId: ids.Member, chitFundId: ids.ChitFund, updatedAt: 'now()' });
    ids.Auction = await insert('Auction', { chitFundId: ids.ChitFund, month: 1, date: `'2026-01-10'`, winnerId: ids.Member, amount: 90000, updatedAt: 'now()' });
    ids.Loan = await insert('Loan', { borrowerId: ids.GlobalMember, loanType: `'Monthly'`, amount: 10000, interestRate: 500, duration: 6, disbursementDate: `'2026-01-01'`, repaymentType: `'Monthly'`, remainingAmount: 10000, createdById: own, updatedAt: 'now()' });
    ids.Repayment = await insert('Repayment', { amount: 2000, paidDate: `'2026-02-01'`, period: 1, loanId: ids.Loan, paymentType: `'REGULAR'`, updatedAt: 'now()' });
    ids.PaymentSchedule = await insert('PaymentSchedule', { loanId: ids.Loan, period: 1, dueDate: `'2026-02-01'`, amount: 2000, updatedAt: 'now()' });
    ids.LoanRecoveryEvent = await insert('LoanRecoveryEvent', { loanId: ids.Loan, actorId: own, action: `'mark'`, reason: `'Audit test reason'`, details: `'{}'::jsonb`, requestId: `'${tag}'` });

    await t.test('INSERT on every audited table writes one row with newData, recordId, owner and source=db', async () => {
      const rows = await since(start);
      for (const table of [...Object.keys(AUDITED), ...INSERT_ONLY]) {
        const mine = rows.filter(r => r.tableName === table && r.recordId === ids[table]);
        assert.equal(mine.length, 1, `${table} insert rows`);
        const r = mine[0];
        assert.equal(r.operation, 'INSERT', table);
        assert.equal(r.oldData, null, table);
        assert.equal(r.newData.id, ids[table], table);
        assert.deepEqual(r.changedFields, [], table);
        assert.equal(r.source, 'db', table);
        assert.equal(r.actorUserId, null, table);
        assert.match(r.dbUser, /^\S+ \/ /, `${table} dbUser records the connection`);
        // Owner: createdById, else the parent chit fund / loan, else (User) the org owner or itself.
        assert.equal(r.dataOwnerId, own, `${table} dataOwnerId`);
      }
      // All fixture inserts ran as separate autocommit statements: distinct txIds.
      assert.equal(new Set(rows.map(r => r.txId)).size, rows.length);
    });

    await t.test('UPDATE of a real field on every audited table logs old/new data and changedFields', async () => {
      const realUpdates = {
        Transaction: ['note', `'audited note'`], Loan: ['purpose', `'audited purpose'`], ChitFund: ['description', `'audited'`],
        Repayment: ['amount', 2100], Contribution: ['notes', `'audited'`], Auction: ['amount', 91000], Member: ['contribution', 10500],
        GlobalMember: ['contact', `'9111111111'`], AuctionBooking: ['month', 3], ChitFundFixedAmount: ['amount', 91000],
        ChitFundTemplate: ['description', `'audited'`], PaymentSchedule: ['status', `'Paid'`], Partner: ['code', `'AUD${tag}'`], User: ['role', `'user'`],
      };
      for (const [table, [col, value]] of Object.entries(realUpdates)) {
        const before = await one(`SELECT to_jsonb(t) AS j FROM "${table}" t WHERE id = ${ids[table]}`);
        const m = await mark();
        await x(`UPDATE "${table}" SET "${col}" = ${value}, "updatedAt" = now() WHERE id = ${ids[table]}`);
        const rows = await since(m);
        assert.equal(rows.length, 1, `${table} update rows`);
        const r = rows[0];
        assert.equal(r.operation, 'UPDATE', table);
        assert.equal(r.tableName, table);
        assert.equal(r.recordId, ids[table], table);
        assert.deepEqual(r.changedFields, [col], `${table} changedFields excludes updatedAt`);
        if (table !== 'User') assert.deepEqual(r.oldData[col], before.j[col], `${table} oldData`);
        assert.notDeepEqual(r.newData[col], r.oldData[col], `${table} newData`);
        assert.ok('updatedAt' in r.newData, `${table} full row stored`);
      }
    });

    await t.test('LoanRecoveryEvent is insert-only: UPDATE writes nothing', async () => {
      const m = await mark();
      await x(`UPDATE "LoanRecoveryEvent" SET reason = 'changed reason' WHERE id = ${ids.LoanRecoveryEvent}`);
      assert.equal((await since(m)).length, 0);
    });

    await t.test('noise-only updates write nothing; noise + real writes one row without the noise in changedFields', async () => {
      let m = await mark();
      await x(`UPDATE "Transaction" SET "partnerBalance" = 123.45, "totalBalance" = 678.9, "updatedAt" = now() WHERE id = ${ids.Transaction}`);
      await x(`UPDATE "Loan" SET "overdueAmount" = 999, "currentMonth" = 4, "missedPayments" = 2, "nextPaymentDate" = '2026-05-01', "updatedAt" = now() WHERE id = ${ids.Loan}`);
      await x(`UPDATE "ChitFund" SET "currentMonth" = 5, "updatedAt" = now() WHERE id = ${ids.ChitFund}`);
      for (const table of Object.keys(AUDITED)) await x(`UPDATE "${table}" SET "updatedAt" = now() + interval '1 second' WHERE id = ${ids[table]}`);
      await x(`UPDATE "Repayment" SET amount = amount WHERE id = ${ids.Repayment}`); // no value change at all
      assert.equal((await since(m)).length, 0, 'noise-only updates are not logged');

      m = await mark();
      await maint(`UPDATE "Transaction" SET "partnerBalance" = 1, "totalBalance" = 2, amount = 600, "updatedAt" = now() WHERE id = ${ids.Transaction}`);
      await x(`UPDATE "Loan" SET "overdueAmount" = 0, "currentMonth" = 5, status = 'Closed', "updatedAt" = now() WHERE id = ${ids.Loan}`);
      const rows = await since(m);
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0].changedFields, ['amount']);
      assert.equal(rows[0].newData.partnerBalance, 1, 'noise column still stored in newData');
      assert.equal(rows[0].oldData.partnerBalance, 123.45);
      assert.deepEqual(rows[1].changedFields, ['status']);
      assert.equal(rows[1].newData.currentMonth, 5);
    });

    await t.test('User password is redacted everywhere, and a password change is still visible', async () => {
      const m = await mark();
      await x(`UPDATE "User" SET password = 'new-secret-hash-${tag}', "updatedAt" = now() WHERE id = ${own}`);
      const [r] = await since(m);
      assert.deepEqual(r.changedFields, ['password']);
      assert.equal(r.oldData.password, '[redacted]');
      assert.equal(r.newData.password, '[redacted]');
      const leaked = await one(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "oldData"::text LIKE '%secret-hash-${tag}%' OR "newData"::text LIKE '%secret-hash-${tag}%'`);
      assert.equal(leaked.n, 0, 'no password hash stored');
      const insertRow = (await since(start, `"tableName" = 'User' AND "recordId" = ${own} AND operation = 'INSERT'`))[0];
      assert.equal(insertRow.newData.password, '[redacted]');
    });

    await t.test('transaction-local context is recorded; a later transaction on the same session falls back to source=db', async () => {
      const requestId = randomUUID();
      const m = await mark();
      const [{ txid }] = await db.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(contextSql({ request_id: requestId, source: 'app', action: 'loan.update', reason: 'fix typo',
          actor_id: '4242', actor_name: 'Audit Actor', partner_id: String(ids.Partner), owner_id: '777', ip: '203.0.113.9', user_agent: 'test-agent/1.0' }));
        await tx.$executeRawUnsafe(`UPDATE "Loan" SET purpose = 'context purpose' WHERE id = ${ids.Loan}`);
        await tx.$executeRawUnsafe(`UPDATE "Repayment" SET notes = 'context note' WHERE id = ${ids.Repayment}`);
        return tx.$queryRawUnsafe(`SELECT txid_current()::bigint AS txid`);
      });
      const rows = await since(m);
      assert.equal(rows.length, 2);
      for (const r of rows) {
        assert.equal(r.source, 'app'); assert.equal(r.requestId, requestId); assert.equal(r.action, 'loan.update');
        assert.equal(r.reason, 'fix typo'); assert.equal(r.actorUserId, 4242); assert.equal(r.actorName, 'Audit Actor');
        assert.equal(r.actorPartnerId, ids.Partner); assert.equal(r.dataOwnerId, 777, 'context owner wins over createdById');
        assert.equal(r.ip, '203.0.113.9'); assert.equal(r.userAgent, 'test-agent/1.0'); assert.equal(r.dbUser, null);
        assert.equal(r.txId, txid, 'txId = txid_current() of the writing transaction');
      }

      // Same connection, new transaction, no context: settings now read back as '' (not NULL).
      const placeholder = await one(`SELECT current_setting('audit.source', true) AS s, current_setting('audit.actor_id', true) AS a`);
      assert.equal(placeholder.s, ''); assert.equal(placeholder.a, '');
      const m2 = await mark();
      await x(`UPDATE "Loan" SET purpose = 'no context purpose' WHERE id = ${ids.Loan}`);
      const [r] = await since(m2);
      assert.equal(r.source, 'db'); assert.equal(r.actorUserId, null); assert.equal(r.actorName, null); assert.equal(r.requestId, null);
      assert.equal(r.action, null); assert.equal(r.reason, null); assert.equal(r.ip, null);
      assert.equal(r.dataOwnerId, own, 'falls back to the row createdById');
      assert.ok(r.dbUser, 'dbUser recorded for context-less writes');
    });

    await t.test('malformed or out-of-range context ints never fail the write', async () => {
      const m = await mark();
      await withContext({ source: 'app', actor_id: 'abc', partner_id: '1.5', owner_id: '9999999999' },
        `UPDATE "Member" SET "auctionWon" = true WHERE id = ${ids.Member}`);
      const [r] = await since(m);
      assert.equal(r.operation, 'UPDATE');
      assert.equal(r.source, 'app');
      assert.equal(r.actorUserId, null);
      assert.equal(r.actorPartnerId, null);
      assert.equal(r.dataOwnerId, own, 'bad owner_id falls back to the parent chit fund owner');
      assert.equal((await one(`SELECT "auctionWon" FROM "Member" WHERE id = ${ids.Member}`)).auctionWon, true);
    });

    await t.test('a multi-row delete writes one DELETE row per deleted row, all in one txId', async () => {
      for (const period of [2, 3, 4]) await insert('PaymentSchedule', { loanId: ids.Loan, period, dueDate: `'2026-0${period + 1}-01'`, amount: 2000, updatedAt: 'now()' });
      const expected = (await q(`SELECT id FROM "PaymentSchedule" WHERE "loanId" = ${ids.Loan} ORDER BY id`)).map(r => r.id);
      assert.equal(expected.length, 4);
      const m = await mark();
      await withContext({ source: 'app', action: 'loan.delete', owner_id: String(own) }, `DELETE FROM "PaymentSchedule" WHERE "loanId" = ${ids.Loan}`);
      const rows = await since(m);
      assert.deepEqual(rows.map(r => r.recordId).sort((a, b) => a - b), expected);
      assert.equal(new Set(rows.map(r => r.txId)).size, 1);
      for (const r of rows) {
        assert.equal(r.operation, 'DELETE'); assert.equal(r.newData, null); assert.equal(r.oldData.loanId, ids.Loan);
        assert.deepEqual(r.changedFields, []); assert.equal(r.action, 'loan.delete');
      }
      delete ids.PaymentSchedule;
    });

    await t.test('TRUNCATE on an audited table logs one row per table, cascades included (rolled back)', async () => {
      const ROLLBACK = new Error('rollback on purpose');
      let seen;
      await assert.rejects(db.$transaction(async (tx) => {
        const m = (await tx.$queryRawUnsafe(`SELECT coalesce(max(id), 0)::bigint AS m FROM "AuditLog"`))[0].m;
        await tx.$queryRawUnsafe(contextSql({ request_id: 'trunc-req', source: 'app', action: 'test.truncate', actor_id: '4242', actor_name: 'Audit Actor', owner_id: String(own) }));
        await tx.$executeRawUnsafe(`TRUNCATE "ChitFundFixedAmount", "AuctionBooking"`);
        const withCtx = await tx.$queryRawUnsafe(`SELECT * FROM "AuditLog" WHERE id > ${m} ORDER BY id`);
        // Same transaction, context switched off (as a psql data fix would run): source db, dbUser set.
        await tx.$queryRawUnsafe(`SELECT set_config('audit.source', '', true), set_config('audit.owner_id', '', true), set_config('application_name', 'fix-test-truncate', true)`);
        const m2 = (await tx.$queryRawUnsafe(`SELECT coalesce(max(id), 0)::bigint AS m FROM "AuditLog"`))[0].m;
        await tx.$queryRawUnsafe(MAINTENANCE); // the cascade reaches "Transaction" (loanId FK), which refuses TRUNCATE otherwise
        await tx.$executeRawUnsafe(`TRUNCATE "Loan" CASCADE`);
        const noCtx = await tx.$queryRawUnsafe(`SELECT * FROM "AuditLog" WHERE id > ${m2} ORDER BY id`);
        const [{ txid }] = await tx.$queryRawUnsafe(`SELECT txid_current()::bigint AS txid`);
        seen = { withCtx, noCtx, txid };
        throw ROLLBACK;
      }), (e) => e === ROLLBACK);

      assert.deepEqual(seen.withCtx.map(r => r.tableName).sort(), ['AuctionBooking', 'ChitFundFixedAmount']);
      for (const r of seen.withCtx) {
        assert.equal(r.operation, 'TRUNCATE'); assert.equal(r.recordId, null); assert.equal(r.oldData, null); assert.equal(r.newData, null);
        assert.deepEqual(r.changedFields, []); assert.equal(r.source, 'app'); assert.equal(r.action, 'test.truncate');
        assert.equal(r.requestId, 'trunc-req'); assert.equal(r.actorUserId, 4242); assert.equal(r.dataOwnerId, own); assert.equal(r.dbUser, null);
        assert.equal(r.txId, seen.txid);
      }
      const cascaded = seen.noCtx.map(r => r.tableName);
      assert.ok(cascaded.includes('Loan') && cascaded.includes('Repayment') && cascaded.includes('PaymentSchedule') && cascaded.includes('LoanRecoveryEvent'),
        `CASCADE logs every emptied audited table (got ${cascaded})`);
      for (const r of seen.noCtx) {
        assert.equal(r.operation, 'TRUNCATE'); assert.equal(r.source, 'db'); assert.equal(r.dataOwnerId, null);
        assert.match(r.dbUser, / \/ fix-test-truncate/, 'dbUser names the connection and application_name');
      }
      // Rolled back: the rows and the fixtures are still there.
      assert.equal((await one(`SELECT count(*)::int AS n FROM "Loan" WHERE id = ${ids.Loan}`)).n, 1);
      assert.equal((await one(`SELECT count(*)::int AS n FROM "AuditLog" WHERE operation = 'TRUNCATE' AND "requestId" = 'trunc-req'`)).n, 0);
    });

    await t.test('SECURITY DEFINER: a role with no rights on "AuditLog" still gets its writes logged (rolled back)', async () => {
      const role = `audit_writer_${tag.replace(/[^a-z0-9]/g, '')}`;
      await x(`CREATE ROLE ${role} NOLOGIN`);
      try {
        await x(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await x(`GRANT SELECT, INSERT, UPDATE ON "Partner" TO ${role}`);
        await x(`GRANT USAGE ON SEQUENCE "Partner_id_seq" TO ${role}`);
        const ROLLBACK = new Error('rollback on purpose');
        let seen;
        await assert.rejects(db.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          const [{ id }] = await tx.$queryRawUnsafe(`INSERT INTO "Partner" (name, "createdById", "updatedAt") VALUES ('Definer partner ${tag}', ${own}, now()) RETURNING id`);
          await tx.$executeRawUnsafe(`UPDATE "Partner" SET name = 'Definer partner 2 ${tag}' WHERE id = ${id}`);
          // The role itself cannot write the log or call the shared writer directly.
          await tx.$executeRawUnsafe('SAVEPOINT s1');
          const direct = await tx.$executeRawUnsafe(`INSERT INTO "AuditLog" ("txId", source, "tableName", operation) VALUES (1, 'app', 'x', 'INSERT')`).then(() => 'allowed', (e) => String(e.message));
          await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT s1');
          const helper = await tx.$executeRawUnsafe(`SELECT audit_write('x', NULL, 'INSERT', NULL, NULL, '{}', NULL)`).then(() => 'allowed', (e) => String(e.message));
          await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT s1');
          await tx.$executeRawUnsafe('RESET ROLE');
          const rows = await tx.$queryRawUnsafe(`SELECT * FROM "AuditLog" WHERE "tableName" = 'Partner' AND "recordId" = ${id} ORDER BY id`);
          seen = { rows, direct, helper };
          throw ROLLBACK;
        }), (e) => e === ROLLBACK);
        assert.match(seen.direct, /permission denied/, 'no INSERT on "AuditLog" for the role');
        assert.match(seen.helper, /permission denied/, 'audit_write is not executable by PUBLIC');
        assert.deepEqual(seen.rows.map(r => r.operation), ['INSERT', 'UPDATE']);
        for (const r of seen.rows) {
          assert.equal(r.source, 'db'); assert.equal(r.dataOwnerId, own);
          assert.match(r.dbUser, /^\S+ \/ /, 'dbUser = session user / application');
        }
      } finally {
        await x(`DROP OWNED BY ${role}`).catch(() => {});
        await x(`DROP ROLE IF EXISTS ${role}`);
      }
    });

    await t.test('"AuditLog" is append-only: UPDATE, DELETE and TRUNCATE raise', async () => {
      const last = await mark();
      assert.ok(last > 0n);
      await assert.rejects(x(`UPDATE "AuditLog" SET reason = 'tampered' WHERE id = ${last}`), /append-only/);
      await assert.rejects(x(`DELETE FROM "AuditLog" WHERE id = ${last}`), /append-only/);
      await assert.rejects(x(`TRUNCATE "AuditLog"`), /append-only/);
      assert.equal((await one(`SELECT count(*)::int AS n FROM "AuditLog" WHERE id = ${last}`)).n, 1);
    });

    await t.test('baseline: re-applying the migration snapshots every existing audited row once (rolled back)', () => {
      const tables = [...Object.keys(AUDITED), ...INSERT_ONLY];
      const total = tables.map(tb => `(SELECT count(*) FROM "${tb}")`).join(' + ');
      const script = [
        '\\set ON_ERROR_STOP 1', 'SET client_min_messages = warning;', 'BEGIN;',
        'DROP FUNCTION IF EXISTS audit_row_change() CASCADE;', 'DROP FUNCTION IF EXISTS audit_table_truncate() CASCADE;',
        'DROP FUNCTION IF EXISTS audit_log_block_mutation() CASCADE;',
        'DROP FUNCTION IF EXISTS audit_write(text, integer, text, jsonb, jsonb, text[], integer);',
        'DROP FUNCTION IF EXISTS audit_to_int(text);', 'DROP TABLE "AuditLog";',
        `\\i ${MIGRATION}`,
        `SELECT 'RESULT', (SELECT count(*) FROM "AuditLog" WHERE operation = 'SNAPSHOT'), ${total},`,
        `  (SELECT count(DISTINCT "txId") FROM "AuditLog"), (SELECT count(*) FROM "AuditLog" WHERE operation <> 'SNAPSHOT' OR source <> 'system' OR action <> 'audit.baseline' OR "oldData" IS NOT NULL),`,
        `  (SELECT count(*) FROM "AuditLog" WHERE "tableName" = 'User' AND "newData"->>'password' <> '[redacted]'),`,
        `  (SELECT count(*) FROM "AuditLog" a WHERE a."tableName" = 'Loan' AND a."dataOwnerId" IS DISTINCT FROM (a."newData"->>'createdById')::int);`,
        'ROLLBACK;',
      ].join('\n');
      const psql = fs.existsSync('/usr/lib/postgresql/14/bin/psql') ? '/usr/lib/postgresql/14/bin/psql' : 'psql';
      const res = spawnSync(psql, ['-h', PGSOCK, '-p', String(PGPORT), '-d', DB_NAME, '-X', '-q', '-At', '-F', '|', '-f', '-'], { input: script, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      const line = res.stdout.split('\n').find(l => l.startsWith('RESULT|'));
      assert.ok(line, res.stdout + res.stderr);
      const [, snapshots, expected, txids, wrongShape, unredacted, wrongOwner] = line.split('|').map(Number);
      assert.ok(expected > 0, 'database has rows to snapshot');
      assert.equal(snapshots, expected, 'one SNAPSHOT per existing audited row');
      assert.equal(txids, 1, 'baseline is one transaction');
      assert.equal(wrongShape, 0);
      assert.equal(unredacted, 0);
      assert.equal(wrongOwner, 0);
    });

    await t.test('DELETE on every remaining audited table logs the full old row', async () => {
      const order = ['LoanRecoveryEvent', 'Repayment', 'Loan', 'Auction', 'Contribution', 'Transaction', 'AuctionBooking', 'ChitFundFixedAmount',
        'Member', 'ChitFund', 'ChitFundTemplate', 'GlobalMember', 'Partner', 'User'];
      for (const table of order) {
        const m = await mark();
        await (table === 'Transaction' ? maint : x)(`DELETE FROM "${table}" WHERE id = ${ids[table]}`);
        const rows = await since(m);
        if (table === 'LoanRecoveryEvent') { assert.equal(rows.length, 0, 'LoanRecoveryEvent deletes are not audited'); delete ids[table]; continue; }
        assert.equal(rows.length, 1, `${table} delete rows`);
        const r = rows[0];
        assert.equal(r.operation, 'DELETE', table); assert.equal(r.recordId, ids[table], table);
        assert.equal(r.newData, null, table); assert.equal(r.oldData.id, ids[table], table);
        if (table === 'User') assert.equal(r.oldData.password, '[redacted]');
        delete ids[table];
      }
    });
  } finally {
    // Clean up whatever a failed assertion left behind (children first). Deletes are audited; that is fine.
    if (ids.Loan) await x(`DELETE FROM "PaymentSchedule" WHERE "loanId" = ${ids.Loan}`).catch(() => {});
    const order = ['LoanRecoveryEvent', 'Repayment', 'Loan', 'Auction', 'Contribution', 'Transaction', 'AuctionBooking',
      'ChitFundFixedAmount', 'Member', 'ChitFund', 'ChitFundTemplate', 'GlobalMember', 'Partner', 'User'];
    for (const table of order) {
      if (ids[table]) await (table === 'Transaction' ? maint : x)(`DELETE FROM "${table}" WHERE id = ${ids[table]}`).catch(() => {});
    }
    await db.$disconnect();
  }
});
