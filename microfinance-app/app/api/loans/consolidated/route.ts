import { NextRequest, NextResponse } from "next/server";
import prisma from "../../../../lib/prisma";
import { getCurrentUserId, getActorUserId, getLinkedPartnerId } from "../../../../lib/auth";
import {
  generatePaymentSchedule,
  calculateNextPaymentDate,
  updateOverdueAmountFromRepayments,
  computeNextPaymentDate,
  computeOverdueFromRepayments,
} from "../../../../lib/paymentSchedule";
import { TRANSACTION_TYPES_CONFIG } from "../../../../config/config";
import { appendEntry, lockPartnerBalances } from "../../../../lib/ledger";
import { resolveEnteredBy, reverseRecordEntries, toPublicLedgerError } from "../../../../lib/ledger/deletes";
import { autoUpdateCurrentMonths, invalidateCurrentMonths } from "../../../../lib/timeUtils";
import { notifyOtherAdmins, getActorName } from "../../../../lib/notifications";
import { computeLoanDuePeriods, getLoanDueDate } from "../../../../lib/duesTracker";
import { calculateLoanProfit } from "../../../../lib/financialUtils";
import { NON_RECOVERABLE, RecoveryError } from "../../../../lib/loanRecovery";
import { PublicError, errorResponse, staleRecordError } from "../../../../lib/apiError";
import { parseListParams, type SortTarget } from "../../../../lib/list/server";
import { buildMeta, MAX_PAGE_SIZE } from "../../../../lib/list/types";
import { formatMoney } from "../../../../lib/format";
import { auditContext } from "../../../../lib/audit/context";
import { requireDeleteReason, requireEditReason } from "../../../../lib/audit/reason";
import { recordEvent, setAuditContext, withAudit } from "../../../../lib/audit/withAudit";
import { correctLoanLedger, findUnlinkedDocumentCharge, postLoanTopUp, sameMoney, utcDay, type LoanMoneyChanges } from "../../../../lib/ledger/edits";
import {
  TopUpError,
  loanKind,
  planTopUp,
  reducingRemainingByReplay,
  remainingAfterAmountCorrection,
  round2,
  weeklyRemainingFromPayments,
} from "../../../../lib/loanTopUp";
import { businessDay, termsForPeriod, termsForRepayment, topUpTermsQuery } from "../../../../lib/loanTerms";

/**
 * A partner login records money only as its own partner: the active partner (x-active-partner)
 * must be the partner linked to the login (as lib/loanRecoveryService enforces for receipts). An
 * admin login may act for any of the owner's partners. Returns the 403 response, or null.
 */
async function refuseOtherPartner(request: NextRequest, partnerId: number): Promise<NextResponse | null> {
  const linkedPartnerId = await getLinkedPartnerId(request);
  if (linkedPartnerId && linkedPartnerId !== partnerId) {
    return NextResponse.json({ error: "Record this under your own partner: switch the active partner to yours." }, { status: 403 });
  }
  return null;
}

/** ₹30,000 for whole rupees, ₹30,000.50 when there are paise. */
function noteMoney(value: number): string {
  return formatMoney(value, { decimals: Number.isInteger(value) ? 0 : 2 });
}

// List contract (lib/list/server.ts): public sort keys -> Prisma orderBy, never a raw column.
const LOAN_SORTS: Record<string, SortTarget> = {
  borrower: (order) => ({ borrower: { name: order } }),
  amount: "amount",
  disbursementDate: "disbursementDate",
  remainingAmount: "remainingAmount",
  overdueAmount: "overdueAmount",
  nextPaymentDate: (order) => ({ nextPaymentDate: { sort: order, nulls: "last" } }),
  status: "status",
  createdAt: "createdAt",
};
const LOAN_SEARCH = ["borrower.name", "borrower.contact"] as const;
const REPAYMENT_SORTS: Record<string, SortTarget> = {
  period: "period",
  paidDate: "paidDate",
  amount: "amount",
  paymentType: "paymentType",
  createdAt: "createdAt",
};
const REPAYMENT_SEARCH = ["notes"] as const;

/**
 * Check if all periods of a loan have been completed (paid)
 * @param loanId The ID of the loan to check
 * @returns Promise<boolean> True if all periods are completed
 */
async function areAllPeriodsCompleted(loanId: number, duration: number): Promise<boolean> {
  try {
    // Get the loan details
    // const loan = await prisma.loan.findUnique({
    //   where: { id: loanId },
    //   select: { duration: true }
    // });

    // if (!loan) {
    //   return false;
    // }

    // Get all repayments for this loan (excluding interest-only payments)
    const repayments = await prisma.repayment.findMany({
      where: {
        loanId,
        paymentType: { not: 'interestOnly' }
      },
      select: { period: true }
    });

    // Get unique periods that have been paid
    const paidPeriods = new Set(repayments.map(r => r.period));

    // Check if all periods from 1 to duration have been paid
    for (let period = 1; period <= duration; period++) {
      if (!paidPeriods.has(period)) {
        return false; // Found an unpaid period
      }
    }

    return true; // All periods have been paid
  } catch (error) {
    console.error('Error checking if all periods are completed:', error);
    return false;
  }
}

// Use ISR with a 5-minute revalidation period
export const revalidate = 300; // 5 minutes

// Use type assertion to handle TypeScript type checking
const prismaAny = prisma as any;

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get("action") || "list";
    const id = searchParams.get("id")
      ? parseInt(searchParams.get("id")!)
      : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }

    // Auto-update current month for all active chit funds and loans
    await autoUpdateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case "list":
        return await getLoansList(request, currentUserId);
      case "summary":
        return await getLoansSummary(currentUserId);
      case "detail":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await getLoanDetail(request, id, currentUserId);
      case "repayments":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await getRepayments(request, id, currentUserId);
      case "payment-schedules":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await getPaymentSchedules(request, id, currentUserId);
      case "export":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await exportLoan(request, id, currentUserId);
      case "export-all":
        return await exportAllLoans(request, currentUserId);
      case "export-selected":
        const idsParam = searchParams.get("ids");
        if (!idsParam) {
          return NextResponse.json(
            { error: "Loan IDs are required" },
            { status: 400 }
          );
        }
        const loanIds = idsParam.split(",").map((id) => parseInt(id));
        return await exportSelectedLoans(request, loanIds, currentUserId);
      default:
        return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
  } catch (error) {
    console.error("Error in loans API:", error);
    return NextResponse.json(
      { error: "An error occurred while processing your request" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get("action") || "create";
    const id = searchParams.get("id")
      ? parseInt(searchParams.get("id")!)
      : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }
    // A write can change which period a loan or chit fund is in.
    if (action !== "update-overdue") invalidateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case "create":
        return await createLoan(request, currentUserId);
      case "add-repayment":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await addRepayment(request, id, currentUserId);
      case "topup":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await topUpLoan(request, id, currentUserId);
      case "update-overdue":
        if (id) {
          return await updateOverdue(request, id, currentUserId);
        } else {
          return await updateAllOverdue(request, currentUserId);
        }
      default:
        return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
  } catch (error) {
    console.error("Error in loans API:", error);
    return NextResponse.json(
      { error: "An error occurred while processing your request" },
      { status: 500 }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get("action") || "update";
    const id = searchParams.get("id")
      ? parseInt(searchParams.get("id")!)
      : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }
    // A write can change which period a loan or chit fund is in.
    invalidateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case "update":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await updateLoan(request, id, currentUserId);
      default:
        return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
  } catch (error) {
    console.error("Error in loans API:", error);
    return NextResponse.json(
      { error: "An error occurred while processing your request" },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get("action") || "delete";
    const id = searchParams.get("id")
      ? parseInt(searchParams.get("id")!)
      : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }
    // A write can change which period a loan or chit fund is in.
    invalidateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case "delete":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await deleteLoan(request, id, currentUserId);
      case "delete-repayment":
        if (!id) {
          return NextResponse.json(
            { error: "Loan ID is required" },
            { status: 400 }
          );
        }
        return await deleteRepayment(request, id, currentUserId);
      default:
        return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
  } catch (error) {
    console.error("Error in loans API:", error);
    return NextResponse.json(
      { error: "An error occurred while processing your request" },
      { status: 500 }
    );
  }
}

// Handler for the loans page's key figures (action=summary): counts and totals over the
// user's loans from database aggregates (no rows are loaded).
async function getLoansSummary(currentUserId: number) {
  try {
    const owned = { createdById: currentUserId };
    const active = { ...owned, status: "Active" };
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const weekEnd = new Date(startOfToday);
    weekEnd.setDate(weekEnd.getDate() + 7);
    const [activeTotals, overdueTotals, dueThisWeek, completed, nonRecoverable] = await Promise.all([
      prismaAny.loan.aggregate({ where: active, _count: { _all: true }, _sum: { amount: true, remainingAmount: true } }),
      prismaAny.loan.aggregate({ where: { ...active, overdueAmount: { gt: 0 } }, _count: { _all: true }, _sum: { overdueAmount: true } }),
      prismaAny.loan.count({ where: { ...active, nextPaymentDate: { gte: startOfToday, lt: weekEnd } } }),
      prismaAny.loan.count({ where: { ...owned, status: "Completed" } }),
      prismaAny.loan.count({ where: { ...owned, status: NON_RECOVERABLE } }),
    ]);
    return NextResponse.json({
      active: activeTotals._count._all,
      activeAmount: activeTotals._sum.amount || 0,
      outstanding: activeTotals._sum.remainingAmount || 0,
      overdueAmount: overdueTotals._sum.overdueAmount || 0,
      overdueCount: overdueTotals._count._all,
      dueThisWeek,
      completed,
      nonRecoverable,
    });
  } catch (error) {
    console.error("Error fetching loans summary:", error);
    return NextResponse.json({ error: "Failed to fetch loans summary" }, { status: 500 });
  }
}

