// Run with: node tests/test-member-dues.js
// Members list search, per-member dues / payment history, and the shared dues builder.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const root = path.resolve(__dirname, "..");

function load(file, mocks = {}, globals = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const context = {
    exports: {},
    console,
    ...globals,
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      throw new Error(`Unexpected import: ${name}`);
    },
  };
  context.module = { exports: context.exports };
  vm.runInNewContext(outputText, context);
  return context.exports;
}
const json = (v) => JSON.stringify(v);

// lib/loanTerms (top-up terms by date, Phase 4b) is pure; duesTracker, monthlyAggregations and duesAccounts import it.
const loanTerms = load("lib/loanTerms.ts", { "./fiscalPeriods": load("lib/fiscalPeriods.ts") });
const tracker = load("lib/duesTracker.ts", { "./monthlyAggregations": load("lib/monthlyAggregations.ts", { "./loanTerms": loanTerms }), "./loanTerms": loanTerms });
const duesAccounts = load("lib/duesAccounts.ts", { "./duesTracker": tracker, "./loanTerms": loanTerms });
const listTypes = load("lib/list/types.ts");
const listServer = load("lib/list/server.ts", { "./types": listTypes });

const now = new Date();
const monthsAgo = (n, day = now.getDate()) => new Date(now.getFullYear(), now.getMonth() - n, day);
const ravi = { id: 1, name: "Ravi", contact: "9876543210" };
const sita = { id: 2, name: "Sita", contact: "9000000000" };

const loans = [
  // Ravi: disbursed 3 months ago → installments 1..3 overdue/due, 1 paid
  { id: 11, createdById: 7, borrowerId: 1, loanType: "Monthly", repaymentType: "Monthly", installmentAmount: 1000, duration: 6,
    disbursementDate: monthsAgo(3, 1), borrower: ravi, repayments: [{ period: 1, amount: 1000, paidDate: monthsAgo(2, 1) }] },
  { id: 12, createdById: 7, borrowerId: 2, loanType: "Monthly", repaymentType: "Monthly", installmentAmount: 500, duration: 6,
    disbursementDate: monthsAgo(2, 1), borrower: sita, repayments: [] },
];
const chitFunds = [
  { id: 21, name: "Gold 1L", createdById: 7, startDate: monthsAgo(1, 1), duration: 10, monthlyContribution: 5000, firstMonthContribution: null,
    members: [
      { id: 31, globalMemberId: 1, globalMember: ravi, contributions: [{ month: 1, amount: 2000, paidDate: monthsAgo(1, 1), balancePaymentStatus: "Pending" }] },
      { id: 32, globalMemberId: 2, globalMember: sita, contributions: [] },
    ] },
];
const queries = [];
const fakeDb = {
  loan: { async findMany(q) { queries.push(["loan", q]); return loans.filter((l) => !q.where.borrowerId || l.borrowerId === q.where.borrowerId); } },
  chitFund: { async findMany(q) { queries.push(["chit", q]); return chitFunds; } },
};

