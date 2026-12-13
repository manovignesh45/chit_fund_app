# Audit log: operations note

Migration: `prisma/migrations/20261212_add_audit_log/migration.sql`. UI: `/audit` (Settings) and the
History tabs on loan, chit fund, member and transaction pages. API: `GET /api/audit` (read only).

## What is logged

- **Every row change** (INSERT / UPDATE / DELETE) on the audited tables, by Postgres triggers
  (`audit_row_change()`), whoever makes it: the app, nested Prisma writes, `deleteMany` cascades,
  scripts, psql. Audited: Transaction, Loan, ChitFund, Repayment, Contribution, Auction, Member,
  GlobalMember, AuctionBooking, ChitFundFixedAmount, ChitFundTemplate, PaymentSchedule, Partner,
  User (password always stored as `[redacted]`), LoanTopUp (triggers added by
  `20261213_ledger_reversals`), and LoanRecoveryEvent (inserts only).
  Not audited: Notification, Message, MessageReadState, EmailLog.
- **TRUNCATE** of an audited table: one row per table (`operation = 'TRUNCATE'`, no record or data),
  `audit_table_truncate()`. `TRUNCATE ... CASCADE` logs every table it empties.
- **Events with no row change**, written by the app (`recordEvent`, `tableName = '_event'`):
  sign-in, failed sign-in (never what was typed: an unknown identifier stores only the reason; a
  known one stores that account's email from the database), sign-out, exports, and
  `transactions.recalculate-balances`.
- **Baseline**: the migration writes one `SNAPSHOT` row per existing audited record (action
  `audit.baseline`), so history starts at go-live.

Each row keeps the full old and new row (`oldData` / `newData`, JSON), `changedFields`, who
(actor id and name snapshot, partner, data owner), why (`action`, `reason`), where (IP, user agent,
request id) and `txId`. Rows of one database transaction share `txId` and `occurredAt` and are shown
as one event; the event key is `"<txId>:<occurredAt epoch ms>"` (a txId alone can repeat after a
restore into another cluster).

### Noise columns

Derived columns rewritten on page loads and balance replays. An UPDATE that changes only these
(and/or `updatedAt`) writes **no** row; when a real field changes in the same UPDATE they are still
stored inside `oldData` / `newData`.

| Table | Noise columns |
|---|---|
| Transaction | `partnerBalance`, `totalBalance` |
| Loan | `currentMonth`, `overdueAmount`, `missedPayments`, `nextPaymentDate` |
| ChitFund | `currentMonth` |
| all | `updatedAt` |

So a full balance replay (`recalculate-balances`, the replays after deletes) adds no row changes;
the recalculate route logs one `transactions.recalculate-balances` event with the count.

## How the app attributes a change: `withAudit`

`lib/audit/withAudit.ts`. The trigger reads transaction-local `audit.*` settings
(`set_config(..., true)`, safe with the connection pool). Writes without them are still logged, as
`source = 'db'`.

```ts
const ctx = await auditContext(request, 'loan.update', { reason });   // lib/audit/context.ts
await withAudit(ctx, (tx) => tx.loan.update({ ... }));              // own transaction
// or, inside an existing $transaction, right after its advisory lock:
await setAuditContext(tx, ctx);
```

- `auditContext(request, action)` takes the actor from the session (a partner login acts on the
  owner's data: actor = the person, `dataOwnerId` = the org), the reason (`x-audit-reason` header
  or `?reason=`), IP and user agent. `systemContext(job)` for background work (`source = 'system'`).
- Money-record deletes require a reason (`lib/audit/reason.ts`, `requireDeleteReason`), and so do
  money-field edits (`requireEditReason`): a loan's amount, document charge or disbursement date, a
  contribution's or auction's amount or date, and a loan top-up (`loan.topup`, its note is the
  reason). Those edits post ledger corrections in the same transaction (`lib/ledger/edits.ts`).
- `recordEvent(ctx, action, details)` for events with no row change. It never throws.

## The coverage gate and the tests

`tests/test-audit-coverage.js` (static, no database) fails when a write on an audited model is not
inside `withAudit` / a `$transaction` that calls `setAuditContext`, unless `ALLOWLIST` names it
(noise-only writes are column-checked). New write path: wrap it, do not allowlist it. The same file
holds the ledger gate (no ledger deletes or money-column updates in app code; see
[ledger-rules.md](ledger-rules.md)).

Full suite, on the throwaway Postgres only (port 55439; it drops and recreates the named DB):

```bash
cd microfinance-app
SP=<scratch dir of the throwaway cluster> AUDIT_TEST_DB=audit_suite bash tests/run-audit-suite.sh
```

It runs the coverage gate, the wiring suites (every write action through the real route handlers,
as admin and as a partner login), `test-audit-no-db-source.js` (no unattributed app writes), the
trigger / context / list / delete-reason suites and the related money suites, then prints a table.

## Operations rules

- **Data-fix SQL scripts** run without app context and show up as `source = 'db'`, with
  `dbUser = "<session user> / <application_name> @ <client ip>"`. That is intended. Say who and why
  in the script:
  ```sql
  SET application_name = 'fix-2026-12-xx-doc-charge (mano)';
  ```
  To attribute a fix fully, set the context inside the fix's transaction instead:
  `SELECT set_config('audit.source', 'system', true), set_config('audit.action', 'fix.doc-charge', true), set_config('audit.reason', '...', true), set_config('audit.owner_id', '<org user id>', true);`
- **Never disable or drop the append-only guard** (`audit_log_append_only`,
  `audit_log_no_truncate`). `UPDATE`, `DELETE` and `TRUNCATE` on `"AuditLog"` raise by design.
- **The ledger (`"Transaction"`) is append-only for money too**: `DELETE`, `TRUNCATE` and changes to
  amount, type, date, partners, owner, entry order or reversal links raise
  (`ledger_transaction_guard`). Corrections are new entries (reversal, adjustment, top-up). A repair
  script that must change a posted entry sets `SELECT set_config('ledger.maintenance', 'on', true)`
  inside its transaction, next to the audit context above. Rules, allowed columns and the switch:
  [ledger-rules.md](ledger-rules.md).
- **Restores**: a full `pg_restore` into an empty database is fine (the dump carries the log and the
  triggers). A **data-only restore into a database that already has the triggers** must use
  `pg_restore --data-only --disable-triggers` (needs superuser), or restore `"AuditLog"` last:
  otherwise every restored business row fires the trigger and writes a fake `source = 'db'` row,
  and the guard blocks any attempt to clean those up.
- **A second database role** (e.g. a restricted app role later): the trigger functions are
  `SECURITY DEFINER`, so business writes are logged without INSERT on `"AuditLog"`; the app's
  `recordEvent` inserts directly, so that role still needs `INSERT` on `"AuditLog"` (and `USAGE` on
  its sequence), never `UPDATE` / `DELETE`.
- **Retention: forever.** There is no purge job; do not add one. Growth is a few MB a year.
