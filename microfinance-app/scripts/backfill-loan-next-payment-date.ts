/**
 * Recalculate the stored next payment date, overdue amount and missed payments of Reducing
 * Balance loans, which were saved wrongly.
 *
 * Why: the code only handled repaymentType "Monthly" and "Weekly". Reducing Balance loans are
 * saved with repaymentType "Reducing Balance", so
 *   - their next payment date stayed on the disbursement date (due dates never moved forward), and
 *   - their overdue amount and missed payments stayed at 0 (no month was ever counted as due, and
 *     the installment is dynamic, stored as 0).
 * The code is fixed; this script corrects the rows already saved.
 *
 * Scope: Active loans whose repaymentType is neither "Monthly" nor "Weekly" (the loans the bug
 * hit). Monthly and Weekly loans were never affected. Completed and Non-Recoverable loans are left
 * alone, and so are the overdue values of restored loans (the recovery flow computes those).
 *
 * SAFETY: only the derived columns nextPaymentDate, overdueAmount and missedPayments are written,
 * using the same functions the app calls after a payment or edit. The audit trigger treats these
 * columns as noise, so no audit rows are written. Each update only applies if the stored values
 * are still the ones read, so a payment recorded meanwhile is never overwritten. Idempotent: a
 * second run finds nothing to change.
 *
 * Usage (from microfinance-app/, with DATABASE_URL set):
 *   npx ts-node --compiler-options '{"module":"CommonJS"}' scripts/backfill-loan-next-payment-date.ts          # dry run: report only
 *   npx ts-node --compiler-options '{"module":"CommonJS"}' scripts/backfill-loan-next-payment-date.ts --apply  # write the changes
 *
 * In the production container (Dokploy > app > Docker Terminal, working directory /app; the
 * image's Dockerfile copies this script and lib/ to /app/maintenance):
 *   node node_modules/jiti/lib/jiti-cli.mjs maintenance/scripts/backfill-loan-next-payment-date.ts          # dry run
 *   node node_modules/jiti/lib/jiti-cli.mjs maintenance/scripts/backfill-loan-next-payment-date.ts --apply  # write
 */
import prisma from '../lib/prisma';
import { calculateNextPaymentDate, computeOverdueFromRepayments } from '../lib/paymentSchedule';
import { topUpTermsQuery } from '../lib/loanTerms';

const APPLY = process.argv.includes('--apply');

// Dates as the app shows them (India time), e.g. 18 Nov 2026.
const day = (d: Date | null) =>
  d ? d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : 'none';
const money = (n: number) => `₹${Math.round(n * 100) / 100}`;
const time = (d: Date | null) => d?.getTime() ?? null;

async function main() {
  const loans = await prisma.loan.findMany({
    where: {
      status: 'Active',
      repaymentType: { notIn: ['Monthly', 'Weekly'] },
    },
    include: {
      repayments: { orderBy: { paidDate: 'asc' } },
      topUps: topUpTermsQuery(),
      borrower: { select: { name: true } },
    },
    orderBy: { id: 'asc' },
  });

  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${loans.length} active loan(s) with repayment type other than Monthly/Weekly\n`);

  let changed = 0;
  let skipped = 0;
  for (const loan of loans) {
    const before = { nextPaymentDate: loan.nextPaymentDate, overdueAmount: loan.overdueAmount, missedPayments: loan.missedPayments };
    const nextPaymentDate = await calculateNextPaymentDate(loan.id);
    const overdue = loan.nonRecoverableAt ? null : computeOverdueFromRepayments(loan, loan.repayments);

    const data: Record<string, unknown> = {};
    const notes: string[] = [];
    if (time(before.nextPaymentDate) !== time(nextPaymentDate)) {
      data.nextPaymentDate = nextPaymentDate;
      notes.push(`next payment ${day(before.nextPaymentDate)} -> ${day(nextPaymentDate)}`);
    }
    if (overdue && (overdue.overdueAmount !== before.overdueAmount || overdue.missedPayments !== before.missedPayments)) {
      data.overdueAmount = overdue.overdueAmount;
      data.missedPayments = overdue.missedPayments;
      notes.push(`overdue ${money(before.overdueAmount)} (${before.missedPayments} missed) -> ${money(overdue.overdueAmount)} (${overdue.missedPayments} missed)`);
    }
    if (notes.length === 0) continue;

    changed++;
    const line = `Loan #${loan.id} ${loan.borrower?.name ?? ''} (${loan.repaymentType}), disbursed ${day(loan.disbursementDate)}:\n             ${notes.join('\n             ')}`;
    if (!APPLY) {
      console.log(`  would fix  ${line}`);
      continue;
    }

    // Only if the stored values are unchanged since they were read (no payment recorded in between).
    const { count } = await prisma.loan.updateMany({
      where: { id: loan.id, status: 'Active', ...before },
      data,
    });
    if (count === 1) {
      console.log(`  fixed      ${line}`);
    } else {
      skipped++;
      changed--;
      console.log(`  skipped    Loan #${loan.id}: changed while the script ran; run the script again`);
    }
  }

  console.log(`\n${APPLY ? 'Fixed' : 'Would fix'} ${changed} loan(s)${skipped ? `, skipped ${skipped}` : ''}; ${loans.length - changed - skipped} already correct.`);
  if (!APPLY && changed > 0) console.log('Run again with --apply to write these changes.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
