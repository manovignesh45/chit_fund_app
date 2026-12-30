#!/usr/bin/env bash
# tests/run-audit-suite.sh: the audit log gate (plan: ~/.claude/plans/audit-log-plan.md, Phase 4).
#
# NEVER point this at a real database. It DROPS and recreates ${AUDIT_TEST_DB:-audit_suite} on the
# throwaway PostgreSQL instance (port 55439, socket /tmp/chit-recovery-pg-socket) through
# ~/.cache/chit-fund-ui-standard/make-test-db.sh, and every suite below targets only that instance.
# It never reads microfinance-app/.env for a database.
#
# Usage:  SP=<scratch dir of the throwaway cluster> AUDIT_TEST_DB=<name> tests/run-audit-suite.sh
#
# Order matters (serial, one fresh DB):
#   1. test-audit-coverage.js           static scan, no DB
#   2. the three wiring suites           call every write action of the app (source must be 'app')
#   3. test-audit-no-db-source.js        no source='db' rows except the wiring suites' fixture setup;
#                                         runs BEFORE the suites that write without context on purpose
#   4. loan-delete-doc-charge/           integration suites (these write raw fixtures and
#      delete-reason/trigger/context/
#      list/recovery/balance/ledger      unattributed rows deliberately; test-audit-list.js's
#      (core, deletes, edits, guard,      plain-Prisma fixtures are source='db' rows; ledger-core
#       review-fixes)                     also re-runs the ledger migration's link backfill;
#                                         ledger-guard checks the append-only "Transaction" guard;
#                                         ledger-review-fixes: concurrency, drifted doc charges...)
#   5. plain (in-memory) suites
# Prints a pass/fail table and exits non-zero if any suite failed.
set -uo pipefail

APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
DUR=/home/mano/.cache/chit-fund-ui-standard
DB=${AUDIT_TEST_DB:-audit_suite}

case "$DB" in
  chit_recovery|ui_baseline|postgres|template0|template1|microfinance*|*prod*)
    echo "refusing to use database '$DB': pick a throwaway name" >&2; exit 2 ;;
esac
if [[ ! "$DB" =~ ^[a-z0-9_]+$ ]]; then echo "invalid database name '$DB'" >&2; exit 2; fi
: "${SP:?export SP=<scratch dir of the throwaway cluster> (used by $DUR/env.sh)}"
export SP

# shellcheck source=/dev/null
source "$DUR/env.sh"
export AUDIT_TEST_DB="$DB"
# Belt and braces: anything that falls back to DATABASE_URL gets the suite DB, and mail and
# schedulers are pinned to inert values (Prisma's .env loader fills in anything left unset).
export DATABASE_URL="$(db_url "$DB")"
export TEST_DATABASE_URL="$DATABASE_URL"
export SMTP_HOST=127.0.0.1 SMTP_PORT=9 SMTP_SECURE=false SMTP_USER=x SMTP_PASS=x \
  SMTP_FROM=test@example.invalid SMTP_FROM_NAME=test DEFAULT_EMAIL_RECIPIENTS=test@example.invalid \
  AUTO_MONTHLY_EMAIL_ENABLED=false AUTO_WEEKLY_EMAIL_ENABLED=false EMAIL_RECOVERY_ENABLED=false \
  AUTO_MONTHLY_DB_BACKUP_ENABLED=false START_BACKUP_DB=false NEXT_TELEMETRY_DISABLED=1

LOG_DIR=${AUDIT_SUITE_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/audit-suite.XXXXXX")}
mkdir -p "$LOG_DIR"

echo "== fresh throwaway DB: $DB"
if ! "$DUR/make-test-db.sh" "$DB" > "$LOG_DIR/make-test-db.log" 2>&1; then
  cat "$LOG_DIR/make-test-db.log" >&2
  echo "could not create the throwaway DB" >&2
  exit 2
fi

SUITES=(
  "test-audit-coverage.js"
  "test-audit-wiring-loans.js --integration"
  "test-audit-wiring-chits.js --integration"
  "test-audit-wiring-admin.js --integration"
  "test-audit-no-db-source.js --integration"
  "test-account-links.js --integration"
  "test-login-security.js --integration"
  "test-two-step.js --integration"
  "test-loan-delete-doc-charge.js --integration"
  "test-audit-delete-reason.js --integration"
  "test-audit-triggers.js --integration"
  "test-audit-context.js --integration"
  "test-audit-list.js --integration"
  "test-loan-recovery.js --integration"
  "test-contribution-balance.js --integration"
  "test-ledger-core.js --integration"
  "test-ledger-deletes.js --integration"
  "test-ledger-edits.js --integration"
  "test-ledger-guard.js --integration"
  "test-ledger-review-fixes.js --integration"
  "test-loan-terms.js"
  "test-manual-transactions.js"
  "test-member-dues.js"
  "test-calendar-pending.js"
)

declare -a RESULTS
failed=0
cd "$APP_DIR" || exit 2
for suite in "${SUITES[@]}"; do
  name=${suite%% *}
  log="$LOG_DIR/${name%.js}.log"
  start=$(date +%s)
  # shellcheck disable=SC2086
  if node tests/$suite > "$log" 2>&1; then status=PASS; else status=FAIL; failed=$((failed + 1)); fi
  secs=$(( $(date +%s) - start ))
  counts=$(grep -E '^# (pass|fail) ' "$log" | awk '{printf "%s%s=%s", (NR>1?" ":""), $2, $3}')
  RESULTS+=("$(printf '%-4s  %-46s %4ss  %s' "$status" "$suite" "$secs" "$counts")")
  echo "${RESULTS[-1]}"
  if [[ $status == FAIL ]]; then
    grep -E '^not ok|^\s+(\+|-) |Error' "$log" | head -20 | sed 's/^/      /'
  fi
done

echo
echo "== audit suite on $DB (logs: $LOG_DIR)"
printf '%s\n' "${RESULTS[@]}"
if (( failed )); then echo "== $failed suite(s) FAILED"; exit 1; fi
echo "== all ${#SUITES[@]} suites passed"
