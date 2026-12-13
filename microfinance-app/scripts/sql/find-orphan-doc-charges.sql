-- find-orphan-doc-charges.sql: READ-ONLY check for DOCUMENT_CHARGE ledger entries left behind by
-- deleted loans (before the 2026-12 fix, deleting a loan whose borrower had been renamed kept its
-- document-charge entry, an orphan credit that inflates the partner's balance).
--
-- It changes nothing: one SELECT inside a READ ONLY transaction that is rolled back.
--   psql "<connection>" -f scripts/sql/find-orphan-doc-charges.sql
--
-- Rule (the same one loan deletion uses, see lib/documentChargeMatch.ts): an entry belongs to a
-- loan with the same owner ("createdById"), loan."documentCharge" = entry amount, and whose
-- LOAN_DISBURSEMENT entry still exists with the same date. Partner and name are not required
-- here, so an entry is only called an orphan when no loan at all could own it.
--
-- Entries that are already reversed (lib/ledger: deletes post a reversal instead of removing the
-- entry) and the reversal rows themselves net to zero and are left out.
--
-- Output rows (kind):
--   orphan         no existing loan could own this entry: it is stale. Reversing it lowers that
--                  partner's balance by its amount.
--   check          more entries than loans for this owner, charge and date: one of them is stale,
--                  but which one needs a look (compare createdAt with the loans' disbursements).
--   partner total  per owner and partner: the sum and count of the orphan rows, and the
--                  partner's current balance (latest stored running balance) for reference.
-- Known false positive: a loan whose document charge was edited after creation (loan edit does
-- not update the ledger) has an entry with the old amount, which shows up here.

BEGIN READ ONLY;

WITH charge AS (
  SELECT d.id, d."createdById", d.date, d.amount, d.note, d.to_partner_id, d."partnerBalance", d."createdAt",
         p.name AS partner, u.email AS owner_email
    FROM "Transaction" d
    JOIN "User" u ON u.id = d."createdById"
    LEFT JOIN "Partner" p ON p.id = d.to_partner_id
   WHERE d.type = 'DOCUMENT_CHARGE'
     AND d."reversesId" IS NULL
     AND NOT EXISTS (SELECT 1 FROM "Transaction" r WHERE r."reversesId" = d.id)
),
live_loan AS ( -- loans with a charge whose disbursement entry still exists
  SELECT l."createdById", l."documentCharge", t.date
    FROM "Loan" l
    JOIN "Transaction" t ON t.id = l."transactionId"
   WHERE l."documentCharge" > 0
),
classified AS (
  SELECT c.*,
         (SELECT count(*) FROM live_loan l
           WHERE l."createdById" = c."createdById" AND abs(l."documentCharge" - c.amount) < 0.005 AND l.date = c.date) AS loans,
         count(*) OVER (PARTITION BY c."createdById", c.date, round(c.amount::numeric, 2)) AS entries
    FROM charge c
),
flagged AS (
  SELECT *,
         CASE WHEN loans = 0 THEN 'orphan' WHEN entries > loans THEN 'check' END AS kind
    FROM classified
),
partner_now AS ( -- the latest stored running balance per partner (same order as the app's recalc)
  SELECT DISTINCT ON (coalesce(to_partner_id, from_partner_id))
         coalesce(to_partner_id, from_partner_id) AS partner_id, "partnerBalance"
    FROM "Transaction"
   WHERE coalesce(to_partner_id, from_partner_id) IS NOT NULL
   ORDER BY coalesce(to_partner_id, from_partner_id), "createdAt" DESC, id DESC
)
SELECT * FROM (
  SELECT f.kind, f.owner_email, f.id, f.date, f.amount, f.note, f.partner, f."partnerBalance",
         f."createdAt",
         CASE WHEN f.kind = 'orphan' THEN 'no loan with this owner, charge and disbursement date'
              ELSE f.entries || ' entries for ' || f.loans || ' loan(s) with this charge and date' END AS detail,
         NULL::bigint AS orphans, NULL::double precision AS current_partner_balance
    FROM flagged f
   WHERE f.kind IS NOT NULL
  UNION ALL
  SELECT 'partner total', f.owner_email, NULL, NULL, sum(f.amount), NULL, f.partner, NULL, NULL,
         'sum of orphan entries credited to this partner', count(*), max(n."partnerBalance")
    FROM flagged f
    LEFT JOIN partner_now n ON n.partner_id = f.to_partner_id
   WHERE f.kind = 'orphan'
   GROUP BY f.owner_email, f.to_partner_id, f.partner
) report
ORDER BY owner_email, CASE kind WHEN 'orphan' THEN 1 WHEN 'check' THEN 2 ELSE 3 END, partner, date, id;

ROLLBACK;