// Handler for getting loans list
async function getLoansList(request: NextRequest, currentUserId: number) {
  try {
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1");
    const pageSize = Math.min(parseInt(searchParams.get("pageSize") || "10"), MAX_PAGE_SIZE);
    const status = searchParams.get("status") || null;
    // Optional list-contract params (q, sort, order). Absent: today's query exactly.
    const list = parseListParams(searchParams, { sortable: LOAN_SORTS, searchable: LOAN_SEARCH });

    // Validate pagination parameters
    const validPage = page > 0 ? page : 1;
    const validPageSize = pageSize > 0 ? pageSize : 10;

    // Calculate skip value for pagination
    const skip = (validPage - 1) * validPageSize;

    // Build where clause for filtering
    const where: any = {
      // Only show loans created by the current user
      createdById: currentUserId,
    };

    if (status) {
      where.status = status;
    }
    // Optional named filters (list contract): loan type, and loans with an overdue balance.
    const type = searchParams.get("type");
    if (type) {
      where.loanType = type;
    }
    if (searchParams.get("overdue") === "1") {
      where.overdueAmount = { gt: 0 };
    }
    // One borrower's loans (the transactions page's advanced filter), instead of loading every loan.
    const borrowerId = parseInt(searchParams.get("borrowerId") || "", 10);
    if (borrowerId > 0) {
      where.borrowerId = borrowerId;
    }
    if (list.searchWhere) {
      Object.assign(where, list.searchWhere);
    }

    // Get total count for pagination with filter
    const totalCount = await prismaAny.loan.count({
      where,
    });

    // Get paginated loans with filter
    const loans = await prismaAny.loan.findMany({
      where,
      include: {
        _count: {
          select: { repayments: true },
        },
        borrower: true,
      },
      orderBy: list.orderBy ?? { createdAt: "desc" },
      skip,
      take: validPageSize,
    });

    const recoveryTotals = status === NON_RECOVERABLE ? await prisma.loan.aggregate({
      where, _sum: { remainingAmount: true, recoveryInterestOutstanding: true, recoveryAmount: true },
    }) : null;
    return NextResponse.json({
      recoverySummary: recoveryTotals ? { principal: recoveryTotals._sum.remainingAmount || 0, interest: recoveryTotals._sum.recoveryInterestOutstanding || 0, recovered: recoveryTotals._sum.recoveryAmount || 0 } : null,
      loans,
      totalCount,
      page: validPage,
      pageSize: validPageSize,
      totalPages: Math.ceil(totalCount / validPageSize),
      // List metadata, added alongside the keys above (existing callers keep reading them).
      // The rows are not repeated under `items` (it would double the response); the client
      // reads them through `itemsKey: 'loans'`.
      meta: buildMeta({ page: validPage, pageSize: validPageSize, totalCount, sort: list.sort, order: list.order, q: list.q }),
    });
  } catch (error) {
    console.error("Error fetching loans:", error);
    return NextResponse.json(
      { error: "Failed to fetch loans" },
      { status: 500 }
    );
  }
}

// Handler for getting a single loan
async function getLoanDetail(
  request: NextRequest,
  id: number,
  currentUserId: number
) {
  try {
    // Check if the loan exists
    const loan = await prismaAny.loan.findUnique({
      where: { id },
      include: {
        borrower: true,
        repayments: { select: { amount: true, paymentType: true, paidDate: true, period: true, principalComponent: true, interestComponent: true } },
        // Money given later (decision D3), newest last; the loan amount already includes them. With
        // the terms before / after each one, so profit prices every payment on its date (lib/loanTerms).
        topUps: {
          select: { ...topUpTermsQuery().select, note: true, createdAt: true, transactionId: true, partner: { select: { id: true, name: true } } },
          orderBy: topUpTermsQuery().orderBy,
        },
        _count: {
          select: { repayments: true },
        },
      },
    });

    if (!loan) {
      return NextResponse.json({ error: "Loan not found" }, { status: 404 });
    }

    // Check if the current user is the owner
    if (loan.createdById !== currentUserId) {
      return NextResponse.json(
        { error: "You do not have permission to view this loan" },
        { status: 403 }
      );
    }

    return NextResponse.json({ ...loan, totalProfit: calculateLoanProfit(loan, loan.repayments) });
  } catch (error) {
    console.error("Error fetching loan:", error);
    return NextResponse.json(
      { error: "Failed to fetch loan" },
      { status: 500 }
    );
  }
}

// Handler for getting repayments of a loan
async function getRepayments(
  request: NextRequest,
  id: number,
  currentUserId: number
) {
  try {
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1");
    const pageSize = Math.min(parseInt(searchParams.get("pageSize") || "10"), MAX_PAGE_SIZE);
    // Optional list-contract params (q, sort, order). Absent: today's query exactly.
    const list = parseListParams(searchParams, { sortable: REPAYMENT_SORTS, searchable: REPAYMENT_SEARCH });
    const repaymentWhere: any = { loanId: id, ...(list.searchWhere ?? {}) };

    // Validate pagination parameters
    const validPage = page > 0 ? page : 1;
    const validPageSize = pageSize > 0 ? pageSize : 10;

    // Calculate skip value for pagination
    const skip = (validPage - 1) * validPageSize;

    // Check if the loan exists and belongs to the current user
    const loan = await prismaAny.loan.findUnique({
      where: { id },
      select: { createdById: true },
    });

    if (!loan) {
      return NextResponse.json({ error: "Loan not found" }, { status: 404 });
    }

    // Check if the current user is the owner
    if (loan.createdById !== currentUserId) {
      return NextResponse.json(
        { error: "You do not have permission to view this loan" },
        { status: 403 }
      );
    }

    // Get total count for pagination
    const totalCount = await prismaAny.repayment.count({
      where: repaymentWhere,
    });

    // Get paginated repayments
    const repayments = await prismaAny.repayment.findMany({
      where: repaymentWhere,
      orderBy: list.orderBy ?? [
        { period: "desc" },
        { paidDate: "desc" }
      ],
      skip,
      take: validPageSize,
    });

    // Fetch loan details to calculate dueDate for each repayment

    const loanForDueDate = await prismaAny.loan.findUnique({ where: { id } });
    let disbursementDate, repaymentType;
    if (loanForDueDate) {
      disbursementDate = new Date(loanForDueDate.disbursementDate);
      repaymentType = loanForDueDate.repaymentType;
    }

    // Add dueDate to each repayment
    const repaymentsWithDueDate = repayments.map((repayment) => {
      let dueDate = null;
      if (disbursementDate && repayment.period) {
        dueDate = new Date(disbursementDate);
        if (repaymentType === "Monthly") {
          dueDate.setMonth(disbursementDate.getMonth() + repayment.period);
        } else if (repaymentType === "Weekly") {
          dueDate.setDate(disbursementDate.getDate() + repayment.period * 7);
        }
      }
      return { ...repayment, dueDate: dueDate ? dueDate.toISOString() : null };
    });

    // No need to sort here since we're already sorting by period in the database query

    return NextResponse.json({
      repayments: repaymentsWithDueDate,
      totalCount,
      page: validPage,
      pageSize: validPageSize,
      totalPages: Math.ceil(totalCount / validPageSize),
      // List metadata next to the existing keys; rows stay under `repayments` only (see getLoansList).
      meta: buildMeta({ page: validPage, pageSize: validPageSize, totalCount, sort: list.sort, order: list.order, q: list.q }),
    });
  } catch (error) {
    console.error("Error fetching repayments:", error);
    return NextResponse.json(
      { error: "Failed to fetch repayments" },
      { status: 500 }
    );
  }
}

