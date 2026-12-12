# Ledger rules: operations note

The cash ledger is the `"Transaction"` table. Plan: `~/.claude/plans/ledger-corrections-plan.md`.
Code: `lib/ledger/` (post, reverse, adjust, top-up). Migration: `prisma/migrations/20261213_ledger_reversals/migration.sql`.

## The rule

**The ledger is append-only for money.** A posted entry is never deleted, and its money columns never change.
A correction is always a new entry:

- **Delete a record** (loan, repayment, contribution, auction, recovery receipt, whole chit fund): each live
  entry of the record gets a **reversal** (same type and partners, amount negated, same date, `reversesId` →
  the original, `entryKind = 'REVERSAL'`). Then the business record is deleted. The audit log keeps its old
  values and the reason.
- **Edit a money field** (loan amount or document charge, contribution or auction amount): an **adjustment**
  entry for the difference (`entryKind = 'ADJUSTMENT'`). Money given later on a loan is a **top-up**
  (`entryKind = 'TOPUP'`, plus a `LoanTopUp` row). A date or partner change reverses the entry and posts it again.

New entries are appended (entry order = `createdAt`, `id`), so the stored running balances never need a replay.
"Recalculate balances" (Admin) stays as a repair tool; it only rewrites `partnerBalance` / `totalBalance`.

**Writers run at READ COMMITTED.** Every ledger write takes the per-owner partner-balance lock
(`lib/ledger/lock.ts`) and reads the latest balances after it. Only READ COMMITTED lets those reads see what
the previous lock holder committed: a `SERIALIZABLE` / `REPEATABLE READ` snapshot is taken at the first
statement (the lock, before the wait), so the new entry would be built on a stale latest row and every later
running balance would carry the error. `lib/ledger` refuses to append outside READ COMMITTED.

**Older document charges.** A loan's `DOCUMENT_CHARGE` entry written before the ledger links has no `loanId`.
The app (`findUnlinkedDocumentCharge` in `lib/ledger/edits.ts`) and the migration backfill find it by the
disbursement link rule: same owner, same date, credited to the disbursing partner, created 0 to 10 s after
the disbursement entry; first with the amount equal to the loan's document charge, then without the amount
(the record's charge may have been edited before this rule), and only when exactly one entry fits and no
other loan claims it. A money edit that cannot tell the entry apart is refused with a 409; a loan delete goes
ahead and returns a warning the loans pages show.

## What the database enforces

Trigger function `ledger_transaction_guard()` (triggers `ledger_transaction_append_only`,
`ledger_transaction_no_truncate`), in the migration's re-runnable extras:

| Operation on `"Transaction"` | Without the maintenance switch |
|---|---|
| `DELETE` | refused |
| `TRUNCATE` (also reached by `TRUNCATE "Loan" CASCADE`, `"User" CASCADE`, ...) | refused |
| `UPDATE` of `amount`, `type`, `date`, `createdById`, `createdAt`, `reversesId`, `entryKind`, `from_partner`, `to_partner` | refused |
| `UPDATE` of `from_partner_id` / `to_partner_id` to another partner or to `NULL` | refused |
| `UPDATE` of `partnerBalance`, `totalBalance`, `note`, `category`, `entered_by`, `action_performer`, `loanId`, `contributionId`, `auctionId`, `balanceContributionId`, `updatedAt` | allowed |
| `INSERT` | allowed |

The partner name snapshots (`from_partner`, `to_partner`) are protected too: no code path rewrites them (a
partner rename leaves old entries as they were), and partner filters match on them.

**A partner with ledger entries cannot be deleted.** The foreign keys would set the partner ids of its
entries to `NULL` (`ON DELETE SET NULL`), which the guard refuses, so the delete fails. The partner delete
route (`app/api/partners/[id]`) refuses first with a 409 (it counts the entries by partner id and by name).
Mark such a partner inactive instead.

An update that writes a protected column with its **current** value is not a change and passes. Refusals raise
`Ledger is append-only: ...` (SQLSTATE `P0001`) with a hint, so a missed code path fails loudly instead of
quietly breaking the Amount Flow Tally.

The static gate in `tests/test-audit-coverage.js` (bottom, "Ledger gate") fails the build when app code
(`app/`, `lib/`) calls `transaction.delete` / `deleteMany` / `upsert`, updates a protected column, writes
ledger rows through a nested relation, or runs raw `UPDATE` / `DELETE` / `TRUNCATE` on `"Transaction"`. The
known balance, category and link writers are listed in its `LEDGER_ALLOWLIST`, column-checked.

## The maintenance switch (repair scripts only)

A data repair that really has to change or remove a posted entry sets the switch **inside its own
transaction**, together with the audit context (docs/audit-log.md), so the change is attributed:

```sql
BEGIN;
SET LOCAL application_name = 'fix-2026-12-xx-wrong-entry (mano)';
SELECT set_config('ledger.maintenance', 'on', true),           -- true = this transaction only
       set_config('audit.source', 'system', true),
       set_config('audit.action', 'fix.wrong-entry', true),
       set_config('audit.reason', 'Why this repair is needed', true),
       set_config('audit.owner_id', '<org user id>', true);
-- the repair
UPDATE "Transaction" SET amount = ... WHERE id = ...;
COMMIT;
```

- Always `is_local = true` (the third argument). The switch then ends with `COMMIT` / `ROLLBACK` and can never
  leak into a pooled connection. Never set it session-wide, in `postgresql.conf`, or with `ALTER DATABASE`.
- Only the exact value `'on'` lifts the guard.
- The audit log still records every row the repair changes (old and new values).
- After a repair that changes amounts, partners or entry order, run "Recalculate balances".
- Prefer a reversal or adjustment through `lib/ledger` whenever the history allows it.

From Prisma: `prisma.$transaction(async (tx) => { await tx.$executeRaw\`SELECT set_config('ledger.maintenance', 'on', true)\`; ... })`.

## Migrations, restores, test databases

- **Future migrations** that rewrite data in `"Transaction"` (an `UPDATE` of a protected column, a `DELETE`)
  must set the switch first: `SELECT set_config('ledger.maintenance', 'on', true);` at the top of the migration
  (Prisma runs each migration file in one transaction). Schema changes (`ALTER TABLE ... ADD COLUMN`, indexes,
  even column rewrites) do not fire row triggers and need nothing.
- **Restores**: a full `pg_restore` into an empty database is fine (data loads before the triggers are
  created). A data-only restore only inserts. Wiping a database before a restore with `TRUNCATE` is refused:
  drop and recreate the database instead (or `TRUNCATE` inside a transaction with the switch on).
- **Throwaway test databases** (`~/.cache/chit-fund-ui-standard/`): `apply-audit.sh --strip` drops the guard
  (seed.js truncates every table), `apply-ledger.sh` creates it again; `make-test-db.sh` gives a DB with it on.
- `scripts/test-interest-only-fix.js` deletes a ledger row and fails against a guarded database; do not run it
  there.