(async () => {
  // ---- shared builder ----
  let r = await duesAccounts.buildDueAccounts(fakeDb, 7, { horizonDays: 0 });
  assert.equal(r.accounts.length, 4, "2 loans + 2 chit memberships");
  assert.equal(queries[0][1].where.createdById, 7);
  r = await duesAccounts.buildDueAccounts(fakeDb, 7, { horizonDays: 0, globalMemberId: 1 });
  assert.equal(json(r.accounts.map((a) => a.key).sort()), json(["chit-21-31", "loan-11"]));
  assert.ok(r.accounts.every((a) => a.globalMemberId === 1), "only Ravi's accounts");
  const loanAcct = r.accounts.find((a) => a.kind === "loan");
  assert.equal(json(loanAcct.periods.map((p) => p.period)), json([2, 3]));
  assert.equal(loanAcct.actionHref, "/loans/11/repayments/new");
  const chitAcct = r.accounts.find((a) => a.kind === "chit");
  assert.equal(chitAcct.periods[0].outstanding, 3000, "partial contribution leaves 3000");
  assert.equal(chitAcct.actionHref, "/chit-funds/21/contributions?month=1");
  assert.equal(r.summary.overdueMembers, 1);
  assert.equal(queries.at(-2)[1].where.borrowerId, 1);
  assert.equal(json(queries.at(-1)[1].include.members.where), json({ globalMemberId: 1 }));

  // ---- members route ----
  const members = [
    { id: 1, name: "Ravi Kumar", contact: "9876543210", createdById: 7 },
    { id: 2, name: "Sita", contact: "9000000000", createdById: 7 },
    { id: 3, name: "Other", contact: "1", createdById: 99 },
  ];
  let lastListQuery;
  let lastListOrder;
  const contributions = [
    { id: 1, amount: 2000, month: 1, paidDate: monthsAgo(1, 2), balance: 3000, notes: "part", chitFund: { id: 21, name: "Gold 1L" }, collectedBy: { name: "Arun" } },
  ];
  const repayments = [
    { id: 5, amount: 1000, period: 1, paidDate: monthsAgo(2, 1), paymentType: "full", loan: { id: 11, loanType: "Monthly", repaymentType: "Monthly" }, collectedBy: null },
    { id: 6, amount: 1000, period: 2, paidDate: monthsAgo(0, 1), paymentType: "interestOnly", loan: { id: 11, loanType: "Monthly", repaymentType: "Monthly" }, collectedBy: null },
  ];
  const historyQueries = [];
  // History counts and totals come from prisma aggregates (paginated in the database since Phase 5).
  const totals = (rows) => ({ _count: { _all: rows.length }, _sum: { amount: rows.length ? rows.reduce((s, r) => s + r.amount, 0) : null } });
  const prisma = {
    globalMember: {
      async count({ where }) { lastListQuery = where; return 1; },
      async findMany({ where, orderBy }) { lastListQuery = where; lastListOrder = orderBy; return [members[0]]; },
      async findUnique({ where }) { return members.find((m) => m.id === where.id) || null; },
    },
    contribution: {
      async findMany(q) { historyQueries.push(["c", q]); return q.where.chitFundId && q.where.chitFundId !== 21 ? [] : contributions; },
      async aggregate(q) { return totals(q.where.chitFundId && q.where.chitFundId !== 21 ? [] : contributions); },
      async findFirst() { return { paidDate: contributions[0].paidDate, amount: 2000 }; },
    },
    repayment: {
      async findMany(q) { historyQueries.push(["r", q]); return repayments; },
      async aggregate() { return totals(repayments); },
      async findFirst() { return { paidDate: repayments[1].paidDate, amount: 1000 }; },
    },
    loan: fakeDb.loan,
    chitFund: fakeDb.chitFund,
  };
  const route = load("app/api/members/consolidated/route.ts", {
    "next/server": { NextResponse: { json: (body, o) => ({ body, status: o?.status ?? 200 }) } },
    "../../../../lib/prisma": { default: prisma, __esModule: true },
    "../../../../lib/auth": { getCurrentUserId: async () => 7, getActorUserId: async () => 7 },
    "../../../../lib/notifications": {},
    "../../../../lib/paymentSchedule": {},
    "../../../../lib/loanTerms": loanTerms,
    "../../../../lib/duesTracker": tracker,
    "../../../../lib/duesAccounts": duesAccounts,
    "../../../../lib/list/server": listServer,
    "../../../../lib/list/types": listTypes,
    "../../../../lib/memberInsights": {}, // summary / timeline: tests/test-member-insights.js
    "../../../../lib/memberTimeline": {},
    // Audit wiring is covered by tests/test-audit-wiring-admin.js; this test only reads.
    "../../../../lib/audit/context": { auditContext: async () => ({}) },
    "../../../../lib/audit/withAudit": { withAudit: async () => { throw new Error("no writes in this test"); } },
    "../../../../lib/audit/reason": { requireDeleteReason: () => null },
  }, { URL });
  const get = (qs) => route.GET({ url: `http://x/api/members/consolidated?${qs}` });

  // search
  let res = await get("action=list&page=1&pageSize=10&search=%20ravi%20");
  assert.equal(res.status, 200);
  assert.equal(res.body.search, "ravi");
  assert.equal(lastListQuery.createdById, 7);
  assert.equal(json(lastListQuery.OR), json([{ name: { contains: "ravi", mode: "insensitive" } }, { contact: { contains: "ravi" } }]));
  await get("action=list&search=");
  assert.equal(lastListQuery.OR, undefined, "blank search returns everyone");
  assert.equal(lastListQuery.createdById, 7);
  await get(`action=list&search=${"x".repeat(150)}`);
  assert.equal(lastListQuery.OR[0].name.contains.length, 100);

  // dues
  res = await get("action=dues&id=1&horizonDays=30");
  assert.equal(res.status, 200);
  assert.ok(res.body.accounts.every((a) => a.globalMemberId === 1));
  assert.equal(res.body.lastPayment.amount, 1000, "latest of contribution/repayment");
  assert.equal((await get("action=dues&id=3")).status, 403);
  assert.equal((await get("action=dues&id=404")).status, 404);
  assert.equal((await get("action=dues")).status, 400);
  assert.equal((await get("action=dues&id=1&horizonDays=-1")).status, 400);

  // history
  res = await get("action=history&id=1&page=1&pageSize=2");
  assert.equal(res.status, 200);
  assert.equal(res.body.totalCount, 3);
  assert.equal(res.body.totalPages, 2);
  assert.equal(res.body.totalAmount, 4000);
  assert.equal(json(res.body.items.map((i) => i.key)), json(["r-6", "c-1"]), "newest first");
  assert.equal(res.body.items[0].detail, "Interest only");
  assert.equal(res.body.items[1].balance, 3000);
  assert.equal(historyQueries[0][1].where.chitFund.createdById, 7);
  assert.equal(historyQueries[1][1].where.loan.createdById, 7);
  res = await get("action=history&id=1&kind=contribution");
  assert.equal(json(res.body.items.map((i) => i.kind)), json(["contribution"]));
  res = await get("action=history&id=1&account=loan-11");
  assert.ok(res.body.items.every((i) => i.accountKey === "loan-11"));
  assert.equal((await get("action=history&id=3")).status, 403);
  // history is paginated in the database: each table returns at most page × pageSize rows, newest first
  historyQueries.length = 0;
  res = await get("action=history&id=1&page=2&pageSize=2");
  assert.equal(json(historyQueries.map(([, q]) => q.take)), json([4, 4]));
  assert.equal(json(historyQueries[0][1].orderBy), json([{ paidDate: "desc" }, { id: "desc" }]));
  assert.equal(json(res.body.items.map((i) => i.key)), json(["r-5"]));
  assert.equal(json(res.body.meta), json({ page: 2, pageSize: 2, totalCount: 3, totalPages: 2, hasPrev: true, hasNext: false, sort: null, order: null, q: null }));

  // list contract (Phase 5): no new params → today's query; q / sort / has go through whitelists
  res = await get("action=list&page=1&pageSize=10");
  assert.equal(json(lastListOrder), json({ name: "asc" }));
  assert.equal(json(Object.keys(res.body)), json(["members", "totalCount", "search", "page", "pageSize", "totalPages", "meta"]));
  await get("action=list&q=98765&sort=loans&order=desc&has=none");
  assert.equal(json(lastListQuery.OR), json([{ name: { contains: "98765", mode: "insensitive" } }, { contact: { contains: "98765", mode: "insensitive" } }]));
  assert.equal(json(lastListOrder), json([{ loans: { _count: "desc" } }, { id: "desc" }]));
  assert.equal(json(lastListQuery.loans), json({ none: {} }));
  await get("action=list&sort=createdById");
  assert.equal(json(lastListOrder), json({ name: "asc" }), "unknown sort keys are ignored");

  // dues list params filter the computed accounts with the Dues Tracker's rules
  const duesList = load("lib/duesList.ts");
  const accts = [
    { key: "a", kind: "loan", memberName: "Zed", entityName: "Loan #1", contact: "9000", overdueAmount: 100, upcomingAmount: 0, maxDaysOverdue: 95, totalOutstanding: 100 },
    { key: "b", kind: "chit", memberName: "Amy", entityName: "Gold", contact: "", overdueAmount: 0, upcomingAmount: 50, maxDaysOverdue: 0, totalOutstanding: 50 },
    { key: "c", kind: "loan", memberName: "Bob", entityName: "Loan #2", contact: "8000", overdueAmount: 300, upcomingAmount: 10, maxDaysOverdue: 12, totalOutstanding: 310 },
  ];
  const keys = (q) => duesList.filterDueAccounts(accts, q).map((a) => a.key).join("");
  assert.equal(keys({}), "acb");
  assert.equal(keys({ sort: "amount" }), "cab");
  assert.equal(keys({ sort: "name" }), "bca");
  assert.equal(keys({ kind: "loan" }), "ac");
  assert.equal(keys({ status: "upcoming" }), "cb");
  assert.equal(keys({ aging: "90+" }), "a");
  assert.equal(keys({ aging: "1-30" }), "c");
  assert.equal(keys({ q: "GOLD" }), "b");
  assert.equal(keys({ q: "8000" }), "c");

  // Pending now = overdue + due today; amounts due later stay apart (Dues Tracker / member Pending dues cards).
  const asOf = new Date(2026, 11, 13, 10);
  const per = (day, outstanding) => {
    const d = new Date(2026, 11, day);
    return { period: day, dueDate: d.toISOString(), expected: outstanding, paid: 0, outstanding,
      daysOverdue: tracker.daysOverdue(d, asOf), status: tracker.dueStatus(d, asOf) };
  };
  const split = tracker.summarizePeriods([per(1, 1000), per(13, 500), per(20, 700), per(27, 300)]);
  assert.equal(split.totalOutstanding, 2500);
  assert.equal(split.overdueAmount, 1000);
  assert.equal(split.dueNowAmount, 1500, "pending now: overdue + due today");
  assert.equal(split.notYetDueAmount, 1000, "not yet due: after today");
  assert.equal(split.notYetDuePeriods, 2);
  assert.equal(split.nextDueDate, new Date(2026, 11, 20).toISOString());
  assert.equal(split.upcomingAmount, 1500, "upcoming filter keeps due-today + later");
  const onlyLater = tracker.summarizePeriods([per(20, 700)]);
  assert.equal(onlyLater.dueNowAmount, 0);
  assert.equal(onlyLater.notYetDueAmount, 700);

  console.log("PASS: member search, per-member dues and payment history, shared dues builder.");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