// Handler for getting payment schedules of a loan
async function getPaymentSchedules(
  request: NextRequest,
  id: number,
  currentUserId: number
) {
  try {
    // Get the includeAll parameter from the query string
    const { searchParams } = new URL(request.url);
    const includeAll = searchParams.get("includeAll") === "true";

    // Check if the loan exists and belongs to the current user
    const loan = await prismaAny.loan.findUnique({
      where: { id },
      include: {
        borrower: true,
        repayments: {
          orderBy: { paidDate: "asc" },
        },
        // Each period shows the installment / interest in effect on its due date (lib/loanTerms).
        topUps: topUpTermsQuery(),
      },
    });

    if (!loan) {
      return NextResponse.json({ error: "Loan not found" }, { status: 404 });
    }

    // Check if the current user is the owner
    if (loan.createdById !== currentUserId) {
      return NextResponse.json(
        { error: "You do not have permission to view this loan" },
        { status: 403 }
      );
    }

    // Get the current date
    const today = new Date();
    today.setHours(0, 0, 0, 0); // Set to beginning of day for accurate comparisons

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    // Calculate the date one week from now
    const oneWeekFromNow = new Date(today);
    oneWeekFromNow.setDate(today.getDate() + 7);
    
    // Calculate the date three days from now (for showing upcoming payments within 3 days)
    const threeDaysFromNow = new Date(today);
    threeDaysFromNow.setDate(today.getDate() + 3);

    // Generate dynamic payment schedules
    const schedules = [];
    const disbursementDate = new Date(loan.disbursementDate);
    const repaymentType = loan.repaymentType;
    const duration = loan.duration;
    const restoredDues = loan.nonRecoverableAt && loan.status === 'Active'
      ? new Map(computeLoanDuePeriods(loan, { start: new Date(0), end: getLoanDueDate(loan.disbursementDate, loan.repaymentType, loan.duration) }).map(p => [p.period, p]))
      : null;

    // Create a map of repayments by period for quick lookup
    const repaymentsByPeriod = new Map();
    loan.repayments.forEach((repayment: any) => {
      if (repayment.period) {
        repaymentsByPeriod.set(repayment.period, repayment);
      }
    });

    // Generate schedules for each period
    for (let period = 1; period <= duration; period++) {
      // Calculate the due date for this period
      const dueDate = new Date(disbursementDate);
      if (repaymentType === "Monthly" || repaymentType === "Reducing Balance") {
        dueDate.setMonth(disbursementDate.getMonth() + period);
      } else if (repaymentType === "Weekly") {
        dueDate.setDate(disbursementDate.getDate() + period * 7);
      }

      // Log the first payment schedule due date for debugging
      if (period === 1) {
        console.log(`First payment due date: ${dueDate.toISOString()}`);
      }

      // Check if this period has been paid
      const repayment = repaymentsByPeriod.get(period);
      // The terms in effect on this period's due date (the loan's current terms when it has no top-ups).
      const { installmentAmount, interestRate } = termsForPeriod(loan, loan.topUps, period);

      const recoveryCovered = restoredDues && !restoredDues.has(period) && !repayment;
      const isPaid = !!repayment || !!recoveryCovered;
      const isInterestOnly =
        repayment && repayment.paymentType === "INTEREST_ONLY";

      // Only include schedules that are due today or earlier, due tomorrow, or overdue
      // Normalize dates for comparison by setting hours to 0
      const dueDateNormalized = new Date(dueDate);
      dueDateNormalized.setHours(0, 0, 0, 0);

      const isDueToday = dueDateNormalized.getTime() === today.getTime();
      const isDueTomorrow = dueDateNormalized.getTime() === tomorrow.getTime();

      // Calculate the grace period date (3 days after due date)
      const gracePeriodDate = new Date(dueDateNormalized);
      gracePeriodDate.setDate(gracePeriodDate.getDate() + 3);

      // Only mark as overdue if it's past the grace period (3 days after due date)
      const isOverdue =
        dueDateNormalized < today && today >= gracePeriodDate && !isPaid;

      const isUpcoming =
        dueDateNormalized <= oneWeekFromNow && dueDateNormalized > today;
        
      // Check if the due date is within 3 days from now
      const isWithinThreeDays = dueDateNormalized <= threeDaysFromNow && dueDateNormalized >= today;

      // Check if this is the next payment date (first unpaid period)
      const nextPaymentDate = loan.nextPaymentDate
        ? new Date(loan.nextPaymentDate)
        : null;
      const isNextPayment =
        !isPaid &&
        nextPaymentDate &&
        nextPaymentDate.toDateString() === dueDate.toDateString();

      // ALWAYS include the first payment if it's not paid yet
      const isFirstUnpaidPayment = period === 1 && !isPaid;

      // For Record Payment page (includeAll=true): Show all unpaid schedules
      // For Loan Details page (includeAll=false): Show all past schedules (including overdue) and upcoming 1 schedule if within 3 days
      let shouldInclude;
      
      if (includeAll) {
        // For Record Payment page - show all unpaid schedules
        shouldInclude = !isPaid;
      } else {
        // For Loan Details page - show all past schedules (including overdue), all paid schedules
        // (even if due date is in the future, e.g. early loan closure), and upcoming 1 schedule if within 3 days
        const isPast = dueDateNormalized <= today;
        shouldInclude = isPast || isPaid || (isNextPayment && isWithinThreeDays);
      }

      if (loan.status === NON_RECOVERABLE) shouldInclude = !includeAll && isPaid;

      if (shouldInclude) {
        schedules.push({
          id: period, // Use the period as the ID
          period,
          dueDate,
          amount: restoredDues?.get(period)?.outstanding ?? installmentAmount,
          interestAmount:
            loan.loanType === "Reducing Balance"
              ? (loan.remainingAmount * (loan.interestPercentage || 0)) /
                100 /
                12
              : interestRate,
          status: recoveryCovered ? 'Recovery Credit' : isPaid
            ? isInterestOnly
              ? "Interest Only"
              : "Paid"
            : isOverdue
            ? "Overdue"
            : "Pending",
          isPaid,
          isInterestOnly,
          isDueToday,
          isDueTomorrow,
          isOverdue,
          isUpcoming,
          isNextPayment,
          paidDate: repayment ? repayment.paidDate : null,
          paidAmount: repayment ? repayment.amount : null,
        });

        // Log if this is the next payment being included because it's within 3 days
        if (isNextPayment && isWithinThreeDays) {
          console.log(
            `Including upcoming payment date: ${dueDate.toISOString()} for period ${period} (within 3 days)`
          );
        }
      }
    }

    // Sort schedules by due date in descending order (newest first)
    schedules.sort(
      (a: any, b: any) =>
        new Date(b.dueDate).getTime() - new Date(a.dueDate).getTime()
    );

    // If includeAll is true, return the array directly (for the Record Payment page)
    // Otherwise, return an object with schedules property (for the Loan Details page)
    if (includeAll) {
      return NextResponse.json(schedules);
    } else {
      return NextResponse.json({
        schedules,
        totalCount: schedules.length,
        page: 1,
        pageSize: schedules.length,
        totalPages: 1,
      });
    }
  } catch (error) {
    console.error("Error fetching payment schedules:", error);
    return NextResponse.json(
      { error: "Failed to fetch payment schedules" },
      { status: 500 }
    );
  }
}

/** Audit log event for a loans export: what was exported (scope, count, loan ids), never the row data. Never throws. */
async function recordLoansExport(request: NextRequest, scope: "single" | "all" | "selected", loans: { id: number }[]) {
  try {
    const ctx = await auditContext(request, "export.loans");
    await recordEvent(ctx, "export.loans", { format: "xlsx", scope, count: loans.length, loanIds: loans.map((loan) => loan.id) });
  } catch (error) {
    console.error("Audit: failed to record loans export:", error);
  }
}

// Handler for exporting a loan
async function exportLoan(
  request: NextRequest,
  id: number,
  currentUserId: number
) {
  try {
    // Get the loan for the current user
    const loan = await prismaAny.loan.findUnique({
      where: {
        id,
        createdById: currentUserId,
      },
      include: {
        borrower: true,
        repayments: true,
      },
    });

    // Check if the loan was found
    if (!loan) {
      return NextResponse.json({ error: "Loan not found" }, { status: 404 });
    }

    // Generate Excel file
    const workbook = await generateLoansExcel([loan]);
    const buffer = await workbook.xlsx.writeBuffer();
    await recordLoansExport(request, "single", [loan]);

    // Format current date for filename
    const today = new Date();
    const dateStr = today.toISOString().split("T")[0]; // YYYY-MM-DD format

    // Set response headers for file download
    return new NextResponse(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename=loan_${id}_${dateStr}.xlsx`,
      },
    });
  } catch (error) {
    console.error("Error exporting loan:", error);
    throw error; // the GET handler answers with a generic message
  }
}

// Handler for exporting all loans
async function exportAllLoans(request: NextRequest, currentUserId: number) {
  try {
    // Get all loans for the current user
    const loans = await prismaAny.loan.findMany({
      where: {
        createdById: currentUserId,
      },
      include: {
        borrower: true,
        repayments: true,
      },
    });

    // Generate Excel file
    const workbook = await generateLoansExcel(loans);
    const buffer = await workbook.xlsx.writeBuffer();
    await recordLoansExport(request, "all", loans);

    // Format current date for filename
    const today = new Date();
    const dateStr = today.toISOString().split("T")[0]; // YYYY-MM-DD format

    // Set response headers for file download
    return new NextResponse(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename=all_loans_${dateStr}.xlsx`,
      },
    });
  } catch (error) {
    console.error("Error exporting all loans:", error);
    throw error; // the GET handler answers with a generic message
  }
}

