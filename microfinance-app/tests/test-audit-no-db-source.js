// node tests/test-audit-no-db-source.js --integration   (AUDIT_TEST_DB=<throwaway db>)
//
// Dynamic cross-check of the audit coverage gate (plan: audit-log-plan.md, Phase 4). Run by
// tests/run-audit-suite.sh on a FRESH throwaway database right after the three wiring suites
// (test-audit-wiring-loans / -chits / -admin), which call every write action of the app, and
// BEFORE any suite that writes without context on purpose (test-audit-triggers,
// test-audit-context) or builds fixtures with the raw client (test-loan-recovery,
// test-contribution-balance). At that point the only rows allowed to have source='db' are the
// wiring suites' own fixture setup, which uses the raw Prisma client:
//   - INSERT into User / Partner / GlobalMember / ChitFund belonging to a test org
//     (User.email ends in @test.invalid; other rows' dataOwnerId is such a user), and
//   - the admin suite's one fixture UPDATE of User.dataOwnerId (changedFields = {dataOwnerId}).
// Anything else with source='db' (any DELETE, any other UPDATE, any INSERT on a money table, a row
// outside a test org) is an app write that ran without audit context: the test fails and lists
// it. This also catches writes the per-call checks in the wiring suites cannot see, e.g. work that
// finishes after the response was returned. If a wiring suite adds a new raw fixture shape, add it
// to FIXTURE_SHAPES below with a comment.
// It only reads. It refuses to run without AUDIT_TEST_DB or against a shared database name.
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-audit-no-db-source: integration only, run with --integration and AUDIT_TEST_DB=<fresh throwaway db> (skipped)');
  process.exit(0);
}
const DB_NAME = process.env.AUDIT_TEST_DB;
if (!DB_NAME || !/^[a-z0-9_]+$/.test(DB_NAME) || ['chit_recovery', 'ui_baseline', 'postgres', 'microfinance'].includes(DB_NAME)) {
  console.error(`test-audit-no-db-source: set AUDIT_TEST_DB to a fresh throwaway database made by make-test-db.sh (got ${JSON.stringify(DB_NAME)})`);
  process.exit(1);
}
const url = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
process.env.DATABASE_URL = url;

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient({ datasources: { db: { url } } });
after(() => prisma.$disconnect());

const FIXTURE_INSERT_TABLES = ['User', 'Partner', 'GlobalMember', 'ChitFund'];

test('no source=db audit rows except the wiring suites\' fixture setup', async () => {
  const [{ app }] = await prisma.$queryRaw`SELECT count(*)::int AS app FROM "AuditLog" WHERE source = 'app'`;
  assert.ok(app >= 50, `expected the wiring suites to have produced app rows first (got ${app}); run this after them on the same DB`);

  const testUsers = new Set((await prisma.$queryRaw`SELECT id FROM "User" WHERE email LIKE '%@test.invalid'`).map(r => r.id));
  const rows = await prisma.$queryRaw`SELECT id, "tableName", "recordId", operation, "changedFields", "dataOwnerId", "dbUser",
      "newData"->>'email' AS email, "newData"->>'dataOwnerId' AS "userOwner"
    FROM "AuditLog" WHERE source = 'db' AND operation <> 'SNAPSHOT' ORDER BY id`;

  const isFixture = (r) => {
    if (r.operation === 'INSERT' && r.tableName === 'User') return /@test\.invalid$/.test(r.email || '');
    if (r.operation === 'INSERT' && FIXTURE_INSERT_TABLES.includes(r.tableName)) return testUsers.has(r.dataOwnerId);
    // test-audit-wiring-admin: prisma.user.update({ data: { dataOwnerId: owner.id } }) on a user it just created
    if (r.operation === 'UPDATE' && r.tableName === 'User') {
      return (r.changedFields || []).join(',') === 'dataOwnerId' && /@test\.invalid$/.test(r.email || '') && testUsers.has(Number(r.userOwner));
    }
    return false;
  };

  const counts = {};
  for (const r of rows.filter(isFixture)) counts[`${r.tableName} ${r.operation}`] = (counts[`${r.tableName} ${r.operation}`] || 0) + 1;
  console.log(`# ${app} app rows; ${rows.length} source=db rows, fixture setup: ${JSON.stringify(counts)}`);
  const unexpected = rows.filter(r => !isFixture(r)).map(r => `#${r.id} ${r.tableName} ${r.operation} record ${r.recordId} changed [${(r.changedFields || []).join(', ')}] by ${r.dbUser}`);
  assert.deepEqual(unexpected, [], 'audit rows without app context (an unwired write path)');
});
