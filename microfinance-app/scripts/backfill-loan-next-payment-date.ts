/**
 * Recalculate Loan.nextPaymentDate for loans whose stored date was set wrongly.
 *
 * Why: due dates were only moved forward for repaymentType "Monthly" and "Weekly". Reducing
 * Balance loans are saved with repaymentType "Reducing Balance", so their next payment date was
 * stored as the disbursement date (or another period's date at the same offset). The code is
 * fixed; this script corrects the rows already saved.
 *
 * Scope: Active loans whose repaymentType is neither "Monthly" nor "Weekly" (the loans the bug
 * hit). Monthly and Weekly loans were never affected. Completed and Non-Recoverable loans are
 * left alone (the recovery flow keeps its own date).
 *
 * SAFETY: the only column written is the derived `nextPaymentDate`, using the same function the
 * app calls after a payment or edit (calculateNextPaymentDate). The audit trigger treats
 * nextPaymentDate as a noise column, so no audit rows are written. Each update only applies if the
 * stored date is still the one read, so a payment recorded meanwhile is never overwritten.
 * Idempotent: a second run finds nothing to change.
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
import { calculateNextPaymentDate } from '../lib/paymentSchedule';

const APPLY = process.argv.includes('--apply');

// Dates as the app shows them (India time), e.g. 18 Nov 2026.
const day = (d: Date | null) =>
  d ? d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : 'none';

async function main() {
  const loans = await prisma.loan.findMany({
    where: {
      status: 'Active',
      repaymentType: { notIn: ['Monthly', 'Weekly'] },
    },
    select: {
      id: true,
      loanType: true,
      repaymentType: true,
      disbursementDate: true,
      nextPaymentDate: true,
      borrower: { select: { name: true } },
    },
    orderBy: { id: 'asc' },
  });

  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${loans.length} active loan(s) with repayment type other than Monthly/Weekly\n`);

  let changed = 0;
  let skipped = 0;
  for (const loan of loans) {
    const next = await calculateNextPaymentDate(loan.id);
    const before = loan.nextPaymentDate;
    if ((before?.getTime() ?? null) === (next?.getTime() ?? null)) continue;

    changed++;
    const line = `Loan #${loan.id} ${loan.borrower?.name ?? ''} (${loan.repaymentType}), disbursed ${day(loan.disbursementDate)}: ${day(before)} -> ${day(next)}`;
    if (!APPLY) {
      console.log(`  would fix  ${line}`);
      continue;
    }

    // Only if the stored date is unchanged since it was read (no payment recorded in between).
    const { count } = await prisma.loan.updateMany({
      where: { id: loan.id, status: 'Active', nextPaymentDate: before },
      data: { nextPaymentDate: next },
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