// Handler for exporting selected loans
async function exportSelectedLoans(
  request: NextRequest,
  loanIds: number[],
  currentUserId: number
) {
  try {
    // Get selected loans for the current user
    const loans = await prismaAny.loan.findMany({
      where: {
        id: { in: loanIds },
        createdById: currentUserId,
      },
      include: {
        borrower: true,
        repayments: true,
      },
    });

    // Check if any loans were found
    if (loans.length === 0) {
      return NextResponse.json(
        { error: "No loans found with the provided IDs" },
        { status: 404 }
      );
    }

    // Generate Excel file
    const workbook = await generateLoansExcel(loans);
    const buffer = await workbook.xlsx.writeBuffer();
    await recordLoansExport(request, "selected", loans);

    // Format current date for filename
    const today = new Date();
    const dateStr = today.toISOString().split("T")[0]; // YYYY-MM-DD format

    // Set response headers for file download
    return new NextResponse(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename=selected_loans_${dateStr}.xlsx`,
      },
    });
  } catch (error) {
    console.error("Error exporting selected loans:", error);
    throw error; // the GET handler answers with a generic message
  }
}

// Helper function to generate Excel file for loans
async function generateLoansExcel(loans: any[]) {
  // Import Excel.js dynamically
  const ExcelJS = require("exceljs");

  // Create a new workbook
  const workbook = new ExcelJS.Workbook();

  // Add a worksheet for loan details
  const worksheet = workbook.addWorksheet("Loan Details");

  // Define columns with optimized widths for better readability
  worksheet.columns = [
    { header: "Loan ID", key: "id", width: 10 },
    { header: "Borrower Name", key: "borrowerName", width: 25 },
    { header: "Contact", key: "contact", width: 15 },
    { header: "Loan Type", key: "loanType", width: 12 },
    { header: "Amount", key: "amount", width: 15 },
    { header: "Interest Rate", key: "interestRate", width: 12 },
    { header: "Document Charge", key: "documentCharge", width: 15 },
    { header: "Installment Amount", key: "installmentAmount", width: 18 },
    { header: "Duration", key: "duration", width: 10 },
    { header: "Disbursement Date", key: "disbursementDate", width: 20 },
    { header: "Remaining Amount", key: "remainingAmount", width: 18 },
    { header: "Status", key: "status", width: 12 },
    { header: "Overdue", key: "overdue", width: 15 },
    { header: "Next Payment Date", key: "nextPaymentDate", width: 20 },
    { header: "Purpose", key: "purpose", width: 35 },
    { header: "Non-Recoverable Date", key: "nonRecoverableAt", width: 22 },
    { header: "Non-Recoverable Reason", key: "nonRecoverableReason", width: 35 },
    { header: "Principal at Marking", key: "recoveryPrincipalAtMark", width: 22 },
    { header: "Installment Dues at Marking", key: "recoveryDuesAtMark", width: 25 },
    { header: "Unpaid Interest Tracked", key: "recoveryInterestOutstanding", width: 22 },
    { header: "Offline Amount Recovered", key: "recoveryAmount", width: 23 },
    { header: "Recovery Outcome", key: "recoveryOutcome", width: 20 },
  ];

  // Format header row with bold font
  worksheet.getRow(1).font = { bold: true };
  worksheet.getRow(1).alignment = { vertical: "middle", horizontal: "center" };

  // Add data
  loans.forEach((loan) => {
    worksheet.addRow({
      id: loan.id,
      borrowerName: loan.borrower?.name || "Unknown",
      contact: loan.borrower?.contact || "Unknown",
      loanType: loan.loanType,
      amount: loan.amount,
      interestRate: loan.interestRate,
      documentCharge: loan.documentCharge || 0,
      installmentAmount: loan.installmentAmount,
      duration: loan.duration,
      disbursementDate: loan.disbursementDate
        ? new Date(loan.disbursementDate).toLocaleDateString()
        : "Unknown",
      remainingAmount: loan.remainingAmount,
      status: loan.status,
      overdue:
        loan.missedPayments > 0
          ? `${loan.missedPayments} ${
              loan.missedPayments === 1 ? "payment" : "payments"
            }`
          : "None",
      nextPaymentDate: loan.nextPaymentDate
        ? new Date(loan.nextPaymentDate).toLocaleDateString()
        : "N/A",
      purpose: loan.purpose || "N/A",
      nonRecoverableAt: loan.nonRecoverableAt ? new Date(loan.nonRecoverableAt).toISOString().slice(0, 10) : '',
      nonRecoverableReason: loan.nonRecoverableReason || '',
      recoveryPrincipalAtMark: loan.recoveryPrincipalAtMark,
      recoveryDuesAtMark: loan.recoveryDuesAtMark,
      recoveryInterestOutstanding: loan.recoveryInterestOutstanding,
      recoveryAmount: loan.recoveryAmount,
      recoveryOutcome: loan.recoveryOutcome || '',

    });
  });

  // Add a worksheet for repayments
  const repaymentsWorksheet = workbook.addWorksheet("Repayments");

  // Define columns for repayments with optimized widths
  repaymentsWorksheet.columns = [
    { header: "Loan ID", key: "loanId", width: 10 },
    { header: "Borrower Name", key: "borrowerName", width: 25 },
    { header: "Repayment ID", key: "repaymentId", width: 15 },
    { header: "Amount", key: "amount", width: 15 },
    { header: "Paid Date", key: "paidDate", width: 20 },
    { header: "Payment Type", key: "paymentType", width: 15 },
    { header: "Period", key: "period", width: 10 },
    { header: "Recovery Principal", key: "principalComponent", width: 20 },
    { header: "Recovery Interest", key: "interestComponent", width: 20 },
    { header: "Recovery Notes", key: "notes", width: 35 },
  ];

  // Format header row with bold font and center alignment
  repaymentsWorksheet.getRow(1).font = { bold: true };
  repaymentsWorksheet.getRow(1).alignment = {
    vertical: "middle",
    horizontal: "center",
  };

  // Add repayment data
  loans.forEach((loan) => {
    if (loan.repayments && loan.repayments.length > 0) {
      loan.repayments.forEach((repayment: any) => {
        repaymentsWorksheet.addRow({
          loanId: loan.id,
          borrowerName: loan.borrower?.name || "Unknown",
          repaymentId: repayment.id,
          amount: repayment.amount,
          paidDate: repayment.paidDate
            ? new Date(repayment.paidDate).toLocaleDateString()
            : "Unknown",
          paymentType: repayment.paymentType || "full",
          period: repayment.paymentType === 'RECOVERY' ? 'Offline' : repayment.period || "N/A",
          principalComponent: repayment.principalComponent,
          interestComponent: repayment.interestComponent,
          notes: repayment.notes || '',
        });
      });
    }
  });

  if (loans.some(loan => loan.nonRecoverableAt)) {
    const events = await prisma.loanRecoveryEvent.findMany({ where: { loanId: { in: loans.map(loan => loan.id) } },
      include: { actor: { select: { name: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const audit = workbook.addWorksheet('Recovery History');
    audit.columns = [
      { header: 'Loan ID', key: 'loanId', width: 12 }, { header: 'Action', key: 'action', width: 15 },
      { header: 'Date', key: 'date', width: 26 }, { header: 'Recorded By', key: 'actor', width: 25 },
      { header: 'Reason', key: 'reason', width: 45 }, { header: 'Principal at Marking', key: 'principal', width: 22 },
      { header: 'Installment Dues at Marking', key: 'dues', width: 25 }, { header: 'Unpaid Interest at Marking', key: 'unpaidInterest', width: 25 },
      { header: 'Cash Received', key: 'received', width: 20 }, { header: 'Principal Received', key: 'principalReceived', width: 22 },
      { header: 'Interest Received', key: 'interestReceived', width: 22 }, { header: 'Principal Waived', key: 'principalWaived', width: 22 },
      { header: 'Interest Waived', key: 'interestWaived', width: 22 }, { header: 'Amount Reversed', key: 'amountReversed', width: 22 },
      { header: 'Receipt ID', key: 'receiptId', width: 15 },
    ];
    audit.getRow(1).font = { bold: true };
    for (const event of events) {
      const d = event.details as Record<string, any>;
      audit.addRow({ loanId: event.loanId, action: event.action, date: event.createdAt.toISOString(), actor: event.actor.name, reason: event.reason,
        principal: d.principal, dues: d.unpaidInstallmentDues, unpaidInterest: d.unpaidInterest, received: d.amountReceived,
        principalReceived: d.principalReceived, interestReceived: d.interestReceived, principalWaived: d.principalWaived, interestWaived: d.interestWaived,
        amountReversed: d.amountReversed, receiptId: d.repaymentId ?? d.reversedRepaymentId });
    }
  }
  return workbook;
}

/**
 * Creates a new loan and its associated disbursement transaction in a single atomic operation.
 */
/**
 * Creates a new loan and its associated disbursement transaction using alternative logic.
 */
async function createLoan(request: NextRequest, currentUserId: number) {
  try {
    const body = await request.json();
    const activePartnerName = request.headers.get("x-active-partner");

    if (!activePartnerName) {
      return NextResponse.json({ error: "Active partner not selected" }, { status: 400 });
    }

    const partner = await prisma.partner.findFirst({
      where: { name: activePartnerName, createdById: currentUserId },
    });

    if (!partner) {
      return NextResponse.json({ error: "Active partner not found" }, { status: 400 });
    }
    const otherPartner = await refuseOtherPartner(request, partner.id);
    if (otherPartner) return otherPartner;

    // ... (Validation and globalMember logic remains the same) ...
    const ctx = await auditContext(request, "loan.create");
    let globalMember: any = null;
    if (body.globalMemberId) {
      // Owner filter: a member id from the request must belong to this account's data.
      const globalMemberId = parseInt(body.globalMemberId);
      globalMember = Number.isFinite(globalMemberId)
        ? await prisma.globalMember.findFirst({
            where: { id: globalMemberId, createdById: currentUserId },
          })
        : null;
      if (!globalMember) {
        return NextResponse.json(
          { error: "Global member not found" },
          { status: 404 }
        );
      }
    }

    const disbursementDate = new Date(body.disbursementDate);
    const initialNextPaymentDate = new Date(disbursementDate);
    if (body.repaymentType === "Monthly") {
      initialNextPaymentDate.setMonth(disbursementDate.getMonth() + 1);
    } else if (body.repaymentType === "Weekly") {
      initialNextPaymentDate.setDate(disbursementDate.getDate() + 7);
    }

    const loanAmount = parseFloat(body.amount);
    const documentCharge = body.documentCharge ? parseFloat(body.documentCharge) : 0;
    // The document charge is kept back from the loan: the borrower gets
    // amount − documentCharge in hand and still owes the full amount. The ledger
    // records this gross: a LOAN_DISBURSEMENT of the full loan amount (debit)
    // plus a DOCUMENT_CHARGE of the charge (credit), so the partner's net cash
    // movement is −(amount − documentCharge), the cash that actually left.
    const cashInHand = loanAmount - documentCharge;

    // One audited transaction, under the partner-balance lock: the borrower (when new), the loan,
    // its ledger entries (appended by lib/ledger, which works out their running balances from the
    // latest ones and links them to the loan by loanId), then the loan's 1:1 link to its
    // disbursement entry.
    const result = await withAudit(ctx, async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      // 0. A new borrower is created in the same transaction as the loan
      const borrower = globalMember ?? await tx.globalMember.create({
        data: {
          name: body.borrowerName,
          contact: body.contact,
          email: body.email || null,
          address: body.address || null,
          createdById: currentUserId,
        },
      });

      // 1. The loan (its transactionId is set in step 4, once the entry exists)
      const createdLoan = await tx.loan.create({
        data: {
          borrowerId: borrower.id,
          loanType: body.loanType,
          amount: loanAmount,
          interestRate: parseFloat(body.interestRate),
          interestPercentage: body.interestPercentage ? parseFloat(body.interestPercentage) : null,
          documentCharge: documentCharge,
          installmentAmount: body.installmentAmount ? parseFloat(body.installmentAmount) : 0,
          duration: parseInt(body.duration),
          disbursementDate,
          repaymentType: body.repaymentType,
          remainingAmount: loanAmount,
          status: "Active",
          purpose: body.purpose || null,
          createdById: currentUserId,
          nextPaymentDate: initialNextPaymentDate,
          disbursed_by_id: partner.id,
          entered_by_id: partner.id,
        },
      });

      // 2. The LOAN_DISBURSEMENT entry (gross: the full loan amount). Partner name snapshot
      //    columns stay empty, as on every loan entry before.
      const disbursementTransaction = await appendEntry(tx, currentUserId, {
        type: TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT,
        amount: loanAmount,
        date: disbursementDate,
        note: documentCharge > 0
          ? `Loan disbursed to ${body.borrowerName} - ${noteMoney(loanAmount)} loan − ${noteMoney(documentCharge)} document charge kept back = ${noteMoney(cashInHand)} paid`
          : `Loan disbursed to ${body.borrowerName}`,
        fromPartnerId: partner.id,
        fromPartnerName: null,
        toPartnerName: null,
        enteredBy: partner.name,
        loanId: createdLoan.id,
      });

      // 3. The DOCUMENT_CHARGE entry if applicable (the charge kept back from the gross
      //    disbursement), linked to the loan by loanId. Older entries have no link: loan deletion
      //    and the amount flow tally still find those by type + amount + date + partner and a
      //    createdAt right after the disbursement's (lib/documentChargeMatch.ts), with the note
      //    "Document charge for loan to <borrowerName>" as the fallback, so keep this right after
      //    the disbursement, in this transaction, with this note.
      let documentChargeTransaction = null;
      if (documentCharge > 0) {
        documentChargeTransaction = await appendEntry(tx, currentUserId, {
          type: TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE,
          amount: documentCharge,
          date: disbursementDate,
          note: `Document charge for loan to ${body.borrowerName}`,
          toPartnerId: partner.id, // Income for the partner
          fromPartnerName: null,
          toPartnerName: null,
          enteredBy: partner.name,
          loanId: createdLoan.id,
        });
      }

      // 4. The loan's 1:1 link to its original disbursement entry
      const loan = await tx.loan.update({
        where: { id: createdLoan.id },
        data: { transactionId: disbursementTransaction.id },
        include: { borrower: true },
      });

      return { loan, disbursementTransaction, documentChargeTransaction, borrower };
    });

    const loan = result.loan;

    // Generate payment schedule (can run after loan creation)
    try {
      await generatePaymentSchedule(loan.id, loan as any);
    } catch (scheduleError) {
      console.error("Error generating payment schedule:", scheduleError);
    }

    const actorUserId = (await getActorUserId(request)) ?? currentUserId;
    const actorName = await getActorName(actorUserId);
    const borrowerName = loan.borrower?.name ?? result.borrower?.name ?? 'a borrower';
    await notifyOtherAdmins({
      actorId: actorUserId,
      type: 'loan_created',
      title: 'New Loan',
      message: `${actorName} disbursed a loan of ₹${loanAmount} to ${borrowerName}`,
      link: `/loans/${loan.id}`,
    });

    // Return the loan object, consistent with the original function's response
    return NextResponse.json(loan, { status: 201 });

  } catch (error) {
    return errorResponse(toPublicLedgerError(error), "Create loan", "Failed to create loan");
  }
}

/**
 * Adds a repayment to a loan and creates the associated transaction.
 * Uses Prisma's $transaction to ensure both the repayment is created and the loan is updated atomically.
 */
/**
 * Adds a repayment to a loan using the reliable "Transaction-first" pattern.
 */
async function addRepayment(request: NextRequest, id: number, currentUserId: number) {
  try {
    const requestBody = await request.json();
    const ctx = await auditContext(request, "repayment.create");
    const result = await prisma.$transaction(async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      await setAuditContext(tx, ctx);
      const {
        amount,
        paidDate,
        paymentType = "REGULAR",
        scheduleId,
        collected_by, // partner ID
      } = requestBody;

      const activePartnerName = request.headers.get("x-active-partner") || "Me";

      // --- Input validation (remains the same) ... ---

      const collectorId = parseInt(collected_by);
      const collectorPartner = Number.isFinite(collectorId)
        ? await tx.partner.findFirst({ where: { id: collectorId, createdById: currentUserId } })
        : null;
      if (!collectorPartner) {
        return NextResponse.json({ error: "Collector partner not found" }, { status: 400 });
      }
      const entryPartner = await tx.partner.findFirst({ where: { name: activePartnerName, createdById: currentUserId }});
      if (!entryPartner) {
          return NextResponse.json({ error: "Data entry partner not found" }, { status: 400 });
      }

      const loanId = id;
      const paymentAmount = parseFloat(amount);
      const period = Number(scheduleId);

      // Fetch the loan first to get its current state and borrower info
      const loan = await tx.loan.findUnique({
        where: { id: loanId },
        // topUps: the terms in effect on each period's date (lib/loanTerms).
        include: { borrower: true, topUps: topUpTermsQuery() },
      });

      if (!loan || loan.createdById !== currentUserId) {
        throw new PublicError("Loan not found", 404);
      }
      if (loan.status === NON_RECOVERABLE || paymentType.startsWith('RECOVERY')) {
        return NextResponse.json({ error: 'Use Record Recovery on the loan details page' }, { status: 409 });
      }

      const transactionDate = new Date(paidDate);

      // 1. The LOAN_REPAYMENT entry (lib/ledger appends it with its running balances, linked to the
      //    loan by loanId), then the Repayment pointing at it.
      const ledgerEntry = await appendEntry(tx, currentUserId, {
        type: TRANSACTION_TYPES_CONFIG.LOAN_REPAYMENT,
        amount: paymentAmount,
        date: transactionDate,
        note: `Repayment from ${loan.borrower?.name} - Period ${period}`,
        toPartnerId: collectorPartner.id,
        fromPartnerName: null,
        toPartnerName: null,
        actionPerformer: collectorPartner.name,
        enteredBy: entryPartner.name,
        loanId,
      });
      const createdRepayment = await tx.repayment.create({
        data: {
          loanId,
          amount: paymentAmount,
          paidDate: transactionDate,
          paymentType,
          period,
          collected_by_id: collectorPartner.id,
          entered_by_id: entryPartner.id,
          createdById: currentUserId,
          transactionId: ledgerEntry.id,
        },
        include: { collectedBy: true },
      });

      // 2. Calculate the new loan state after the payment
      // Get all repayments for this loan (including the one we just added)
      const allRepayments = await tx.repayment.findMany({
        where: { loanId },
        select: { period: true, paymentType: true, amount: true, principalComponent: true, paidDate: true }
      });

      // Loans with recovery history follow the recovery-aware schedule rules. Every other loan keeps
      // the long-standing rules, where a repayment recorded against a period settles that period.
      const hasRecoveryHistory = !!loan.nonRecoverableAt;
      const settlesPeriod = (r: { period: number; paymentType: string }) => hasRecoveryHistory
        ? r.period > 0 && !['interestOnly', 'INTEREST_ONLY', 'RECOVERY'].includes(r.paymentType)
        : r.paymentType !== 'interestOnly';

      // Count completed periods (excluding interest-only payments)
      const completedPeriods = new Set(allRepayments.filter(settlesPeriod).map(r => r.period)).size;

      let newRemainingAmount: number;
      if (loan.loanType === "Reducing Balance") {
        // Monthly interest = current principal * (annual rate / 100 / 12)
        const monthlyInterestRate = (loan.interestPercentage || 0) / 100 / 12;
        const calculatedInterest = loan.remainingAmount * monthlyInterestRate;
      
        // Principal reduction = payment amount - calculated interest
        const principalReduction = paymentAmount - calculatedInterest;
        newRemainingAmount = Math.max(0, loan.remainingAmount - principalReduction);
      
        console.log(`Reducing Balance Calculation: Principal=${loan.remainingAmount}, Interest=${calculatedInterest}, Reduction=${principalReduction}, NewPrincipal=${newRemainingAmount}`);
      } else if (loan.loanType === "Weekly" && loan.topUps.length > 0) {
        // A weekly loan with top-ups: its amount grew after some weeks were paid, so the period
        // ratio below no longer applies; weekly loans charge no interest, so every payment is principal.
        newRemainingAmount = weeklyRemainingFromPayments(loan.amount, allRepayments);
      } else if (loan.loanType === "Weekly") {
        // For weekly loans: remaining = original amount - (completed periods / (total periods - 1)) * original amount
        const progressRatio = completedPeriods / (loan.duration - 1);
        const paidAmount = progressRatio * loan.amount;
        newRemainingAmount = Math.max(0, loan.amount - paidAmount - allRepayments.filter(r => r.paymentType === 'RECOVERY').reduce((sum, r) => sum + ((r as any).principalComponent || 0), 0));
      } else {
        // For monthly loans: any amount paid above the fixed interest reduces the principal directly.
        // This correctly handles overpayments (e.g., paying 18800 when EMI is 2800 with 800 interest
        // should reduce principal by 18000, not just 2000).
        // The fixed interest is the one in effect for this payment (a top-up changes it from its date).
        const interest = termsForRepayment(loan, loan.topUps, { period, paidDate: transactionDate }).interestRate;
        const principalReduction = Math.max(0, paymentAmount - interest);
        newRemainingAmount = Math.max(0, loan.remainingAmount - principalReduction);
        console.log(`Monthly Loan Calculation: PreviousPrincipal=${loan.remainingAmount}, Payment=${paymentAmount}, Interest=${interest}, PrincipalReduction=${principalReduction}, NewPrincipal=${newRemainingAmount}`);
      }
    
      const updatedDuration = paymentType === "INTEREST_ONLY" ? loan.duration + 1 : loan.duration;
      let overdueAmount: number;
      let missedPayments: number;
      let nextPaymentDate: Date | null;
      if (hasRecoveryHistory) {
        const duePeriods = computeLoanDuePeriods({ ...loan, repayments: allRepayments }, { start: new Date(0), end: new Date() });
        overdueAmount = duePeriods.filter(p => p.status === 'overdue').reduce((sum, p) => sum + p.outstanding, 0);
        missedPayments = duePeriods.filter(p => p.status === 'overdue').length;
        const pendingPeriods = computeLoanDuePeriods({ ...loan, duration: updatedDuration, remainingAmount: newRemainingAmount, repayments: allRepayments },
          { start: new Date(0), end: getLoanDueDate(loan.disbursementDate, loan.repaymentType, updatedDuration) });
        const nextDue = pendingPeriods.find(p => p.status !== 'overdue');
        nextPaymentDate = nextDue ? new Date(nextDue.dueDate) : null;
      } else {
        // Same inputs the pre-transaction code used: the loan as it was before this update, plus all repayments.
        ({ overdueAmount, missedPayments } = computeOverdueFromRepayments(loan, allRepayments));
        nextPaymentDate = computeNextPaymentDate({ ...loan, repayments: allRepayments });
      }

      // Check if all periods are completed OR remaining balance is zero to determine status
      const allPeriodsCompleted = Array.from({ length: updatedDuration }, (_, i) => i + 1).every(period =>
        allRepayments.some(r => r.period === period && settlesPeriod(r)));
      const newStatus = (allPeriodsCompleted || newRemainingAmount <= 0) ? "Completed" : "Active";

      // 3. Update the loan with the new state
      await tx.loan.update({
        where: { id: loanId },
        data: {
          remainingAmount: newRemainingAmount,
          duration: updatedDuration,
          status: newStatus,
          nextPaymentDate: newStatus === "Completed" ? null : nextPaymentDate,
          overdueAmount,
          missedPayments,
        },
      });
    
      return { repayment: createdRepayment, paymentAmount, borrowerName: loan.borrower?.name, loanId };
      // READ COMMITTED (the default), on purpose: the partner-balance lock above serialises the
      // ledger writers, and every statement after it sees what the previous lock holder committed.
      // Under SERIALIZABLE / REPEATABLE READ the snapshot is taken at the lock statement, before the
      // wait, so appendEntry would build on a stale latest row (and overlapping writers fail 40001).
    }, { timeout: 15000 });

    const actorUserId = (await getActorUserId(request)) ?? currentUserId;
    if (!('repayment' in result)) return result;
    const actorName = await getActorName(actorUserId);
    await notifyOtherAdmins({ actorId: actorUserId, type: 'loan_repayment', title: 'Loan Repayment',
      message: `${actorName} recorded a repayment of ₹${result.paymentAmount} from ${result.borrowerName ?? 'a borrower'}`,
      link: `/loans/${result.loanId}` });
    return NextResponse.json({ loan: result.repayment }, { status: 201 });

  } catch (error) {
    return errorResponse(toPublicLedgerError(error), "Create repayment", "Failed to create repayment");
  }
}

// Handler for updating a loan.
// Money fields follow the append-only ledger rule (lib/ledger/edits.ts): a changed amount ("Correct
// amount"), document charge or disbursement date needs a reason (decision D4) and posts ledger
// entries in the same audited transaction as the loan update: an adjustment for the difference, or
// for a new date the original entries reversed and appended again. More money given later is a
// top-up (action=topup), not an amount edit. Other fields (borrower, purpose, status...) need no reason.
async function updateLoan(
  request: NextRequest,
  id: number,
  currentUserId: number
) {
  try {
    const body = await request.json();

    // First, get the current loan to find the borrower
    const currentLoan = await prismaAny.loan.findUnique({
      where: { id },
      include: { borrower: true },
    });

    if (!currentLoan) {
      return NextResponse.json({ error: "Loan not found" }, { status: 404 });
    }

    // Check if the current user is the owner
    if (currentLoan.createdById !== currentUserId) {
      return NextResponse.json(
        { error: "You do not have permission to update this loan" },
        { status: 403 }
      );
    }
    if (currentLoan.nonRecoverableAt || body.status === NON_RECOVERABLE) {
      return NextResponse.json({ error: 'Use the recovery actions for loans with recovery history' }, { status: 409 });
    }

    // Which money fields really change. The edit page always sends every field, so a field equal
    // to the stored value (a date on the same day) is not a change.
    const parseMoney = (value: unknown, label: string): number => {
      const n = typeof value === "number" ? value : parseFloat(String(value));
      if (!Number.isFinite(n) || n < 0) throw new PublicError(`Please enter a valid ${label}.`, 400);
      return n;
    };
    const changes: LoanMoneyChanges = {};
    if (body.amount) {
      const amount = parseMoney(body.amount, "loan amount");
      if (amount <= 0) throw new PublicError("Please enter a valid loan amount.", 400);
      if (!sameMoney(amount, currentLoan.amount)) changes.amount = amount;
    }
    if (body.documentCharge !== undefined && body.documentCharge !== null && body.documentCharge !== "") {
      const charge = parseMoney(body.documentCharge, "document charge");
      if (!sameMoney(charge, currentLoan.documentCharge || 0)) changes.documentCharge = charge;
    }
    if (body.disbursementDate) {
      const date = new Date(body.disbursementDate);
      if (Number.isNaN(date.getTime())) throw new PublicError("Please enter a valid disbursement date.", 400);
      if (utcDay(date) !== utcDay(currentLoan.disbursementDate)) changes.disbursementDate = date;
    }
    const moneyFields = [
      changes.amount !== undefined && "the loan amount",
      changes.documentCharge !== undefined && "the document charge",
      changes.disbursementDate && "the disbursement date",
    ].filter(Boolean) as string[];

    // The borrower and loan edits commit together, attributed in the audit log.
    const ctx = await auditContext(request, "loan.update");
    if (moneyFields.length) {
      const missingReason = requireEditReason(ctx, moneyFields.join(" and "));
      if (missingReason) return missingReason;
    }
    const reason = ctx.reason?.trim() ?? "";

    const result = await withAudit(ctx, async (tx) => {
      // Update the global member if needed
      if (body.borrowerName || body.contact) {
        await tx.globalMember.update({
          where: { id: currentLoan.borrowerId },
          data: {
            name: body.borrowerName || currentLoan.borrower.name,
            contact: body.contact || currentLoan.borrower.contact,
            email:
              body.email !== undefined ? body.email : currentLoan.borrower.email,
            address:
              body.address !== undefined
                ? body.address
                : currentLoan.borrower.address,
          },
        });
      }

      // Ledger first (adjustments / re-posted entries), all or nothing with the loan update below.
      let ledger: { entries: { id: number; type: string; amount: number; entryKind: string | null; reversesId: number | null }[]; transactionId: number | null } = { entries: [], transactionId: null };
      let remainingAmount: number | undefined;
      if (moneyFields.length) {
        const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get("x-active-partner"));
        ledger = await correctLoanLedger(tx, currentUserId, {
          id,
          transactionId: currentLoan.transactionId,
          documentCharge: currentLoan.documentCharge || 0,
          label: `loan #${id} (${currentLoan.borrower?.name ?? "borrower"})`,
        }, changes, reason, enteredBy);
        if (changes.amount !== undefined) {
          const [repayments, topUps] = await Promise.all([
            tx.repayment.findMany({ where: { loanId: id }, select: { period: true, amount: true, paymentType: true, paidDate: true, principalComponent: true } }),
            tx.loanTopUp.count({ where: { loanId: id } }),
          ]);
          remainingAmount = remainingAfterAmountCorrection(
            { ...currentLoan, duration: body.duration ? parseInt(body.duration) : currentLoan.duration },
            changes.amount, repayments, topUps > 0);
        }
      }

      // Update the loan
      const loan = await (tx as any).loan.update({
        where: { id, nonRecoverableAt: null, updatedAt: currentLoan.updatedAt },
        data: {
          loanType: body.loanType,
          amount: changes.amount,
          interestRate: body.interestRate
            ? parseFloat(body.interestRate)
            : undefined,
          interestPercentage: body.interestPercentage
            ? parseFloat(body.interestPercentage)
            : undefined,
          documentCharge: changes.documentCharge,
          installmentAmount:
            body.installmentAmount !== undefined
              ? parseFloat(body.installmentAmount)
              : undefined,
          duration: body.duration ? parseInt(body.duration) : undefined,
          disbursementDate: changes.disbursementDate,
          repaymentType: body.repaymentType,
          remainingAmount: body.remainingAmount
            ? parseFloat(body.remainingAmount)
            : remainingAmount,
          status: body.status,
          purpose: body.purpose,
          // Add support for updating currentMonth
          currentMonth:
            body.currentMonth !== undefined
              ? parseInt(body.currentMonth)
              : undefined,
          // The disbursement was re-posted on a new date: the loan's 1:1 link follows the new entry.
          ...(ledger.transactionId ? { transactionId: ledger.transactionId } : {}),
        },
        include: {
          borrower: true,
        },
      });
      return {
        loan,
        ledgerEntries: ledger.entries.map((e) => ({ id: e.id, type: e.type, amount: e.amount, entryKind: e.entryKind, reversesId: e.reversesId })),
      };
    });
    const loan = result.loan;

    // Recalculate the next payment date based on the updated loan details.
    // Only a derived column changes here (no audit row), so this stays outside the transaction.
    try {
      const nextPaymentDate = await calculateNextPaymentDate(id);

      // Update the loan with the new next payment date
      await prismaAny.loan.update({
        where: { id, status: { not: NON_RECOVERABLE } },
        data: {
          nextPaymentDate,
        },
      });

      // Add the calculated next payment date to the response
      loan.nextPaymentDate = nextPaymentDate;
    } catch (error) {
      console.error("Error calculating next payment date:", error);
      // Continue even if next payment date calculation fails
    }

    // The ledger entries this edit posted (reversals, re-posted copies, adjustments), entry order.
    return NextResponse.json({ ...loan, ledgerEntries: result.ledgerEntries, ledgerEntryIds: result.ledgerEntries.map((e) => e.id) });
  } catch (error) {
    // A stale edit (the loan changed since it was read: the guarded update matched nothing) is a 409.
    return errorResponse(staleRecordError(toPublicLedgerError(error)), "Update loan", "Failed to update loan");
  }
}

