-- Ledger corrections foundation (plan: ~/.claude/plans/ledger-corrections-plan.md, Phase 1).
-- 1. DDL: exactly what Prisma generates for the schema change (no drift): Transaction.entryKind,
--    Transaction.reversesId (self-relation, one reversal per entry), the many-to-one links
--    Transaction.loanId / contributionId / auctionId, and the LoanTopUp table.
-- 2. Extras (below the "ledger-extras" marker; invisible to Prisma, so no drift): audit triggers on
--    "LoanTopUp", and a backfill of the new links on existing entries (loan disbursements, loan
--    repayments, contributions, auction payouts, unambiguous document charges), attributed in the
--    audit log as source 'system', action 'ledger.backfill-links'.
-- Test databases built with `prisma db push` get the extras from
-- ~/.cache/chit-fund-ui-standard/apply-ledger.sh, which runs everything after the marker line.

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "auctionId" INTEGER,
ADD COLUMN     "contributionId" INTEGER,
ADD COLUMN     "entryKind" TEXT,
ADD COLUMN     "loanId" INTEGER,
ADD COLUMN     "reversesId" INTEGER;

-- CreateTable
CREATE TABLE "LoanTopUp" (
    "id" SERIAL NOT NULL,
    "loanId" INTEGER NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "partnerId" INTEGER,
    "transactionId" INTEGER,
    "note" TEXT,
    "createdById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LoanTopUp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LoanTopUp_transactionId_key" ON "LoanTopUp"("transactionId");

-- CreateIndex
CREATE INDEX "LoanTopUp_loanId_idx" ON "LoanTopUp"("loanId");

-- CreateIndex
CREATE INDEX "LoanTopUp_createdById_idx" ON "LoanTopUp"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_reversesId_key" ON "Transaction"("reversesId");

-- CreateIndex
CREATE INDEX "Transaction_loanId_idx" ON "Transaction"("loanId");

-- CreateIndex
CREATE INDEX "Transaction_contributionId_idx" ON "Transaction"("contributionId");

-- CreateIndex
CREATE INDEX "Transaction_auctionId_idx" ON "Transaction"("auctionId");

-- AddForeignKey
ALTER TABLE "LoanTopUp" ADD CONSTRAINT "LoanTopUp_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "Loan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanTopUp" ADD CONSTRAINT "LoanTopUp_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanTopUp" ADD CONSTRAINT "LoanTopUp_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanTopUp" ADD CONSTRAINT "LoanTopUp_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "Transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "Loan"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "Contribution"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_auctionId_fkey" FOREIGN KEY ("auctionId") REFERENCES "Auction"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ledger-extras: begin (everything below is re-runnable: apply-ledger.sh applies it to db-push test DBs)

-- ---------------------------------------------------------------------------------------------
-- (a) Audit: "LoanTopUp" is a money record, audited like the others in 20261212_add_audit_log
--     (row trigger, no noise columns besides "updatedAt"; TRUNCATE statement trigger). Its rows
--     carry "createdById", so the trigger's data-owner fallback needs no change.
-- ---------------------------------------------------------------------------------------------
DROP TRIGGER IF EXISTS audit_loan_top_up ON "LoanTopUp";
CREATE TRIGGER audit_loan_top_up AFTER INSERT OR UPDATE OR DELETE ON "LoanTopUp"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
DROP TRIGGER IF EXISTS audit_loan_top_up_truncate ON "LoanTopUp";
CREATE TRIGGER audit_loan_top_up_truncate AFTER TRUNCATE ON "LoanTopUp"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();

-- ---------------------------------------------------------------------------------------------
-- (b) Backfill the many-to-one links on existing entries. Only NULL links are filled, so a re-run
--     changes nothing. Each UPDATE fires audit_row_change() on "Transaction"; the link columns are
--     not noise columns there, so every change is logged. The context is set session-wide
--     (is_local = false) so it holds whether or not the runner wraps the file in one transaction,
--     and is cleared again at the end ('' = unset for the trigger).
-- ---------------------------------------------------------------------------------------------
SELECT set_config('audit.source', 'system', false),
       set_config('audit.action', 'ledger.backfill-links', false),
       set_config('audit.reason', 'Migration 20261213_ledger_reversals: link existing ledger entries to their loan, contribution or auction', false);

-- Loan disbursements: the loan's 1:1 Loan.transactionId.
UPDATE "Transaction" t SET "loanId" = l.id
  FROM "Loan" l
 WHERE l."transactionId" = t.id AND t."loanId" IS NULL;

-- Loan repayments (and recovery receipts): the 1:1 Repayment.transactionId -> Repayment.loanId,
-- whatever the entry's type, so every entry of a loan is reachable by loanId (Phase 2).
UPDATE "Transaction" t SET "loanId" = r."loanId"
  FROM "Repayment" r
 WHERE r."transactionId" = t.id AND t."loanId" IS NULL;

-- Contributions: the 1:1 Contribution.transactionId, then later balance payments.
UPDATE "Transaction" t SET "contributionId" = c.id
  FROM "Contribution" c
 WHERE c."transactionId" = t.id AND t."contributionId" IS NULL;
UPDATE "Transaction" t SET "contributionId" = t."balanceContributionId"
 WHERE t."balanceContributionId" IS NOT NULL AND t."contributionId" IS NULL;

-- Auction payouts: the 1:1 Auction.transactionId.
UPDATE "Transaction" t SET "auctionId" = a.id
  FROM "Auction" a
 WHERE a."transactionId" = t.id AND t."auctionId" IS NULL;

-- Document charges: the "linked" rule of lib/documentChargeMatch.ts (no name fallback), kept to
-- unambiguous pairs only. A candidate is a DOCUMENT_CHARGE entry of the loan's owner with
-- amount = loan.documentCharge (to 0.005), the same date as the loan's disbursement entry
-- (exact), to_partner_id = the disbursement's from_partner_id, and createdAt 0..10 s after the
-- disbursement's createdAt (DOCUMENT_CHARGE_LINK_WINDOW_MS). A pair is linked only when the loan
-- has exactly one candidate and that entry is a candidate of no other loan; everything else stays
-- NULL (the app's matcher still handles those).
WITH cand AS (
  SELECT l.id AS loan_id, e.id AS entry_id,
         count(*) OVER (PARTITION BY l.id) AS per_loan,
         count(*) OVER (PARTITION BY e.id) AS per_entry
    FROM "Loan" l
    JOIN "Transaction" d ON d.id = l."transactionId"
    JOIN "Transaction" e ON e.type = 'DOCUMENT_CHARGE'
                        AND e."createdById" = l."createdById"
                        AND e.to_partner_id = d.from_partner_id
                        AND e.date = d.date
                        AND abs(e.amount - l."documentCharge") < 0.005
                        AND e."createdAt" >= d."createdAt"
                        AND e."createdAt" <= d."createdAt" + interval '10 seconds'
   WHERE l."documentCharge" > 0
     AND d.from_partner_id IS NOT NULL
)
UPDATE "Transaction" t SET "loanId" = cand.loan_id
  FROM cand
 WHERE t.id = cand.entry_id AND cand.per_loan = 1 AND cand.per_entry = 1 AND t."loanId" IS NULL;

SELECT set_config('audit.source', '', false),
       set_config('audit.action', '', false),
       set_config('audit.reason', '', false);
