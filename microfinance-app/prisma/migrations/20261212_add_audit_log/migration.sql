-- Audit log (plan: ~/.claude/plans/audit-log-plan.md, Phase 0).
-- 1. "AuditLog" table + indexes: exactly what Prisma generates for model AuditLog (no drift).
-- 2. audit_row_change() row trigger and audit_table_truncate() statement trigger on every audited
--    table; context comes from transaction-local audit.* settings that the app sets; writes
--    without context are logged with source='db'. Both are SECURITY DEFINER, so a role that may
--    write business tables but has no INSERT on "AuditLog" still gets its changes logged.
-- 3. Append-only guard on "AuditLog" (UPDATE / DELETE / TRUNCATE raise).
-- 4. Baseline SNAPSHOT row for every existing audited record.

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" BIGSERIAL NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "txId" BIGINT NOT NULL,
    "requestId" TEXT,
    "source" TEXT NOT NULL,
    "action" TEXT,
    "reason" TEXT,
    "actorUserId" INTEGER,
    "actorName" TEXT,
    "actorPartnerId" INTEGER,
    "dataOwnerId" INTEGER,
    "ip" TEXT,
    "userAgent" TEXT,
    "dbUser" TEXT,
    "tableName" TEXT NOT NULL,
    "recordId" INTEGER,
    "operation" TEXT NOT NULL,
    "oldData" JSONB,
    "newData" JSONB,
    "changedFields" TEXT[],

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuditLog_dataOwnerId_occurredAt_idx" ON "AuditLog"("dataOwnerId", "occurredAt" DESC);