/**
 * Records a top-up: more money given on an active loan, on its own date (decision D3,
 * lib/loanTopUp.ts). The paying partner is the active partner (x-active-partner), looked up like
 * createLoan does. In one audited transaction: a TOPUP LOAN_DISBURSEMENT entry from that partner
 * linked to the loan, its LoanTopUp row, and the loan's new amount, remaining principal, monthly
 * interest (monthly loans) and installment for the periods still unpaid. Payments already made stay
 * as they are. The reason / note is required.
 */
async function topUpLoan(request: NextRequest, id: number, currentUserId: number) {
  try {
    const body = await request.json().catch(() => ({}));
    const ctx = await auditContext(request, "loan.topup");
    // The dialog's "reason / note" is both the top-up's note and the audit reason.
    const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : ctx.reason?.trim() ?? "";
    const missingReason = requireEditReason({ reason: note }, "the loan amount (a reason or note for the top-up)");
    if (missingReason) return missingReason;
    if (!ctx.reason) ctx.reason = note;

    const activePartnerName = request.headers.get("x-active-partner");
    if (!activePartnerName) {
      return NextResponse.json({ error: "Active partner not selected" }, { status: 400 });
    }
    const partner = await prisma.partner.findFirst({
      where: { name: activePartnerName, createdById: currentUserId },
    });
    if (!partner) {
      return NextResponse.json({ error: "Active partner not found" }, { status: 400 });
    }
    const otherPartner = await refuseOtherPartner(request, partner.id);
    if (otherPartner) return otherPartner;

    const amount = typeof body?.amount === "number" ? body.amount : parseFloat(String(body?.amount ?? ""));
    const date = body?.date ? new Date(body.date) : new Date(NaN);
    if (Number.isNaN(date.getTime())) throw new PublicError("Please enter the date the top-up was given.", 400);
    // IST calendar days (lib/loanTerms), as the terms after the top-up are priced from its day.
    if (businessDay(date) > businessDay(new Date())) {
      throw new PublicError("The top-up date cannot be in the future. Record it on the day the money is given.", 400);
    }
    const optionalNumber = (value: unknown) =>
      value === undefined || value === null || value === "" ? undefined : typeof value === "number" ? value : parseFloat(String(value));

    const result = await withAudit(ctx, async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      const loan = await tx.loan.findUnique({
        where: { id },
        include: {
          borrower: { select: { name: true } },
          repayments: { select: { period: true, amount: true, paymentType: true, paidDate: true, principalComponent: true } },
          topUps: topUpTermsQuery(),
        },
      });
      if (!loan || loan.createdById !== currentUserId) throw new PublicError("Loan not found", 404);
      if (loan.nonRecoverableAt || loan.status === NON_RECOVERABLE) {
        throw new PublicError("Loans with recovery history cannot be topped up. Use the recovery actions.", 409);
      }
      if (loan.status !== "Active") {
        throw new PublicError(`Only active loans can be topped up (this loan is ${loan.status}). Record the extra money as a new loan.`, 409);
      }
      if (utcDay(date) < utcDay(loan.disbursementDate)) {
        throw new PublicError("The top-up date cannot be before the disbursement date.", 400);
      }
      // Each top-up stores the terms just before it, so top-ups are recorded in date order.
      const lastTopUp = loan.topUps[loan.topUps.length - 1];
      if (lastTopUp && businessDay(date) < businessDay(lastTopUp.date)) {
        throw new PublicError("The top-up date cannot be before the loan's latest top-up.", 400);
      }

      let plan;
      try {
        plan = planTopUp({
          loan,
          repayments: loan.repayments,
          topUpAmount: amount,
          interestRate: optionalNumber(body?.interestRate),
          installmentAmount: optionalNumber(body?.installmentAmount),
          date,
        });
      } catch (error) {
        if (error instanceof TopUpError) throw new PublicError(error.message, error.status);
        throw error;
      }

      const label = `loan #${id} (${loan.borrower?.name ?? "borrower"})`;
      const { entry, topUp } = await postLoanTopUp(tx, currentUserId, {
        loanId: id, label, amount: round2(amount), date, partner: { id: partner.id, name: partner.name }, note,
        previousTerms: { interestRate: loan.interestRate, installmentAmount: loan.installmentAmount },
        newTerms: { interestRate: plan.kind === "monthly" ? plan.interestRate : loan.interestRate, installmentAmount: plan.installmentAmount },
      });

      const terms = {
        ...loan,
        amount: plan.newAmount,
        remainingAmount: plan.newRemaining,
        interestRate: plan.kind === "monthly" ? plan.interestRate : loan.interestRate,
        installmentAmount: plan.installmentAmount,
        topUps: [...loan.topUps, topUp],
      };
      const { overdueAmount, missedPayments } = computeOverdueFromRepayments(terms, loan.repayments);
      const nextPaymentDate = computeNextPaymentDate(terms);
      const updated = await tx.loan.update({
        where: { id },
        data: {
          amount: plan.newAmount,
          remainingAmount: plan.newRemaining,
          ...(plan.kind === "monthly" ? { interestRate: plan.interestRate } : {}),
          installmentAmount: plan.installmentAmount,
          overdueAmount,
          missedPayments,
          nextPaymentDate,
        },
        include: { borrower: true },
      });
      return { loan: updated, topUp, entry, plan };
    });

    return NextResponse.json({
      loan: result.loan,
      topUp: result.topUp,
      plan: result.plan,
      ledgerEntryIds: [result.entry.id],
    }, { status: 201 });
  } catch (error) {
    return errorResponse(toPublicLedgerError(error), "Top up loan", "Failed to record the top-up");
  }
}

