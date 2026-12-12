// node tests/test-loan-delete-doc-charge.js --integration   (AUDIT_TEST_DB=<throwaway db>)
// Loan deletion reverses the loan's own DOCUMENT_CHARGE ledger entry along with its disbursement
// (the ledger is append-only: the entries stay, each gets a reversal). New loans link the entry by
// Transaction.loanId; entries with no link (older data) are found by lib/documentChargeMatch.ts,
// even when the borrower was renamed after the loan was created (the entry's note keeps the old
// name), never taking another loan's entry, and leaving equally plausible entries alone with a
// warning. The real route handlers (loans/consolidated create + delete, recalculate-balances) are
// called with a signed auth cookie; each scenario uses its own owner so ledgers never mix.
// It also checks scripts/sql/find-orphan-doc-charges.sql against the fixtures it leaves behind.
// Integration only. It exclusively targets the disposable local PostgreSQL instance below.
// Run by tests/run-audit-suite.sh after test-audit-no-db-source (its raw fixture writes are
// source='db' rows on purpose).
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({ module: 'CommonJS', jsx: 'react-jsx' });
const integration = process.argv.includes('--integration');
if (!integration) {
  console.log('test-loan-delete-doc-charge: integration only, run with --integration (skipped)');
  process.exit(0);
}
const DB_NAME = process.env.AUDIT_TEST_DB || 'audit_dc';
if (!/^[a-z0-9_]+$/.test(DB_NAME) || ['chit_recovery', 'ui_baseline', 'postgres', 'microfinance'].includes(DB_NAME)) {
  console.error(`test-loan-delete-doc-charge: refusing database ${JSON.stringify(DB_NAME)}`);
  process.exit(1);
}
process.env.DATABASE_URL = `postgresql://${encodeURIComponent(require('node:os').userInfo().username)}@localhost:55439/${DB_NAME}?host=/tmp/chit-recovery-pg-socket`;
process.env.JWT_SECRET = 'loan-delete-doc-charge-test-secret';
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { NextRequest } = require('next/server');
const { matchDocumentChargesToLoans, documentChargeNote } = require('../lib/documentChargeMatch');

// ---------------------------------------------------------------- pure matcher cases
test('matcher: linked by createdAt beats the note; ties split by an exact name or left ambiguous', () => {
  const day = '2026-03-19T00:00:00.000Z';
  const at = (ms) => new Date(Date.parse('2026-03-19T10:00:00.000Z') + ms);
  const loan = (id, name, created, partnerId = 1) => ({ id, documentCharge: 500, borrowerName: name, disbursement: { date: day, createdAt: at(created), partnerId } });
  const entry = (id, name, created, partnerId = 1) => ({ id, amount: 500, date: day, createdAt: at(created), partnerId, note: documentChargeNote(name) });

  // Renamed borrower, plus a second loan for the same amount/day/partner 30 s later.
  let m = matchDocumentChargesToLoans([loan(1, 'Asha K', 0), loan(2, 'Bala', 30000)], [entry(11, 'Asha', 3), entry(12, 'Bala', 30004)]);
  assert.deepEqual([m.byLoan.get(1).id, m.byLoan.get(2).id, m.ambiguous.size], [11, 12, 0]);
  // Two loans 200 ms apart: each takes the entry closest after its own disbursement.
  m = matchDocumentChargesToLoans([loan(1, 'X', 0), loan(2, 'X', 200)], [entry(11, 'Old', 2), entry(12, 'Old', 203)]);
  assert.deepEqual([m.byLoan.get(1).id, m.byLoan.get(2).id], [11, 12]);
  // A loan whose own entry is missing does not take its neighbour's.
  m = matchDocumentChargesToLoans([loan(1, 'X', 0), loan(2, 'X', 200)], [entry(12, 'Old', 203)]);
  assert.deepEqual([m.byLoan.has(1), m.byLoan.get(2).id], [false, 12]);
  // Other partner, entry before the disbursement or outside the window: not linked (and no name match).
  m = matchDocumentChargesToLoans([loan(1, 'X', 0)], [entry(11, 'Old', 3, 2), entry(12, 'Old', -5), entry(13, 'Old', 60000)]);
  assert.equal(m.byLoan.size, 0);
  // Identical timestamps: the exact note decides; with no usable name it is ambiguous.
  m = matchDocumentChargesToLoans([loan(1, 'Asha', 0), loan(2, 'Bala K', 0)], [entry(11, 'Bala', 1), entry(12, 'Asha', 1)]);
  assert.deepEqual([m.byLoan.get(1).id, m.byLoan.get(2).id], [12, 11]);
  m = matchDocumentChargesToLoans([loan(1, 'Asha K', 0), loan(2, 'Bala K', 0)], [entry(11, 'Bala', 1), entry(12, 'Asha', 1)]);
  assert.deepEqual([m.byLoan.size, [...m.ambiguous.keys()].sort(), m.ambiguous.get(1).sort()], [0, [1, 2], [11, 12]]);
  assert.deepEqual(m.unmatched.map((e) => e.id), [11, 12]);
  // Name fallback (no createdAt): the old rule still works.
  m = matchDocumentChargesToLoans([{ id: 1, documentCharge: 500, borrowerName: 'Sarath', disbursement: { date: day } }],
    [{ id: 11, amount: 500, date: day, note: 'Document charge for loan to Sarath' }]);
  assert.equal(m.byLoan.get(1).id, 11);
});