-- CreateIndex
CREATE INDEX "AuditLog_tableName_recordId_occurredAt_idx" ON "AuditLog"("tableName", "recordId", "occurredAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorUserId_occurredAt_idx" ON "AuditLog"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "AuditLog_txId_idx" ON "AuditLog"("txId");

-- CreateIndex
CREATE INDEX "AuditLog_action_idx" ON "AuditLog"("action");


-- ---------------------------------------------------------------------------------------------
-- Audit triggers. Everything below is invisible to Prisma (functions and triggers are not part
-- of the data model), so it causes no schema drift.
--
-- Context contract: the app sets these with set_config(name, value, true) (transaction-local)
-- before its writes. All are optional; '' counts as unset, because after a transaction that set
-- one locally ends, the session keeps the placeholder as '' rather than NULL.
--   audit.request_id, audit.source ('app' | 'system'; unset -> 'db'), audit.action, audit.reason,
--   audit.actor_id (int), audit.actor_name, audit.partner_id (int), audit.owner_id (int),
--   audit.ip, audit.user_agent
-- Rule: the trigger must never make a business write fail. Malformed ints become NULL.
-- ---------------------------------------------------------------------------------------------

-- Lenient text -> integer: NULL for NULL, '', non-numeric or out-of-range input. Never raises.
CREATE OR REPLACE FUNCTION audit_to_int(v text) RETURNS integer
LANGUAGE plpgsql IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  v := btrim(v);
  IF v ~ '^-?[0-9]{1,10}$' THEN
    IF v::bigint BETWEEN -2147483648 AND 2147483647 THEN
      RETURN v::integer;
    END IF;
  END IF;
  RETURN NULL;
END
$$;

-- Appends one "AuditLog" row: the given change plus the audit.* context of the transaction.
-- Shared by the two trigger functions below and called only by them (it then runs with their
-- definer rights). SECURITY INVOKER itself and not executable by PUBLIC, so it grants nothing.
CREATE OR REPLACE FUNCTION audit_write(
  p_table text, p_record integer, p_op text, p_old jsonb, p_new jsonb, p_changed text[], p_owner integer
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  src     text := nullif(current_setting('audit.source', true), '');
  db_user text;
BEGIN
  -- Writes without app context (psql, scripts): record who/what connected. session_user, not
  -- current_user: inside the SECURITY DEFINER trigger current_user is the function owner.
  IF src IS NULL THEN
    db_user := session_user::text || ' / '
            || coalesce(nullif(current_setting('application_name', true), ''), '?')
            || coalesce(' @ ' || host(inet_client_addr()), '');
  END IF;

  INSERT INTO "AuditLog" (
    "txId", "requestId", "source", "action", "reason",
    "actorUserId", "actorName", "actorPartnerId", "dataOwnerId",
    "ip", "userAgent", "dbUser",
    "tableName", "recordId", "operation", "oldData", "newData", "changedFields")
  VALUES (
    txid_current(),
    nullif(current_setting('audit.request_id', true), ''),
    coalesce(src, 'db'),
    nullif(current_setting('audit.action', true), ''),
    nullif(current_setting('audit.reason', true), ''),
    audit_to_int(current_setting('audit.actor_id', true)),
    nullif(current_setting('audit.actor_name', true), ''),
    audit_to_int(current_setting('audit.partner_id', true)),
    p_owner,
    nullif(current_setting('audit.ip', true), ''),
    nullif(current_setting('audit.user_agent', true), ''),
    db_user,
    p_table, p_record, p_op, p_old, p_new, coalesce(p_changed, '{}'));
END
$$;
REVOKE ALL ON FUNCTION audit_write(text, integer, text, jsonb, jsonb, text[], integer) FROM PUBLIC;

-- AFTER INSERT/UPDATE/DELETE row trigger. Trigger arguments (TG_ARGV) name the table's derived
-- "noise" columns: an UPDATE that changes only those (and/or "updatedAt") writes no audit row.
-- Noise columns are still stored inside oldData/newData when a real field changes alongside.
-- SECURITY DEFINER (runs as the owner of the tables): the writing role needs no rights on
-- "AuditLog" or on the parent tables read for the owner fallback.
CREATE OR REPLACE FUNCTION audit_row_change() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  o       jsonb;
  n       jsonb;
  r       jsonb;
  changed text[] := '{}';
  v_owner integer := audit_to_int(current_setting('audit.owner_id', true));
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN o := to_jsonb(OLD); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN n := to_jsonb(NEW); END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(array_agg(k ORDER BY k), '{}') INTO changed
      FROM jsonb_object_keys(n) AS k
     WHERE (n -> k) IS DISTINCT FROM (o -> k)
       AND k <> 'updatedAt'
       AND NOT (k = ANY (coalesce(TG_ARGV, '{}'::text[])));
    IF cardinality(changed) = 0 THEN
      RETURN NULL;                                   -- only noise changed: log nothing
    END IF;
  END IF;

  -- Never store password hashes. Done after the diff so a password change still shows up
  -- in changedFields.
  IF TG_TABLE_NAME = 'User' THEN
    IF o IS NOT NULL THEN o := o || '{"password": "[redacted]"}'; END IF;
    IF n IS NOT NULL THEN n := n || '{"password": "[redacted]"}'; END IF;
  END IF;

  r := coalesce(n, o);

  -- Data owner (org scoping): app context first, then the row itself, then its parent.
  IF v_owner IS NULL THEN
    v_owner := audit_to_int(r ->> 'createdById');
  END IF;
  IF v_owner IS NULL THEN
    IF r ? 'chitFundId' THEN
      SELECT "createdById" INTO v_owner FROM "ChitFund" WHERE id = audit_to_int(r ->> 'chitFundId');
    ELSIF r ? 'loanId' THEN
      SELECT "createdById" INTO v_owner FROM "Loan" WHERE id = audit_to_int(r ->> 'loanId');
    ELSIF TG_TABLE_NAME = 'User' THEN
      v_owner := coalesce(audit_to_int(r ->> 'dataOwnerId'), audit_to_int(r ->> 'id'));
    END IF;
  END IF;

  PERFORM audit_write(TG_TABLE_NAME, audit_to_int(r ->> 'id'), TG_OP, o, n, changed, v_owner);
  RETURN NULL;                                       -- AFTER trigger: return value ignored
END
$$;

-- AFTER TRUNCATE statement trigger: one row per truncated table (operation 'TRUNCATE', no record,
-- no data; dataOwnerId only from the app context, as there is no row to read it from).
-- TRUNCATE ... CASCADE fires it for every table it empties.
CREATE OR REPLACE FUNCTION audit_table_truncate() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM audit_write(TG_TABLE_NAME, NULL, 'TRUNCATE', NULL, NULL, '{}',
                      audit_to_int(current_setting('audit.owner_id', true)));
  RETURN NULL;
END
$$;

-- Audited tables. Arguments = noise columns ignored on UPDATE (besides "updatedAt").
CREATE TRIGGER audit_transaction AFTER INSERT OR UPDATE OR DELETE ON "Transaction"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('partnerBalance', 'totalBalance');
CREATE TRIGGER audit_loan AFTER INSERT OR UPDATE OR DELETE ON "Loan"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('currentMonth', 'overdueAmount', 'missedPayments', 'nextPaymentDate');
CREATE TRIGGER audit_chit_fund AFTER INSERT OR UPDATE OR DELETE ON "ChitFund"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('currentMonth');
CREATE TRIGGER audit_repayment AFTER INSERT OR UPDATE OR DELETE ON "Repayment"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_contribution AFTER INSERT OR UPDATE OR DELETE ON "Contribution"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_auction AFTER INSERT OR UPDATE OR DELETE ON "Auction"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_member AFTER INSERT OR UPDATE OR DELETE ON "Member"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_global_member AFTER INSERT OR UPDATE OR DELETE ON "GlobalMember"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_auction_booking AFTER INSERT OR UPDATE OR DELETE ON "AuctionBooking"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_chit_fund_fixed_amount AFTER INSERT OR UPDATE OR DELETE ON "ChitFundFixedAmount"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_chit_fund_template AFTER INSERT OR UPDATE OR DELETE ON "ChitFundTemplate"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_payment_schedule AFTER INSERT OR UPDATE OR DELETE ON "PaymentSchedule"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_partner AFTER INSERT OR UPDATE OR DELETE ON "Partner"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_user AFTER INSERT OR UPDATE OR DELETE ON "User"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
-- Already an append-only log of its own: inserts only.
CREATE TRIGGER audit_loan_recovery_event AFTER INSERT ON "LoanRecoveryEvent"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
-- Not audited (operational, not money): Notification, Message, MessageReadState, EmailLog.

-- TRUNCATE on any audited table (LoanRecoveryEvent included) is logged once per table.
CREATE TRIGGER audit_transaction_truncate AFTER TRUNCATE ON "Transaction"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_loan_truncate AFTER TRUNCATE ON "Loan"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_chit_fund_truncate AFTER TRUNCATE ON "ChitFund"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_repayment_truncate AFTER TRUNCATE ON "Repayment"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_contribution_truncate AFTER TRUNCATE ON "Contribution"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_auction_truncate AFTER TRUNCATE ON "Auction"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_member_truncate AFTER TRUNCATE ON "Member"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_global_member_truncate AFTER TRUNCATE ON "GlobalMember"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_auction_booking_truncate AFTER TRUNCATE ON "AuctionBooking"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_chit_fund_fixed_amount_truncate AFTER TRUNCATE ON "ChitFundFixedAmount"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_chit_fund_template_truncate AFTER TRUNCATE ON "ChitFundTemplate"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_payment_schedule_truncate AFTER TRUNCATE ON "PaymentSchedule"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_partner_truncate AFTER TRUNCATE ON "Partner"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_user_truncate AFTER TRUNCATE ON "User"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();
CREATE TRIGGER audit_loan_recovery_event_truncate AFTER TRUNCATE ON "LoanRecoveryEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_table_truncate();

-- Append-only guard on the log itself.
CREATE OR REPLACE FUNCTION audit_log_block_mutation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP
    USING HINT = 'Audit entries can never be changed or removed.';
END
$$;

CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION audit_log_block_mutation();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_block_mutation();

-- ---------------------------------------------------------------------------------------------
-- Baseline: one SNAPSHOT row per existing record of every audited table, so history has a
-- starting point at go-live. dataOwnerId follows the same fallback as the trigger
-- (row createdById, else the parent chit fund / loan owner; User: its org owner, else itself).
-- ---------------------------------------------------------------------------------------------
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Transaction', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Transaction" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Loan', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Loan" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'ChitFund', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "ChitFund" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', coalesce(t."createdById", l."createdById"), 'Repayment', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Repayment" t LEFT JOIN "Loan" l ON l.id = t."loanId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', coalesce(t."createdById", c."createdById"), 'Contribution', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Contribution" t LEFT JOIN "ChitFund" c ON c.id = t."chitFundId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', c."createdById", 'Auction', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Auction" t LEFT JOIN "ChitFund" c ON c.id = t."chitFundId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', c."createdById", 'Member', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Member" t LEFT JOIN "ChitFund" c ON c.id = t."chitFundId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'GlobalMember', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "GlobalMember" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', c."createdById", 'AuctionBooking', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "AuctionBooking" t LEFT JOIN "ChitFund" c ON c.id = t."chitFundId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', c."createdById", 'ChitFundFixedAmount', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "ChitFundFixedAmount" t LEFT JOIN "ChitFund" c ON c.id = t."chitFundId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'ChitFundTemplate', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "ChitFundTemplate" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', l."createdById", 'PaymentSchedule', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "PaymentSchedule" t LEFT JOIN "Loan" l ON l.id = t."loanId" ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', t."createdById", 'Partner', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "Partner" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', coalesce(t."dataOwnerId", t.id), 'User', t.id, 'SNAPSHOT',
       to_jsonb(t) || '{"password": "[redacted]"}', '{}'
  FROM "User" t ORDER BY t.id;
INSERT INTO "AuditLog" ("txId", "source", "action", "dataOwnerId", "tableName", "recordId", "operation", "newData", "changedFields")
SELECT txid_current(), 'system', 'audit.baseline', l."createdById", 'LoanRecoveryEvent', t.id, 'SNAPSHOT', to_jsonb(t), '{}'
  FROM "LoanRecoveryEvent" t LEFT JOIN "Loan" l ON l.id = t."loanId" ORDER BY t.id;