/**
 * Deletes a loan. Refused when the loan has repayment entries or recovery history.
 * The ledger is append-only: the loan's entries are not deleted. Every live entry of the loan (its
 * LOAN_DISBURSEMENT, its DOCUMENT_CHARGE, and any top-up or adjustment linked by loanId) gets a
 * reversal first, in one audited transaction with the loan's deletion, so the loan's entries net
 * to zero and no running balance has to be replayed.
 */
async function deleteLoan(request: NextRequest, id: number, currentUserId: number) {
  try {
    const ctx = await auditContext(request, "loan.delete");
    const missingReason = requireDeleteReason(ctx);
    if (missingReason) return missingReason;
    const reason = ctx.reason!.trim();
    // Bulk deletes send one request per loan, in parallel. Each takes the owner's partner-balance
    // lock before it reads or writes anything, so they run one after another and cannot deadlock;
    // a request that still fails (e.g. the 30 s limit) answers with an error the page reports.
    const transactionData = await withAudit(ctx, async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      // 1. Fetch the loan and its related repayment and transaction IDs
      const existingLoan = await tx.loan.findUnique({
        where: { id },
        include: {
          borrower: true,
          transaction: {
            select: {
              id: true,
              date: true,
              createdAt: true,
              type: true,
              from_partner_id: true
            }
          },
          repayments: {
            select: {
              id: true,
              transactionId: true,
              transaction: {
                select: {
                  id: true,
                  date: true,
                  createdAt: true,
                  type: true
                }
              }
            },
          },
        },
      });

      if (!existingLoan) {
        throw new PublicError("Loan not found", 404);
      }

      if (existingLoan.createdById !== currentUserId) {
        throw new PublicError("You do not have permission to delete this loan", 403);
      }
      if (existingLoan.nonRecoverableAt) {
        throw new RecoveryError('Loans with recovery history must be retained for audit', 409);
      }

      // 2. Check if there are any LOAN_REPAYMENT transactions
      const hasRepayments = existingLoan.repayments.some(
        repayment => repayment.transaction?.type === TRANSACTION_TYPES_CONFIG.LOAN_REPAYMENT
      );

      if (hasRepayments) {
        throw new PublicError("Cannot delete loan: Loan has repayment transactions. Please delete all repayments first.", 409);
      }

      // 3. This loan's DOCUMENT_CHARGE entry. Entries written since the ledger links exist carry
      //    loanId (and are picked up with the other linked entries in step 4). Older ones have no
      //    link: they are matched to the disbursement by date, partner and createdAt (the amount
      //    first, then without it, since the record's charge may have been edited), not by the
      //    borrower's name (which can be edited after the loan was created); see
      //    findUnlinkedDocumentCharge and lib/documentChargeMatch.ts. Every loan that could compete
      //    for the same entries is matched at once, so an entry that is another loan's is never
      //    taken; equally plausible candidates are left alone. Entries already linked to a loan,
      //    reversed, or reversals are not candidates. When a charge is expected but not found for
      //    sure, the loan is still deleted and the response carries a warning the page shows.
      let documentChargeTransaction: { id: number; date: Date } | null = null;
      let documentChargeWarning: string | null = null;
      let documentChargeCandidateIds: number[] | null = null;
      const disbursement = existingLoan.transaction;
      if (disbursement) {
        const found = await findUnlinkedDocumentCharge(tx, currentUserId, {
          id, documentCharge: existingLoan.documentCharge, borrowerName: existingLoan.borrower?.name ?? null, disbursement,
        });
        documentChargeTransaction = found.match;
        const linkedCharge = found.match ? 1 : await tx.transaction.count({
          where: { createdById: currentUserId, loanId: id, type: TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE },
        });
        const charge = noteMoney(existingLoan.documentCharge);
        const list = (ids: number[]) => ids.map((i) => `#${i}`).join(', ');
        if (linkedCharge === 0 && found.ambiguous) {
          console.warn(`DOCUMENT_CHARGE for loan ${id} is ambiguous (candidates ${found.ambiguous.join(', ')}): none reversed, clean up by hand`);
          documentChargeCandidateIds = found.ambiguous;
          documentChargeWarning = `The loan's ${charge} document charge entry could not be told apart from another loan's (ledger entries ${list(found.ambiguous)}), so it was kept. Check those entries and reverse the one that belonged to this loan.`;
        } else if (linkedCharge === 0 && existingLoan.documentCharge > 0) {
          console.warn(`DOCUMENT_CHARGE transaction not found for loan ${id} with document charge ${existingLoan.documentCharge}`);
          if (found.unresolved) {
            documentChargeCandidateIds = found.unresolved;
            documentChargeWarning = `The loan's ${charge} document charge entry was not found for sure: ledger ${found.unresolved.length === 1 ? 'entry' : 'entries'} ${list(found.unresolved)} of the same day and partner ${found.unresolved.length === 1 ? 'is' : 'are'} not linked to any loan, so nothing was reversed for the charge. Check ${found.unresolved.length === 1 ? 'it' : 'them'} and reverse the one that belonged to this loan.`;
          } else {
            documentChargeWarning = `No ledger entry was found for the loan's ${charge} document charge, so nothing was reversed for it. If the charge was recorded, check the ledger for that entry.`;
          }
        }
      }

      // 4. Reverse every live entry of the loan: the disbursement (1:1 link), the matched document
      //    charge, and everything linked by loanId (document charge, top-ups, adjustments). Entries
      //    with an old type refuse the whole delete (409) before anything is written.
      const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get("x-active-partner"));
      const reversals = await reverseRecordEntries(tx, currentUserId, {
        ids: [existingLoan.transactionId, documentChargeTransaction?.id],
        linked: { loanId: id },
        label: `loan #${id}`,
      }, reason, { enteredBy });

      // 5. Delete related repayments (none with a repayment entry, checked above)
      await tx.repayment.deleteMany({
        where: { loanId: id },
      });

      // 6. Delete payment schedules
      await tx.paymentSchedule.deleteMany({
        where: { loanId: id },
      });

      // 7. Delete the loan itself (its top-ups cascade; the ledger links of its entries are set to
      //    NULL by the foreign keys, the reversal pairs stay)
      await tx.loan.delete({
        where: { id },
      });

      return {
        reversedTransactionIds: reversals.map((r) => r.reversesId as number),
        documentChargeWarning,
        documentChargeCandidateIds,
      };
    });

    const { reversedTransactionIds, documentChargeWarning, documentChargeCandidateIds } = transactionData;
    if (documentChargeWarning) {
      // Optional fields (the loans pages show the warning): the loan is gone and its disbursement
      // reversed; the charge entry needs a person.
      return NextResponse.json({
        message: "Loan deleted successfully",
        reversedTransactionIds,
        documentChargeWarning,
        ...(documentChargeCandidateIds ? { documentChargeCandidateIds } : {}),
      });
    }
    return NextResponse.json({ message: "Loan deleted successfully", reversedTransactionIds });
  } catch (error) {
    if (error instanceof RecoveryError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(toPublicLedgerError(error), "Delete loan", "Failed to delete loan");
  }
}

