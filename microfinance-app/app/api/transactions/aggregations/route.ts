import { NextRequest, NextResponse } from "next/server";
import prisma from "../../../../lib/prisma";
import { getCurrentUserId } from "../../../../lib/auth";
import { closedLoanDate, computeAggregations } from "../../../../lib/monthlyAggregations";
import { parseEndMonth, trailingMonths } from "../../../../lib/monthWindow";
import { loanPeriodDueDate, topUpTermsQuery } from "../../../../lib/loanTerms";

const MAX_MONTHS = 24;

/** Everything needed to aggregate any window inside [start, end], read once. */
async function loadCollections(currentUserId: number, start: Date, end: Date) {
  const [loans, chitFunds] = await Promise.all([
    // Loans that have since closed still had instalments due (and paid) in past months.
    prisma.loan.findMany({
      where: {
        createdById: currentUserId,
        status: { in: ["Active", "Completed", "Non-Recoverable"] },
        disbursementDate: { lte: end },
      },
      include: { topUps: topUpTermsQuery() }, // installment in effect on each due date (lib/loanTerms)
    }),
    prisma.chitFund.findMany({
      where: {
        createdById: currentUserId,
        status: { in: ["Active", "Completed"] },
        startDate: { lte: end },
      },
      include: { members: true },
    }),
  ]);
  // A loan whose last instalment fell due before the window has nothing in it.
  const loansInWindow = loans.filter(
    (loan) => loanPeriodDueDate(loan.disbursementDate, loan.repaymentType, loan.duration || 0) >= start
  );

  const [repayments, contributions] = await Promise.all([
    prisma.repayment.findMany({
      where: { createdById: currentUserId, loanId: { in: loansInWindow.map((l) => l.id) } },
      select: { loanId: true, period: true, amount: true, paidDate: true },
    }),
    prisma.contribution.findMany({
      where: { createdById: currentUserId, chitFundId: { in: chitFunds.map((cf) => cf.id) } },
      select: { chitFundId: true, month: true, amount: true },
    }),
  ]);

  const repaymentMap = new Map<string, number>();
  const lastPaid = new Map<number, Date>();
  for (const r of repayments) {
    const k = `${r.loanId}-${r.period}`;
    repaymentMap.set(k, (repaymentMap.get(k) || 0) + r.amount);
    const last = lastPaid.get(r.loanId);
    if (!last || r.paidDate > last) lastPaid.set(r.loanId, r.paidDate);
  }
  const contributionMap = new Map<string, number>();
  for (const c of contributions) {
    const k = `${c.chitFundId}-${c.month}`;
    contributionMap.set(k, (contributionMap.get(k) || 0) + c.amount);
  }

  const allLoans = loansInWindow.map((loan) => ({
    ...loan,
    closedOn: closedLoanDate(loan, lastPaid.get(loan.id) ?? null),
  }));
  return (from: Date, to: Date) =>
    computeAggregations(allLoans, chitFunds, repaymentMap, contributionMap, from, to);
}

export async function GET(request: NextRequest) {
  try {
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;

    // ── Batch mode: ?months=N[&endMonth=YYYY-MM] ───────────────────────────
    const monthsParam = searchParams.get("months");
    if (monthsParam) {
      const endMonth = parseEndMonth(searchParams.get("endMonth"));
      if (endMonth === undefined) {
        return NextResponse.json({ error: "endMonth must be a month as YYYY-MM" }, { status: 400 });
      }
      const count = Math.min(MAX_MONTHS, Math.max(1, parseInt(monthsParam, 10) || 6));
      const now = new Date();
      const windows = trailingMonths(count, endMonth, now);
      const aggregate = await loadCollections(currentUserId, windows[0].start, windows[windows.length - 1].end);

      return NextResponse.json({
        months: windows.map(({ start, end, year, isCurrent }) => ({
          label: isCurrent
            ? "This month"
            : start.toLocaleString("default", { month: "short" }) +
              (year !== now.getFullYear() ? ` '${String(year).slice(2)}` : ""),
          ...aggregate(start, end),
        })),
      });
    }

    // ── Single-window mode: ?startDate=…&endDate=… ─────────────────────────
    const startDate = new Date(searchParams.get("startDate") || "");
    const endParam = searchParams.get("endDate") || "";
    const endDate = new Date(endParam);
    // A plain date includes the whole last day, as the 6-month trend and the pending lists do.
    if (/^\d{4}-\d{2}-\d{2}$/.test(endParam)) endDate.setUTCHours(23, 59, 59, 999);

    const aggregate = await loadCollections(currentUserId, startDate, endDate);
    return NextResponse.json(aggregate(startDate, endDate));
  } catch (error) {
    console.error("Error in aggregations:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