// ---------------------------------------------------------------- integration
test('loan delete reverses its own document charge', async (t) => {
  const prisma = require('../lib/prisma').default;
  const { clearActorNameCache } = require('../lib/audit/context');
  const { withAudit } = require('../lib/audit/withAudit');
  const { reverseEntry } = require('../lib/ledger');
  const routes = {
    loans: require('../app/api/loans/consolidated/route'),
    recalculate: require('../app/api/recalculate-balances/route'),
  };
  const tag = randomUUID().slice(0, 8);
  const warnings = [];
  const quiet = async (fn) => { // the routes log a lot; keep warnings for the checks
    const saved = { log: console.log, warn: console.warn, time: console.time, timeEnd: console.timeEnd };
    console.log = () => {}; console.time = () => {}; console.timeEnd = () => {};
    console.warn = (...a) => warnings.push(a.join(' '));
    try { return await fn(); } finally { Object.assign(console, saved); }
  };
  const disbursementDate = new Date();
  disbursementDate.setMonth(disbursementDate.getMonth() - 1);
  disbursementDate.setDate(3);
  disbursementDate.setHours(0, 0, 0, 0);
  /** Raw fixture writes on protected ledger columns run with the transaction-local maintenance
   *  switch ("Transaction" is append-only: docs/ledger-rules.md), as a repair script would. */
  const maintenance = (fn) => prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('ledger.maintenance', 'on', true)`;
    return fn(tx);
  });
  /** Older data: an entry written before the ledger links (no loanId). Raw fixture write. */
  const unlink = (...ids) => prisma.transaction.updateMany({ where: { id: { in: ids } }, data: { loanId: null } });

  let orgNo = 0;
  /** A fresh owner with partners Me and Kavi, and helpers bound to it. */
  const makeOrg = async () => {
    orgNo += 1;
    const owner = await prisma.user.create({ data: { name: `DC owner ${tag}-${orgNo}`, email: `dc-owner-${tag}-${orgNo}@test.invalid`, password: 'unused', role: 'admin' } });
    const me = await prisma.partner.create({ data: { name: 'Me', createdById: owner.id } });
    const kavi = await prisma.partner.create({ data: { name: 'Kavi', createdById: owner.id } });
    clearActorNameCache();
    const token = jwt.sign({ id: owner.id, email: 'x@test.invalid', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const req = (url, { method = 'GET', body, partner = 'Me' } = {}) => new NextRequest(`http://localhost${url}`, {
      method,
      headers: { cookie: `auth_token=${token}`, 'x-active-partner': partner, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const ledger = () => prisma.transaction.findMany({ where: { createdById: owner.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const org = {
      owner, me, kavi, req, ledger,
      /** createLoan through the route; returns { loan, disbursementId, chargeId }. */
      createLoan: async ({ borrowerName = `Borrower ${tag}`, globalMemberId, amount = 10000, documentCharge = 500, partner = 'Me' } = {}) => {
        const res = await quiet(() => routes.loans.POST(req('/api/loans/consolidated?action=create', { method: 'POST', partner, body: {
          ...(globalMemberId ? { globalMemberId } : { borrowerName, contact: '9000000001' }),
          amount, documentCharge, interestRate: 500, loanType: 'Monthly', repaymentType: 'Monthly', installmentAmount: 2500,
          duration: 6, disbursementDate: disbursementDate.toISOString() } })));
        assert.equal(res.status, 201, 'loan created');
        const loan = await res.json();
        const charge = documentCharge > 0
          ? await prisma.transaction.findFirst({ where: { createdById: owner.id, type: 'DOCUMENT_CHARGE', loanId: loan.id } })
          : null;
        if (documentCharge > 0) assert.ok(charge, 'the document charge entry is linked to the new loan');
        return { loan, disbursementId: loan.transactionId, chargeId: charge?.id ?? null };
      },
      /** A loan from before the 2025 document charge entries: documentCharge set, no charge entry. */
      createLegacyLoan: async (opts = {}) => {
        const created = await org.createLoan({ ...opts, documentCharge: 0 });
        await prisma.loan.update({ where: { id: created.loan.id }, data: { documentCharge: opts.documentCharge ?? 500 } });
        return created;
      },
      deleteLoan: async (id) => {
        const res = await quiet(() => routes.loans.DELETE(req(`/api/loans/consolidated?action=delete&id=${id}&reason=${encodeURIComponent('Entered by mistake')}`, { method: 'DELETE' })));
        return { status: res.status, json: await res.json() };
      },
      /** Stored running balances equal a full recalculation (recalculate-balances route). */
      assertBalancesRecalc: async () => {
        const before = (await ledger()).map((r) => [r.id, r.partnerBalance, r.totalBalance]);
        const res = await quiet(() => routes.recalculate.POST(req('/api/recalculate-balances', { method: 'POST' })));
        assert.equal(res.status, 200);
        const after = (await ledger()).map((r) => [r.id, r.partnerBalance, r.totalBalance]);
        assert.deepEqual(before, after, 'stored balances match a full recalculation');
      },
      /** Entries that still count: not reversed, not a reversal (entry order). */
      liveIds: async () => {
        const rows = await ledger();
        const reversed = new Set(rows.map((r) => r.reversesId).filter(Boolean));
        return rows.filter((r) => !r.reversesId && !reversed.has(r.id)).map((r) => r.id);
      },
      /** Each id has exactly one reversal: same type, amount negated, same date; and it is in the response. */
      assertReversed: async (ids, json) => {
        for (const id of ids) {
          const original = await prisma.transaction.findUnique({ where: { id } });
          const reversal = await prisma.transaction.findUnique({ where: { reversesId: id } });
          assert.ok(reversal, `entry #${id} reversed`);
          assert.deepEqual([reversal.type, reversal.amount, reversal.date.getTime(), reversal.entryKind],
            [original.type, -original.amount, original.date.getTime(), 'REVERSAL']);
        }
        if (json) assert.deepEqual([...json.reversedTransactionIds].sort((x, y) => x - y), [...ids].sort((x, y) => x - y));
      },
    };
    return org;
  };

  try {
    await t.test('normal delete reverses the disbursement and the (linked) document charge', async () => {
      const o = await makeOrg();
      const a = await o.createLoan();
      const b = await o.createLoan({ borrowerName: `Later ${tag}`, amount: 4000, documentCharge: 0 });
      const { status, json } = await o.deleteLoan(a.loan.id);
      assert.equal(status, 200);
      assert.equal(json.message, 'Loan deleted successfully');
      assert.equal(json.documentChargeWarning, undefined);
      await o.assertReversed([a.disbursementId, a.chargeId], json);
      assert.deepEqual(await o.liveIds(), [b.disbursementId]);
      await o.assertBalancesRecalc();
      assert.equal((await o.ledger()).at(-1).partnerBalance, -4000);
    });

    await t.test('unlinked charge, borrower renamed before delete: the charge is still matched and reversed', async () => {
      const o = await makeOrg();
      const a = await o.createLoan({ borrowerName: `Ravi ${tag}`, amount: 20000, documentCharge: 700 });
      const b = await o.createLoan({ borrowerName: `Later ${tag}`, amount: 5000, documentCharge: 250 });
      await unlink(a.chargeId, b.chargeId);
      await prisma.globalMember.update({ where: { id: a.loan.borrowerId }, data: { name: `Ravi Kumar ${tag}` } });
      const charge = await prisma.transaction.findUnique({ where: { id: a.chargeId } });
      assert.equal(charge.note, `Document charge for loan to Ravi ${tag}`, 'note keeps the old name');
      assert.ok(!charge.note.includes(`Ravi Kumar ${tag}`), 'the old name-based lookup would miss it');

      const { status, json } = await o.deleteLoan(a.loan.id);
      assert.equal(status, 200);
      assert.equal(json.documentChargeWarning, undefined);
      await o.assertReversed([a.disbursementId, a.chargeId], json);
      assert.deepEqual(await o.liveIds(), [b.disbursementId, b.chargeId]);
      await o.assertBalancesRecalc();
      const rows = await o.ledger();
      assert.deepEqual(rows.at(-1).totalBalance, -4750, 'only the other loan counts: -5000 + 250');
    });

    await t.test('two loans, same borrower, amount, date and partner (unlinked): each delete reverses its own charge', async () => {
      const o = await makeOrg();
      const first = await o.createLoan({ borrowerName: `Sita ${tag}` });
      const second = await o.createLoan({ globalMemberId: first.loan.borrowerId });
      const third = await o.createLoan({ globalMemberId: first.loan.borrowerId });
      await unlink(first.chargeId, second.chargeId, third.chargeId);
      await prisma.globalMember.update({ where: { id: first.loan.borrowerId }, data: { name: `Sita Devi ${tag}` } });
      // Delete the middle one, then the first: neighbours keep their own entries.
      let r = await o.deleteLoan(second.loan.id);
      assert.equal(r.status, 200);
      assert.equal(r.json.documentChargeWarning, undefined);
      await o.assertReversed([second.disbursementId, second.chargeId], r.json);
      assert.deepEqual(await o.liveIds(), [first.disbursementId, first.chargeId, third.disbursementId, third.chargeId]);
      await o.assertBalancesRecalc();
      r = await o.deleteLoan(first.loan.id);
      assert.equal(r.status, 200);
      await o.assertReversed([first.disbursementId, first.chargeId], r.json);
      assert.deepEqual(await o.liveIds(), [third.disbursementId, third.chargeId]);
      await o.assertBalancesRecalc();
      assert.equal((await o.ledger()).at(-1).partnerBalance, -9500);
    });

    await t.test('the same amount and date from another partner is not taken', async () => {
      const o = await makeOrg();
      const mine = await o.createLegacyLoan({ borrowerName: `Gopi ${tag}` }); // mine has no entry
      const theirs = await o.createLoan({ borrowerName: `Gopi ${tag}`, partner: 'Kavi' });
      await unlink(theirs.chargeId);
      const r = await o.deleteLoan(mine.loan.id);
      assert.equal(r.status, 200);
      // The name fallback still matches Kavi's entry by note ("Gopi"), as the old lookup did, but
      // Kavi's loan is linked to it first, so it is not taken.
      await o.assertReversed([mine.disbursementId], r.json);
      assert.deepEqual(await o.liveIds(), [theirs.disbursementId, theirs.chargeId]);
      await o.assertBalancesRecalc();
    });

    await t.test('loan with no document charge: only the disbursement is reversed', async () => {
      const o = await makeOrg();
      const keep = await o.createLoan({ borrowerName: `Keep ${tag}`, amount: 3000, documentCharge: 300 });
      const plain = await o.createLoan({ borrowerName: `Plain ${tag}`, amount: 3000, documentCharge: 0 });
      const r = await o.deleteLoan(plain.loan.id);
      assert.equal(r.status, 200);
      assert.equal(r.json.documentChargeWarning, undefined);
      await o.assertReversed([plain.disbursementId], r.json);
      assert.deepEqual(await o.liveIds(), [keep.disbursementId, keep.chargeId]);
      await o.assertBalancesRecalc();
    });

    await t.test('legacy loan (full amount out, no document charge entry): only the disbursement is reversed', async () => {
      const o = await makeOrg();
      const legacy = await o.createLegacyLoan({ borrowerName: `Old ${tag}`, amount: 25000, documentCharge: 1000 });
      // A newer loan for the same charge, date and partner, created right after (inside the window), unlinked.
      const newer = await o.createLoan({ borrowerName: `New ${tag}`, amount: 25000, documentCharge: 1000 });
      await unlink(newer.chargeId);
      warnings.length = 0;
      const r = await o.deleteLoan(legacy.loan.id);
      assert.equal(r.status, 200);
      // The newer loan's entry is that loan's (amount + closest createdAt), so nothing is unresolved:
      // the response says no entry was found (the loans pages show it), and the log says so too.
      assert.match(r.json.documentChargeWarning, /No ledger entry was found for the loan's ₹1,000 document charge/);
      assert.equal(r.json.documentChargeCandidateIds, undefined);
      assert.ok(warnings.some((w) => w.includes('DOCUMENT_CHARGE transaction not found')), 'logs that no entry was found, as before');
      await o.assertReversed([legacy.disbursementId], r.json);
      assert.deepEqual(await o.liveIds(), [newer.disbursementId, newer.chargeId]);
      await o.assertBalancesRecalc();
    });

    await t.test('equally plausible entries: loan deleted, charges kept, warning returned', async () => {
      const o = await makeOrg();
      const a = await o.createLoan({ borrowerName: `Twin A ${tag}` });
      const b = await o.createLoan({ borrowerName: `Twin B ${tag}` });
      await unlink(a.chargeId, b.chargeId);
      // Same timestamps for both pairs (only possible through imports or hand edits) and both
      // borrowers renamed, so nothing tells the two entries apart.
      const t0 = new Date('2026-01-05T10:00:00.000Z');
      await maintenance((tx) => tx.transaction.updateMany({ where: { id: { in: [a.disbursementId, b.disbursementId] } }, data: { createdAt: t0 } }));
      await maintenance((tx) => tx.transaction.updateMany({ where: { id: { in: [a.chargeId, b.chargeId] } }, data: { createdAt: new Date(t0.getTime() + 1) } }));
      await prisma.globalMember.update({ where: { id: a.loan.borrowerId }, data: { name: `Twin A2 ${tag}` } });
      await prisma.globalMember.update({ where: { id: b.loan.borrowerId }, data: { name: `Twin B2 ${tag}` } });
      warnings.length = 0;
      const r = await o.deleteLoan(a.loan.id);
      assert.equal(r.status, 200);
      assert.equal(r.json.message, 'Loan deleted successfully');
      assert.deepEqual([...r.json.documentChargeCandidateIds].sort((x, y) => x - y), [a.chargeId, b.chargeId].sort((x, y) => x - y));
      assert.match(r.json.documentChargeWarning, /could not be told apart/);
      assert.ok(warnings.some((w) => w.includes('ambiguous')), 'logged');
      assert.equal(await prisma.loan.count({ where: { id: a.loan.id } }), 0);
      await o.assertReversed([a.disbursementId], r.json);
      assert.deepEqual((await o.liveIds()).sort((x, y) => x - y), [b.disbursementId, a.chargeId, b.chargeId].sort((x, y) => x - y));

      // With one borrower's name still on its note, the tie is split by the name.
      const o2 = await makeOrg();
      const c = await o2.createLoan({ borrowerName: `Twin C ${tag}` });
      const d = await o2.createLoan({ borrowerName: `Twin D ${tag}` });
      await unlink(c.chargeId, d.chargeId);
      await maintenance((tx) => tx.transaction.updateMany({ where: { id: { in: [c.disbursementId, d.disbursementId] } }, data: { createdAt: t0 } }));
      await maintenance((tx) => tx.transaction.updateMany({ where: { id: { in: [c.chargeId, d.chargeId] } }, data: { createdAt: new Date(t0.getTime() + 1) } }));
      await prisma.globalMember.update({ where: { id: c.loan.borrowerId }, data: { name: `Twin C2 ${tag}` } });
      const r2 = await o2.deleteLoan(c.loan.id);
      assert.equal(r2.status, 200);
      assert.equal(r2.json.documentChargeWarning, undefined);
      await o2.assertReversed([c.disbursementId, c.chargeId], r2.json);
      assert.deepEqual(await o2.liveIds(), [d.disbursementId, d.chargeId]);
    });

    await t.test('an already reversed charge is not a candidate (the second twin is matched after the first)', async () => {
      const o = await makeOrg();
      const a = await o.createLoan({ borrowerName: `Pair A ${tag}` });
      const b = await o.createLoan({ borrowerName: `Pair B ${tag}` });
      await unlink(a.chargeId, b.chargeId);
      let r = await o.deleteLoan(a.loan.id);
      assert.equal(r.status, 200);
      await o.assertReversed([a.disbursementId, a.chargeId], r.json);
      r = await o.deleteLoan(b.loan.id);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      await o.assertReversed([b.disbursementId, b.chargeId], r.json);
      assert.deepEqual(await o.liveIds(), []);
      await o.assertBalancesRecalc();
      assert.equal((await o.ledger()).at(-1).totalBalance, 0);
    });

    // ---- scripts/sql/find-orphan-doc-charges.sql against these fixtures ----
    await t.test('find-orphan-doc-charges.sql lists only charges with no loan left', async () => {
      const sqlFile = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'sql', 'find-orphan-doc-charges.sql'), 'utf8');
      const select = sqlFile.replace(/--[^\n]*/g, '').replace(/\bBEGIN\s+READ\s+ONLY\s*;/i, '').replace(/\bROLLBACK\s*;/i, '').trim().replace(/;\s*$/, '');
      assert.ok(/^\s*(WITH|SELECT)\b/i.test(select), 'a single SELECT');
      assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT)\b/i.test(select), 'read-only');
      const run = () => prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return tx.$queryRawUnsafe(select);
      });
      const ours = (rows) => rows.filter((r) => String(r.owner_email || '').includes(tag));

      // So far the fixtures hold no orphan: reversed pairs are left out, and the ambiguous case kept
      // two entries for one loan left (it shows as "check" since the deleted twin's entry still has
      // a loan candidate).
      let rows = ours(await run());
      assert.deepEqual(rows.filter((r) => r.kind === 'orphan'), [], 'no orphan yet');

      // Make one: an unlinked charge of a loan deleted with only its disbursement reversed.
      const o = await makeOrg();
      const a = await o.createLoan({ borrowerName: `Lost ${tag}`, amount: 12000, documentCharge: 600 });
      const keep = await o.createLoan({ borrowerName: `Kept ${tag}`, amount: 12000, documentCharge: 400 });
      await unlink(a.chargeId);
      const ctx = { source: 'app', action: 'test.fixture', reason: 'fixture', actorUserId: o.owner.id, actorName: 'fixture',
        actorPartnerId: null, dataOwnerId: o.owner.id, requestId: randomUUID(), ip: null, userAgent: null };
      await withAudit(ctx, async (tx) => {
        await reverseEntry(tx, o.owner.id, a.disbursementId, 'fixture: old-style delete');
        await tx.loan.delete({ where: { id: a.loan.id } });
      });
      rows = ours(await run());
      const orphans = rows.filter((r) => r.kind === 'orphan');
      assert.deepEqual(orphans.map((r) => [r.id, Number(r.amount), r.partner]), [[a.chargeId, 600, 'Me']]);
      assert.ok(orphans[0].note.includes(`Lost ${tag}`));
      const total = rows.find((r) => r.kind === 'partner total' && r.owner_email === o.owner.email);
      assert.equal(Number(total.amount), 600);
      assert.equal(Number(total.orphans), 1);
      assert.ok(!rows.some((r) => r.id === keep.chargeId), 'a live loan\'s charge is not listed');
    });
  } finally {
    await prisma.$disconnect();
  }
});