/**
 * Deletes a repayment. Its LOAN_REPAYMENT entry (the direct transactionId link) is not deleted: it
 * gets a reversal in the same audited transaction, then the repayment goes.
 */
async function deleteRepayment(request: NextRequest, id: number, currentUserId: number) {
    try {
        const body = await request.json();
        const ctx = await auditContext(request, "repayment.delete");
        const missingReason = requireDeleteReason(ctx);
        if (missingReason) return missingReason;
        const reason = ctx.reason!.trim();
        const response = await prisma.$transaction(async (tx) => {
          await lockPartnerBalances(tx, currentUserId);
          await setAuditContext(tx, ctx);
          const loanId = id;
          const repaymentId = body.repaymentId;

          if (!repaymentId) {
              return NextResponse.json({ error: "Repayment ID is required" }, { status: 400 });
          }

          // --- OPTIMIZED DELETION LOGIC ---
          // First, get the repayment details outside the transaction
          const repaymentToDelete = await tx.repayment.findUnique({
              where: { id: repaymentId },
              include: {
                  loan: true,
                  transaction: {
                      select: {
                          id: true,
                          date: true,
                          createdAt: true
                      }
                  }
              },
          });

          if (!repaymentToDelete || repaymentToDelete.loan.createdById !== currentUserId || repaymentToDelete.loanId !== loanId) {
              throw new PublicError("Repayment not found", 404);
          }
          if (repaymentToDelete.loan.nonRecoverableAt || repaymentToDelete.paymentType === 'RECOVERY') {
              return NextResponse.json({ error: 'Use Reverse Receipt for recovery corrections. Loans with recovery history cannot use ordinary repayment deletion.' }, { status: 409 });
          }

          // 1. Reverse the repayment's ledger entry (refused, with nothing written, for an old entry type)
          const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get("x-active-partner"));
          const reversals = await reverseRecordEntries(tx, currentUserId, {
              ids: [repaymentToDelete.transactionId],
              label: `repayment #${repaymentId}`,
          }, reason, { enteredBy });

          // 2. Delete the repayment itself
          await tx.repayment.delete({
              where: { id: repaymentId },
          });

          // Recalculate the loan before committing the deletion.
          const currentLoan = repaymentToDelete.loan;

          // Get remaining repayments after deletion
          const remainingRepayments = await tx.repayment.findMany({
              where: { loanId },
              select: { period: true, paymentType: true, amount: true, paidDate: true, principalComponent: true }
          });

          // Count completed periods (excluding interest-only payments)
          const completedPeriods = new Set(
              remainingRepayments
                  .filter(r => r.paymentType !== 'interestOnly')
                  .map(r => r.period)
          ).size;

          let newRemainingAmount: number;
          const topUps = await tx.loanTopUp.findMany({ where: { loanId }, ...topUpTermsQuery() });
          if (topUps.length > 0) {
              // A loan with top-ups: its amount grew part-way, so the from-scratch rules below (which
              // spread the whole amount over every period) do not apply. Weekly: no interest, every
              // payment is principal. Reducing balance: replay the history in date order. Monthly:
              // give back the principal part of the deleted payment (its amount less the monthly
              // interest in effect for it: the terms on its date, lib/loanTerms).
              const kind = loanKind(currentLoan);
              if (kind === "weekly") {
                  newRemainingAmount = weeklyRemainingFromPayments(currentLoan.amount, remainingRepayments);
              } else if (kind === "reducing") {
                  const original = currentLoan.amount - topUps.reduce((sum, t) => sum + t.amount, 0);
                  newRemainingAmount = reducingRemainingByReplay(original, currentLoan.interestPercentage || 0, topUps, remainingRepayments);
              } else {
                  const principalBack = repaymentToDelete.paymentType === "interestOnly"
                      ? 0
                      : Math.max(0, repaymentToDelete.amount - termsForRepayment(currentLoan, topUps, repaymentToDelete).interestRate);
                  newRemainingAmount = round2(Math.min(currentLoan.amount, currentLoan.remainingAmount + principalBack));
              }
          } else if (currentLoan.loanType === "Weekly") {
              // For weekly loans: remaining = original amount - (completed periods / (total periods - 1)) * original amount
              const progressRatio = completedPeriods / (currentLoan.duration - 1);
              const paidAmount = progressRatio * currentLoan.amount;
              newRemainingAmount = Math.max(0, currentLoan.amount - paidAmount);
          } else if (currentLoan.loanType === "Reducing Balance") {
              // Reducing Balance: recalculate from original amount minus all principal reductions
              const monthlyInterestRate = (currentLoan.interestPercentage || 0) / 100 / 12;
              // Cannot accurately recalculate Reducing Balance from repayments alone (each period's interest
              // depends on prior balance), so fall back to period-count ratio for deletion
              const progressRatio = completedPeriods / currentLoan.duration;
              newRemainingAmount = Math.max(0, currentLoan.amount - progressRatio * currentLoan.amount);
          } else {
              // For monthly loans: recalculate from actual amounts paid.
              // Each regular repayment reduces principal by (amount - fixed interest rate).
              const regularRepayments = remainingRepayments.filter(r => r.paymentType !== 'interestOnly');
              const totalPrincipalPaid = regularRepayments.reduce(
                  (sum, r) => sum + Math.max(0, r.amount - (currentLoan.interestRate || 0)),
                  0
              );
              newRemainingAmount = Math.max(0, currentLoan.amount - totalPrincipalPaid);
          }

          const newDuration = repaymentToDelete.paymentType === "INTEREST_ONLY"
              ? Math.max(1, currentLoan.duration - 1)
              : currentLoan.duration;

          // Check if all periods are completed OR remaining balance is zero to determine status
          // Ordinary deletion is refused above for loans with recovery history, so the long-standing
          // rules apply: a repayment recorded against a period settles that period.
          const allPeriodsCompleted = Array.from({ length: newDuration }, (_, i) => i + 1).every(period =>
            remainingRepayments.some(r => r.period === period && r.paymentType !== 'interestOnly'));
          const newStatus = (allPeriodsCompleted || newRemainingAmount <= 0) ? "Completed" : "Active";

          // Same inputs the pre-transaction code used: the loan as it was before this update, plus the remaining repayments.
          const nextPaymentDate = computeNextPaymentDate({ ...currentLoan, repayments: remainingRepayments });
          const { overdueAmount, missedPayments } = computeOverdueFromRepayments({ ...currentLoan, topUps }, remainingRepayments);

          // Save the recalculated loan state in the same transaction.
          await tx.loan.update({
              where: { id: loanId },
              data: {
                  remainingAmount: newRemainingAmount,
                  duration: newDuration,
                  status: newStatus,
                  nextPaymentDate,
                  overdueAmount,
                  missedPayments,
              },
          });

          return NextResponse.json({
              message: 'Repayment deleted successfully',
              reversedTransactionIds: reversals.map((r) => r.reversesId as number),
          });
          // READ COMMITTED on purpose (see addRepayment): the lock serialises the ledger writers.
        }, { timeout: 15000 });
        return response;

    } catch (error) {
        return errorResponse(toPublicLedgerError(error), "Delete repayment", "Failed to delete repayment");
    }
}

// Handler for updating overdue amount for a loan
async function updateOverdue(
  request: NextRequest,
  id: number,
  currentUserId: number
) {
  try {
    // Check if the loan exists and belongs to the current user
    const loan = await prismaAny.loan.findUnique({
      where: { id },
      select: { createdById: true },
    });

    if (!loan) {
      return NextResponse.json({ error: "Loan not found" }, { status: 404 });
    }

    // Check if the current user is the owner
    if (loan.createdById !== currentUserId) {
      return NextResponse.json(
        { error: "You do not have permission to update this loan" },
        { status: 403 }
      );
    }

    // Update the overdue amount
    const result = await updateOverdueAmountFromRepayments(id);

    return NextResponse.json(result);
  } catch (error) {
    console.error("Error updating overdue amount:", error);
    return NextResponse.json(
      { error: "Failed to update overdue amount" },
      { status: 500 }
    );
  }
}

// Handler for updating overdue amounts for all loans
async function updateAllOverdue(request: NextRequest, currentUserId: number) {
  try {
    // Get all active loans for the current user
    const loans = await prismaAny.loan.findMany({
      where: {
        status: "Active",
        createdById: currentUserId,
      },
      select: { id: true },
    });

    // Update overdue amount for each loan
    const results = await Promise.all(
      loans.map(async (loan: any) => {
        try {
          const result = await updateOverdueAmountFromRepayments(loan.id);
          return { loanId: loan.id, ...result, success: true };
        } catch (error) {
          console.error(
            `Error updating overdue amount for loan ${loan.id}:`,
            error
          );
          return {
            loanId: loan.id,
            success: false,
            error: "Failed to update overdue amount",
          };
        }
      })
    );

    return NextResponse.json({
      totalLoans: loans.length,
      updatedLoans: results.filter((r: any) => r.success).length,
      results,
    });
  } catch (error) {
    console.error("Error updating all overdue amounts:", error);
    return NextResponse.json(
      { error: "Failed to update overdue amounts" },
      { status: 500 }
    );
  }
}
