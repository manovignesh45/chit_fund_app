import { NextRequest, NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import prisma from '../../../../lib/prisma';
import { getCurrentUserId, getActorUserId } from '../../../../lib/auth';
import { TRANSACTION_TYPES_CONFIG } from '../../../../config/config';
import { appendEntry, lockPartnerBalances } from '../../../../lib/ledger';
import { resolveEnteredBy, reverseRecordEntries, toPublicLedgerError } from '../../../../lib/ledger/deletes';
import { calculateChitFundOutsideAmount } from '../../../../lib/financialUtils';
import { calculateChitProfitReconciliation } from '../../../../lib/chitCommission';
import { autoUpdateCurrentMonths, invalidateCurrentMonths } from '../../../../lib/timeUtils';
import { notifyOtherAdmins, getActorName } from '../../../../lib/notifications';
import { BalancePaymentError, planBalancePayment } from '../../../../lib/contributionBalance';
import { parseListParams, type SortTarget } from '../../../../lib/list/server';
import { buildMeta, MAX_PAGE_SIZE } from '../../../../lib/list/types';
import { PublicError, assertNotStale, errorResponse, staleRecordError } from '../../../../lib/apiError';
import { auditContext } from '../../../../lib/audit/context';
import { requireDeleteReason, requireEditReason } from '../../../../lib/audit/reason';
import { correctRecordLedger, sameMoney, utcDay } from '../../../../lib/ledger/edits';
import { setAuditContext, withAudit } from '../../../../lib/audit/withAudit';

// Use ISR with a 5-minute revalidation period
export const revalidate = 300; // 5 minutes

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || 'list';
    const id = searchParams.get('id') ? parseInt(searchParams.get('id')!) : null;
    const memberId = searchParams.get('memberId') ? parseInt(searchParams.get('memberId')!) : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    // Auto-update current month for all active chit funds and loans
    await autoUpdateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case 'list':
        return await getChitFundsList(request, currentUserId);
      case 'summary':
        return await getChitFundsSummary(currentUserId);
      case 'detail':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await getChitFundDetail(request, id, currentUserId);
      case 'members':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await getChitFundMembers(request, id, currentUserId);
      case 'member-detail':
        if (!id || !memberId) {
          return NextResponse.json(
            { error: 'Chit fund ID and member ID are required' },
            { status: 400 }
          );
        }
        return await getMemberDetail(request, id, memberId, currentUserId);
      case 'contributions':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await getContributions(request, id, memberId, currentUserId);
      case 'auctions':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await getAuctions(request, id, currentUserId);
      case 'export':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await exportChitFund(request, id, currentUserId);
      default:
        return NextResponse.json(
          { error: 'Invalid action' },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error('Error in chit funds API:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || 'create';
    const id = searchParams.get('id') ? parseInt(searchParams.get('id')!) : null;
    const memberId = searchParams.get('memberId') ? parseInt(searchParams.get('memberId')!) : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }
    // A write can change which period a chit fund is in.
    invalidateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case 'create':
        return await createChitFund(request, currentUserId);
      case 'add-member':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await addMember(request, id, currentUserId);
      case 'add-contribution':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await addContribution(request, id, currentUserId);
      case 'pay-contribution-balance':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await payContributionBalance(request, id, currentUserId);
      case 'add-auction':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await addAuction(request, id, currentUserId);
      default:
        return NextResponse.json(
          { error: 'Invalid action' },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error('Error in chit funds API:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || 'update';
    const id = searchParams.get('id') ? parseInt(searchParams.get('id')!) : null;
    const memberId = searchParams.get('memberId') ? parseInt(searchParams.get('memberId')!) : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    if (!currentUserId) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }
    // A write can change which period a chit fund is in.
    invalidateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case 'update':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await updateChitFund(request, id, currentUserId);
      case 'update-member':
        if (!id || !memberId) {
          return NextResponse.json(
            { error: 'Chit fund ID and member ID are required' },
            { status: 400 }
          );
        }
        return await updateMember(request, id, memberId, currentUserId);
      case 'update-contribution':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await updateContribution(request, id, currentUserId);
      case 'update-auction':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await updateAuction(request, id, currentUserId);
      default:
        return NextResponse.json(
          { error: 'Invalid action' },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error('Error in chit funds API:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || 'delete';
    const id = searchParams.get('id') ? parseInt(searchParams.get('id')!) : null;
    const memberId = searchParams.get('memberId') ? parseInt(searchParams.get('memberId')!) : null;

    // Get the current user ID
    const currentUserId = await getCurrentUserId(request);
    console.log("id, memberId, currentUserId->", id, memberId, currentUserId)
    if (!currentUserId) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }
    // A write can change which period a chit fund is in.
    invalidateCurrentMonths(currentUserId);

    // Route to the appropriate handler based on the action
    switch (action) {
      case 'delete':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await deleteChitFund(request, id, currentUserId);
      case 'delete-member':
        if (!id || !memberId) {
          return NextResponse.json(
            { error: 'Chit fund ID and member ID are required' },
            { status: 400 }
          );
        }
        return await deleteMember(request, id, memberId, currentUserId);
      case 'remove-member':
        if (!id || !memberId) {
          return NextResponse.json(
            { error: 'Chit fund ID and member ID are required' },
            { status: 400 }
          );
        }
        return await removeMemberFromChitFund(request, id, memberId, currentUserId);
      case 'delete-contribution':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await deleteContribution(request, id, currentUserId);
      case 'delete-auction':
        if (!id) {
          return NextResponse.json(
            { error: 'Chit fund ID is required' },
            { status: 400 }
          );
        }
        return await deleteAuction(request, id, currentUserId);
      default:
        return NextResponse.json(
          { error: 'Invalid action' },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error('Error in chit funds API:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }
}

// List-contract sort keys for the chit funds list: stored columns, plus the member count
// (Postgres counts it in the same query). Anything else in ?sort= is ignored.
const CHIT_FUND_SORTS: Record<string, SortTarget> = {
  name: 'name',
  totalAmount: 'totalAmount',
  monthlyContribution: 'monthlyContribution',
  duration: 'duration',
  currentMonth: 'currentMonth',
  startDate: 'startDate',
  status: 'status',
  createdAt: 'createdAt',
  // Funds without a next auction date go last in both directions.
  nextAuctionDate: (order) => ({ nextAuctionDate: { sort: order, nulls: 'last' } }),
  members: (order) => ({ members: { _count: order } }),
};
const CHIT_FUND_SEARCH = ['name'] as const;

/** What the completion rules below need from a fund (a slim select, or the full row). */
interface FundCompletionInput {
  id: number;
  status: string;
  startDate: Date;
  duration: number;
  _count: { members: number; auctions: number; contributions: number };
}

const FUND_COUNTS = { _count: { select: { members: true, auctions: true, contributions: true } } } as const;

/**
 * The rules that decide whether a fund is really finished (unchanged from before; they only
 * moved out of getChitFundsList so the list can apply them to a slim candidate set or to
 * one page of rows).
 *
 * Sum of still-outstanding contribution balances, per chit fund (a contribution row with a
 * partial balance whose balancePaymentStatus is 'Paid' has already been settled through a
 * separate payment, so it doesn't count as outstanding).
 */
async function fundCompletionRules(funds: FundCompletionInput[]) {
  const pendingBalanceByFund = new Map<number, number>();
  if (funds.length > 0) {
    const pendingBalances = await prisma.contribution.groupBy({
      by: ['chitFundId'],
      where: {
        chitFundId: { in: funds.map(cf => cf.id) },
        balance: { gt: 0 },
        balancePaymentStatus: { not: 'Paid' },
      },
      _sum: { balance: true },
    });
    for (const row of pendingBalances) {
      pendingBalanceByFund.set(row.chitFundId, row._sum.balance || 0);
    }
  }

  // How many of the fund's months have actually started yet, by calendar date — mirrors
  // the same month-visibility rule the Contributions tab uses, so "all caught up" here
  // means the same thing it means there.
  const visibleMonths = (cf: FundCompletionInput) => {
    const start = new Date(cf.startDate);
    const now = new Date();
    let maxVisibleMonth = 0;
    for (let month = 1; month <= cf.duration; month++) {
      const monthStart = new Date(start);
      monthStart.setMonth(monthStart.getMonth() + (month - 1));
      monthStart.setDate(1);
      if (monthStart <= now) {
        maxVisibleMonth = month;
      } else {
        break;
      }
    }
    return maxVisibleMonth;
  };

  // Compare against the actual number of Member rows added (_count.members), not the
  // membersCount field — on older chit funds that field was left mirroring `duration`
  // and doesn't reflect who was actually enrolled.
  const isPayoutComplete = (cf: FundCompletionInput) =>
    cf._count.members > 0 && cf._count.auctions >= cf._count.members;

  const isContributionsComplete = (cf: FundCompletionInput) =>
    cf._count.members > 0 &&
    cf._count.contributions >= cf._count.members * visibleMonths(cf) &&
    (pendingBalanceByFund.get(cf.id) || 0) <= 0;

  const isFundComplete = (cf: FundCompletionInput) => isPayoutComplete(cf) && isContributionsComplete(cf);

  /** The ?status= rule for 'Active' / 'Completed' (other statuses filter in the database). */
  const matchesStatus = (cf: FundCompletionInput, status: string) =>
    status === 'Active'
      ? cf.status === 'Active' && !isFundComplete(cf)
      : cf.status === 'Completed' || isFundComplete(cf);

  return { isContributionsComplete, matchesStatus };
}

// Handler for getting chit funds list
//
// With ?sort= (the list page always sends one), one page is loaded, sorted and searched in
// the database, with the id tiebreaker. 'Active'/'Completed' need the completion rules (they
// cannot be expressed on stored columns), so for those two the candidates are first read as
// a slim select (ids, status, dates and counts), filtered with the same rules as before, and
// only the requested page is then loaded in full.
// Optional list-contract params: q (name), sort, order. Without them the rows, their order
// and every legacy key are what this handler returned before; `meta` is added alongside.
async function getChitFundsList(request: NextRequest, currentUserId: number) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const pageSize = Math.min(parseInt(searchParams.get('pageSize') || '10'), MAX_PAGE_SIZE);
  const status = searchParams.get('status') || null;
  const list = parseListParams(searchParams, { sortable: CHIT_FUND_SORTS, searchable: CHIT_FUND_SEARCH });

  // Validate pagination parameters
  const validPage = page > 0 ? page : 1;
  const validPageSize = pageSize > 0 ? pageSize : 10;

  // Calculate skip value for pagination
  const skip = (validPage - 1) * validPageSize;

  // Build where clause for filtering
  const where: any = {
    // Only show chit funds created by the current user
    createdById: currentUserId,
    ...(list.searchWhere ?? {}),
  };

  // 'Upcoming' (and any other status not handled below) is a plain lifecycle flag,
  // so it can be filtered directly in the database.
  if (status && status !== 'Active' && status !== 'Completed') {
    where.status = status;
  }
  const orderBy: any = list.orderBy ?? { createdAt: 'desc' };

  let totalCount: number;
  let pageRows: Awaited<ReturnType<typeof loadFundsPage>>;
  let rules: Awaited<ReturnType<typeof fundCompletionRules>>;

  if (status === 'Active' || status === 'Completed') {
    // 'Active'/'Completed' can't be filtered by the stored status field alone: duration
    // and membersCount are independent in this app, so a fund can reach its last month
    // (or have its status auto-flipped) before every member has actually received an
    // auction payout or paid every contribution, and vice versa. Whether the fund is
    // actually finished is the real signal, so read slim candidates and split them in JS.
    const candidates = await prisma.chitFund.findMany({
      where,
      select: { id: true, status: true, startDate: true, duration: true, ...FUND_COUNTS },
      orderBy,
    });
    rules = await fundCompletionRules(candidates);
    const matching = candidates.filter(cf => rules.matchesStatus(cf, status));
    totalCount = matching.length;
    const pageIds = matching.slice(skip, skip + validPageSize).map(cf => cf.id);
    pageRows = await loadFundsPage({ id: { in: pageIds } }, undefined, undefined, undefined);
    const position = new Map(pageIds.map((id, i) => [id, i]));
    pageRows.sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  } else if (!list.orderBy) {
    // No ?sort= (legacy callers): the query this handler always ran, sliced in JS. A LIMIT
    // query may order rows with equal createdAt differently, so it is used only with a sort,
    // which always carries the id tiebreaker.
    const all = await loadFundsPage(where, orderBy, undefined, undefined);
    totalCount = all.length;
    pageRows = all.slice(skip, skip + validPageSize);
    rules = await fundCompletionRules(pageRows);
  } else {
    [totalCount, pageRows] = await Promise.all([
      prisma.chitFund.count({ where }),
      loadFundsPage(where, orderBy, skip, validPageSize),
    ]);
    rules = await fundCompletionRules(pageRows);
  }

  // hasPendingContribution flags rows for a list-page indicator dot — any contribution due
  // so far (by calendar date) that hasn't been fully collected yet, not just the current month.
  const chitFunds = pageRows.map(cf => ({
    ...cf,
    hasPendingContribution: !rules.isContributionsComplete(cf),
  }));

  return NextResponse.json({
    chitFunds,
    totalCount,
    page: validPage,
    pageSize: validPageSize,
    totalPages: Math.ceil(totalCount / validPageSize),
    meta: buildMeta({ page: validPage, pageSize: validPageSize, totalCount, sort: list.sort, order: list.order, q: list.q }),
  });
}

/** Full list rows (scalar columns + counts), as the list has always returned them. */
function loadFundsPage(where: any, orderBy: any, skip: number | undefined, take: number | undefined) {
  return prisma.chitFund.findMany({
    where,
    include: FUND_COUNTS,
    ...(orderBy ? { orderBy } : {}),
    ...(skip !== undefined ? { skip } : {}),
    ...(take !== undefined ? { take } : {}),
  });
}

// Handler for the chit funds page's key figures (action=summary). The same figures the page
// used to build from three list requests (status=Active pageSize=1, status=Upcoming
// pageSize=1, status=Active pageSize=500): active and upcoming counts with the list's own
// status rules, and the Active funds' member and value totals (a member total of 0 falls
// back to membersCount, as the page did).
async function getChitFundsSummary(currentUserId: number) {
  const where = { createdById: currentUserId };
  const [candidates, upcoming] = await Promise.all([
    prisma.chitFund.findMany({
      where,
      select: { id: true, status: true, startDate: true, duration: true, totalAmount: true, membersCount: true, ...FUND_COUNTS },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.chitFund.count({ where: { ...where, status: 'Upcoming' } }),
  ]);
  const rules = await fundCompletionRules(candidates);
  const active = candidates.filter(cf => rules.matchesStatus(cf, 'Active'));
  return NextResponse.json({
    active: active.length,
    upcoming,
    totalMembers: active.reduce((sum, f) => sum + (f._count?.members || f.membersCount || 0), 0),
    totalValue: active.reduce((sum, f) => sum + (f.totalAmount || 0), 0),
  });
}

// Handler for getting a single chit fund
async function getChitFundDetail(request: NextRequest, id: number, currentUserId: number) {
  // Check if the chit fund exists and get all related data for calculations
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
    include: {
      _count: {
        select: {
          members: true,
          contributions: true,
          auctions: true
        }
      },
      fixedAmounts: {
        orderBy: {
          month: 'asc',
        },
      },
      // Template provenance (name only) — for the "Template / Custom (Legacy)" label
      template: {
        select: { id: true, name: true },
      },
      // Include contributions and auctions for financial calculations
      contributions: {
        select: {
          id: true,
          amount: true,
          month: true,
          paidDate: true,
          memberId: true
        }
      },
      auctions: {
        select: {
          id: true,
          amount: true,
          month: true,
          date: true,
          winnerId: true
        }
      },
      members: true
    }
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to view this chit fund' },
      { status: 403 }
    );
  }

  // Calculate next auction date if not set and chit fund is active
  if (!chitFund.nextAuctionDate && chitFund.status === 'Active' && chitFund.currentMonth < chitFund.duration) {
    const startDate = new Date(chitFund.startDate);
    const nextAuctionDate = new Date(startDate);
    nextAuctionDate.setMonth(startDate.getMonth() + chitFund.currentMonth);
    chitFund.nextAuctionDate = nextAuctionDate;
  }

  // Calculate derived financial fields
  // Calculate cash inflow and outflow
  const cashInflow = chitFund.contributions.reduce((sum, contribution) => sum + contribution.amount, 0);
  const cashOutflow = chitFund.auctions.reduce((sum, auction) => sum + auction.amount, 0);

  // Profit and its cash reconciliation: profit = netCash + winnersStillOwe − heldForUnpaid
  // + pendingPayouts. The helper counts the same auctions as calculateChitFundProfitUpToCurrentMonth.
  const { profit: totalProfit, netCash, winnersStillOwe, heldForUnpaid, pendingPayouts } =
    calculateChitProfitReconciliation(chitFund, chitFund.contributions, chitFund.auctions);

  // Calculate outside amount using the same utility function as frontend
  const outsideAmount = calculateChitFundOutsideAmount(chitFund, chitFund.contributions, chitFund.auctions);

  // Add the derived fields to the response
  const responseData = {
    ...chitFund,
    derivedFields: {
      totalProfit,
      cashInflow,
      cashOutflow,
      outsideAmount,
      netCash,
      winnersStillOwe,
      heldForUnpaid,
      pendingPayouts
    }
  };

  return NextResponse.json(responseData);
}

// List-contract sort keys for a fund's members: stored columns only (the missed-contribution
// and pending-amount figures are computed below, so they cannot be sorted in SQL).
const CHIT_MEMBER_SORTS: Record<string, SortTarget> = {
  name: (order) => ({ globalMember: { name: order } }),
  contact: (order) => ({ globalMember: { contact: order } }),
  joinDate: 'joinDate',
  contribution: 'contribution',
};
const CHIT_MEMBER_SEARCH = ['globalMember.name', 'globalMember.contact'] as const;

// Handler for getting members of a chit fund.
// Optional list-contract params (q, sort, order, auction=won|notwon) filter and order in SQL and
// add `meta` next to the legacy keys. `all=1` returns every member of the fund on one page
// (the auctions page needs all of them to know who can still win; a fund has tens of members,
// and the per-member figures below already read every contribution of the fund).
// With none of these params the handler runs exactly the query it always ran.
async function getChitFundMembers(request: NextRequest, id: number, currentUserId: number) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const pageSize = Math.min(parseInt(searchParams.get('pageSize') || '20'), MAX_PAGE_SIZE);
  const all = searchParams.get('all') === '1';
  const list = parseListParams(searchParams, { sortable: CHIT_MEMBER_SORTS, searchable: CHIT_MEMBER_SEARCH, filters: ['auction'] });
  const auctionFilter = list.filters.auction === 'won' || list.filters.auction === 'notwon' ? list.filters.auction : null;
  const withMeta = !!(list.q || list.sort || searchParams.has('order') || auctionFilter);

  // Validate pagination parameters
  const validPage = all ? 1 : page > 0 ? page : 1;
  const requestedPageSize = pageSize > 0 ? pageSize : 10;

  // Calculate skip value for pagination
  const skip = (validPage - 1) * requestedPageSize;

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to view this chit fund' },
      { status: 403 }
    );
  }

  const memberWhere: any = {
    chitFundId: id,
    ...(list.searchWhere ?? {}),
    ...(auctionFilter === 'won' ? { auctions: { some: {} } } : auctionFilter === 'notwon' ? { auctions: { none: {} } } : {}),
  };

  // Get total count for pagination
  const totalCount = await prisma.member.count({
    where: memberWhere,
  });
  const validPageSize = all ? Math.max(totalCount, 1) : requestedPageSize;

  // Get paginated members for this chit fund
  const members = await prisma.member.findMany({
    where: memberWhere,
    include: {
      globalMember: true,
      _count: {
        select: { contributions: true },
      },
      auctions: {
        select: {
          id: true,
          month: true,
        },
        take: 1, // We only need to know if they won any auction
      },
    },
    orderBy: list.orderBy ?? { joinDate: 'asc' },
    ...(all ? {} : { skip, take: validPageSize }),
  });

  // Get all contributions for this chit fund with balance information
  const allContributions = await prisma.contribution.findMany({
    where: { chitFundId: id },
    select: {
      memberId: true,
      month: true,
      balance: true,
    },
  });

  // Transform the data to include auction information and calculate missed contributions
  const transformedMembers = await Promise.all(members.map(async member => {
    const wonAuction = member.auctions && member.auctions.length > 0 ? member.auctions[0] : null;

    // Get contributions for this member
    const memberContributions = allContributions.filter(c => c.memberId === member.id);

    // Calculate missed contributions (only for active chit funds)
    let missedContributions = 0;
    let pendingAmount = 0;

    if (chitFund.status === 'Active') {
      // Current month of the chit fund minus the number of contributions made
      const currentMonth = chitFund.currentMonth;
      const contributionMonths = memberContributions.map(c => c.month);

      // Count how many months from 1 to currentMonth are missing in contributionMonths
      for (let month = 1; month <= currentMonth; month++) {
        if (!contributionMonths.includes(month)) {
          missedContributions++;
        }
      }

      // Calculate pending amount based on missed contributions
      pendingAmount = missedContributions * member.contribution;

      // Add any balance from partial payments
      for (const contribution of memberContributions) {
        if (contribution.balance && contribution.balance > 0) {
          pendingAmount += contribution.balance;
        }
      }
    }

    return {
      id: member.id,
      globalMemberId: member.globalMemberId,
      globalMember: member.globalMember,
      name: member.globalMember.name,
      contact: member.globalMember.contact,
      joinDate: member.joinDate,
      contribution: member.contribution,
      contributionsCount: member._count.contributions,
      auctionWon: wonAuction !== null,
      auctionMonth: wonAuction?.month || null,
      missedContributions: missedContributions,
      pendingAmount: pendingAmount,
    };
  }));

  // Create contribution map for frontend use (same format as contributions endpoint)
  const contributionMap = allContributions.map(contribution => ({
    memberId: contribution.memberId,
    month: contribution.month
  }));

  return NextResponse.json({
    members: transformedMembers,
    contributionMap: contributionMap,
    totalCount,
    page: validPage,
    pageSize: validPageSize,
    totalPages: Math.ceil(totalCount / validPageSize),
    // List metadata, only for list-contract requests (legacy callers get exactly the keys above).
    ...(withMeta ? { meta: buildMeta({ page: validPage, pageSize: validPageSize, totalCount, sort: list.sort, order: list.order, q: list.q }) } : {}),
  });
}

// Handler for getting a single member of a chit fund
async function getMemberDetail(request: NextRequest, id: number, memberId: number, currentUserId: number) {
  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to view this chit fund' },
      { status: 403 }
    );
  }

  // Get the member
  const member = await prisma.member.findFirst({
    where: {
      id: memberId,
      chitFundId: id,
    },
    include: {
      globalMember: true,
      contributions: {
        orderBy: { month: 'asc' },
      },
      auctions: {
        orderBy: { month: 'asc' },
      },
    },
  });

  if (!member) {
    return NextResponse.json(
      { error: 'Member not found or does not belong to this chit fund' },
      { status: 404 }
    );
  }

  return NextResponse.json(member);
}

// Handler for getting contributions of a chit fund
async function getContributions(request: NextRequest, id: number, memberId: number | null, currentUserId: number) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const pageSize = Math.min(parseInt(searchParams.get('pageSize') || '10'), MAX_PAGE_SIZE);

  // Validate pagination parameters
  const validPage = page > 0 ? page : 1;
  const validPageSize = pageSize > 0 ? pageSize : 10;

  // Calculate skip value for pagination
  const skip = (validPage - 1) * validPageSize;

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to view this chit fund' },
      { status: 403 }
    );
  }

  // Build where clause for filtering
  const where: any = { chitFundId: id };

  // If memberId is provided, filter by member
  if (memberId) {
    where.memberId = memberId;
  }

  // Get total count for pagination
  const totalCount = await prisma.contribution.count({
    where,
  });

  // Get paginated contributions
  const contributions = await prisma.contribution.findMany({
    where,
    include: {
      member: {
        include: {
          globalMember: true,
        },
      },
    },
    orderBy: [
      { month: 'desc' },
      { paidDate: 'desc' },
    ],
    skip,
    take: validPageSize,
  });

  // Get all members for this chit fund (needed for dropdowns and status tracking)
  const allMembers = await prisma.member.findMany({
    where: { chitFundId: id },
    include: {
      globalMember: true,
    },
    orderBy: { joinDate: 'asc' },
  });

  // Get ALL contributions for status checking (not paginated)
  // Note: We need ALL contributions for the chit fund, not filtered by memberId
  const allContributions = await prisma.contribution.findMany({
    where: { chitFundId: id }, // Only filter by chitFundId, not by memberId
    select: {
      id: true,
      memberId: true,
      month: true,
      amount: true,
      paidDate: true,
      balance: true, // Include balance for outstanding calculations
      balancePaymentStatus: true,
      balancePaymentDate: true,
      actualBalancePaymentDate: true,
    },
    orderBy: [
      { month: 'desc' },
      { paidDate: 'desc' },
    ],
  });

  return NextResponse.json({
    contributions, // Paginated contributions for display
    allContributions, // All contributions for status checking
    members: allMembers,
    totalCount,
    page: validPage,
    pageSize: validPageSize,
    totalPages: Math.ceil(totalCount / validPageSize)
  });
}

// Handler for exporting a chit fund
async function exportChitFund(request: NextRequest, id: number, currentUserId: number) {
  try {
    // Forward the request to the existing export API. That route records the 'export.chitfund'
    // audit event (from the same auth cookie), so none is recorded here; the client's user agent
    // and forwarding headers are passed on so the event describes the real client.
    const forwarded: Record<string, string> = { cookie: request.headers.get('cookie') || '' };
    for (const header of ['user-agent', 'x-forwarded-for', 'x-real-ip']) {
      const value = request.headers.get(header);
      if (value) forwarded[header] = value;
    }
    const response = await fetch(`${request.nextUrl.origin}/api/chit-funds/${id}/export`, {
      headers: forwarded,
    });

    if (!response.ok) {
      throw new Error(`Failed to export chit fund: ${response.status} ${response.statusText}`);
    }

    const data = await response.arrayBuffer();

    // Set response headers for file download
    return new NextResponse(data, {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': response.headers.get('Content-Disposition') || 'attachment; filename=chit_fund.xlsx'
      }
    });
  } catch (error) {
    console.error('Error in exportChitFund:', error);

    // If the error is that the export route doesn't exist, suggest using the direct route
    return NextResponse.json(
      {
        error: 'Failed to export chit fund',
        message: 'Please use the direct export route: /api/chit-funds/[id]/export'
      },
      { status: 500 }
    );
  }
}

// Handler for creating a chit fund
async function createChitFund(request: NextRequest, currentUserId: number) {
  const body = await request.json();

  // Validate required fields
  const requiredFields = ['name', 'totalAmount', 'monthlyContribution', 'duration', 'membersCount', 'startDate'];
  for (const field of requiredFields) {
    if (!body[field]) {
      return NextResponse.json(
        { error: `${field} is required` },
        { status: 400 }
      );
    }
  }

  // Validate fixed amounts if chit fund type is Fixed
  if (body.chitFundType === 'Fixed') {
    if (!body.fixedAmounts) {
      return NextResponse.json(
        { error: 'Fixed amounts are required for Fixed type chit funds' },
        { status: 400 }
      );
    }

    const duration = parseInt(body.duration);
    for (let i = 1; i <= duration; i++) {
      if (!body.fixedAmounts[i] || isNaN(Number(body.fixedAmounts[i])) || Number(body.fixedAmounts[i]) <= 0) {
        return NextResponse.json(
          { error: `Fixed amount for month ${i} is required and must be a valid positive number` },
          { status: 400 }
        );
      }
    }
  }

  // Optional: link this fund to a template (provenance pointer only — the fund keeps
  // its own physical columns, so the template is never read at runtime).
  let templateId: number | null = null;
  if (body.templateId) {
    const template = await prisma.chitFundTemplate.findUnique({
      where: { id: Number(body.templateId) },
    });
    if (!template || template.createdById !== currentUserId) {
      return NextResponse.json({ error: 'Invalid template' }, { status: 400 });
    }
    templateId = template.id;
  }

  // Create the chit fund and its fixed amounts in one audited transaction.
  const ctx = await auditContext(request, 'chitfund.create');
  const chitFund = await withAudit(ctx, async (tx) => {
    const created = await tx.chitFund.create({
      data: {
        name: body.name,
        totalAmount: parseFloat(body.totalAmount),
        monthlyContribution: parseFloat(body.monthlyContribution),
        firstMonthContribution: body.firstMonthContribution ? parseFloat(body.firstMonthContribution) : null,
        duration: parseInt(body.duration),
        membersCount: parseInt(body.membersCount),
        status: body.status || 'Active',
        startDate: new Date(body.startDate),
        nextAuctionDate: body.nextAuctionDate ? new Date(body.nextAuctionDate) : null,
        description: body.description || null,
        chitFundType: body.chitFundType || 'Auction',
        // Set the creator
        createdById: currentUserId,
        // Provenance link (nullable) — set only when instantiated from a template
        templateId,
      }
    });

    // Create fixed amounts if chit fund type is Fixed
    if (body.chitFundType === 'Fixed' && body.fixedAmounts) {
      const duration = parseInt(body.duration);
      const fixedAmountRecords = [];

      for (let i = 1; i <= duration; i++) {
        fixedAmountRecords.push({
          chitFundId: created.id,
          month: i,
          amount: parseFloat(body.fixedAmounts[i]),
        });
      }

      await tx.chitFundFixedAmount.createMany({
        data: fixedAmountRecords,
      });
    }
    return created;
  });

  const actorUserId = (await getActorUserId(request)) ?? currentUserId;
  const actorName = await getActorName(actorUserId);
  await notifyOtherAdmins({
    actorId: actorUserId,
    type: 'chit_fund_created',
    title: 'New Chit Fund',
    message: `${actorName} created chit fund "${chitFund.name}"`,
    link: `/chit-funds/${chitFund.id}`,
  });

  return NextResponse.json(chitFund, { status: 201 });
}

// Handler for adding a member to a chit fund
async function addMember(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  // Check if we're using a global member or creating a new one
  if (body.globalMemberId) {
    // Using existing global member

    // Check if the global member exists and belongs to this account's data
    const globalMemberId = parseInt(body.globalMemberId);
    const globalMember = Number.isFinite(globalMemberId)
      ? await prisma.globalMember.findFirst({
          where: { id: globalMemberId, createdById: currentUserId },
        })
      : null;

    if (!globalMember) {
      return NextResponse.json(
        { error: 'Global member not found' },
        { status: 404 }
      );
    }

    // Check if the member is already in this chit fund
    const existingMembership = await prisma.member.findFirst({
      where: {
        globalMemberId: globalMember.id,
        chitFundId: id,
      },
    });

    if (existingMembership) {
      return NextResponse.json(
        { error: 'This member is already part of this chit fund' },
        { status: 400 }
      );
    }

    // Create the member
    const ctx = await auditContext(request, 'chitfund.member.add');
    const member = await withAudit(ctx, (tx) => tx.member.create({
      data: {
        globalMemberId: globalMember.id,
        chitFundId: id,
        joinDate: new Date(),
        contribution: body.contribution || chitFund.monthlyContribution,
      },
      include: {
        globalMember: true,
      },
    }));

    return NextResponse.json(member, { status: 201 });
  } else {
    // Creating a new member from scratch

    // Validate required fields
    const requiredFields = ['name', 'contact'];
    for (const field of requiredFields) {
      if (!body[field]) {
        return NextResponse.json(
          { error: `${field} is required` },
          { status: 400 }
        );
      }
    }

    // Create the global member and the chit fund member in one audited transaction.
    const ctx = await auditContext(request, 'chitfund.member.add');
    const member = await withAudit(ctx, async (tx) => {
      // First create a global member
      const globalMember = await tx.globalMember.create({
        data: {
          name: body.name,
          contact: body.contact,
          email: body.email || null,
          address: body.address || null,
          notes: body.notes || null,
          createdById: currentUserId
        },
      });

      // Then create the chit fund member
      return tx.member.create({
        data: {
          globalMemberId: globalMember.id,
          chitFundId: id,
          joinDate: new Date(),
          contribution: body.contribution || chitFund.monthlyContribution,
        },
        include: {
          globalMember: true,
        },
      });
    });

    return NextResponse.json(member, { status: 201 });
  }
}

// Handler for adding a contribution to a chit fund
async function addContribution(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();

  // Get the active partner from request headers
  const activePartnerName = request.headers.get('x-active-partner') || 'Me';

  // Validate required fields
  const requiredFields = ['memberId', 'month', 'amount', 'paidDate'];
  for (const field of requiredFields) {
    if (!body[field]) {
      return NextResponse.json({ error: `${field} is required` }, { status: 400 });
    }
  }

  const chitFund = await prisma.chitFund.findUnique({ where: { id } });
  if (!chitFund || chitFund.createdById !== currentUserId) {
    return NextResponse.json({ error: 'Chit fund not found or permission denied' }, { status: 403 });
  }

  const member = await prisma.member.findFirst({
    where: { id: parseInt(body.memberId), chitFundId: id },
    include: { globalMember: true },
  });
  if (!member) {
    return NextResponse.json({ error: 'Member not found in this chit fund' }, { status: 404 });
  }

  const existingContribution = await prisma.contribution.findFirst({
    where: { memberId: parseInt(body.memberId), chitFundId: id, month: parseInt(body.month) },
  });
  if (existingContribution) {
    return NextResponse.json({ error: 'A contribution for this month already exists' }, { status: 400 });
  }

  const collector = await prisma.partner.findFirst({
    where: { name: activePartnerName, createdById: currentUserId, isActive: true },
  });
  if (!collector) {
    return NextResponse.json({ error: `Partner "${activePartnerName}" not found` }, { status: 404 });
  }

  console.log("month->", body.month)
  const expectedAmount = body.month === 1 ? chitFund.firstMonthContribution : chitFund.monthlyContribution;
  const paidAmount = parseFloat(body.amount);
  const isPartialPayment = paidAmount < expectedAmount;

  try {
    const contributionDate = new Date(body.paidDate);

    // One audited transaction, under the partner-balance lock: the contribution, its ledger entry
    // (appended by lib/ledger with its running balances, linked by contributionId), then the
    // contribution's 1:1 link to that entry.
    const ctx = await auditContext(request, 'contribution.create');
    const contribution = await withAudit(ctx, async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      const created = await tx.contribution.create({
        data: {
          memberId: parseInt(body.memberId),
          chitFundId: id,
          month: parseInt(body.month),
          amount: paidAmount,
          paidDate: contributionDate,
          notes: body.notes || null,
          balance: isPartialPayment ? expectedAmount - paidAmount : 0,
          balancePaymentStatus: isPartialPayment ? 'Pending' : null,
          collected_by_id: collector.id,
          entered_by_id: collector.id,
          createdById: currentUserId,
        },
      });
      const entry = await appendEntry(tx, currentUserId, {
        type: TRANSACTION_TYPES_CONFIG.CHIT_CONTRIBUTION,
        amount: paidAmount,
        date: contributionDate,
        note: `Chit contribution from ${member.globalMember.name} - ${chitFund.name} Month ${body.month}`,
        toPartnerId: collector.id,
        fromPartnerName: null,
        toPartnerName: null,
        enteredBy: collector.name,
        contributionId: created.id,
      });
      return tx.contribution.update({
        where: { id: created.id },
        data: { transactionId: entry.id },
        include: {
          collectedBy: true,
          enteredBy: true,
          member: { include: { globalMember: true } },
        },
      });
    });

    const actorUserId = (await getActorUserId(request)) ?? currentUserId;
    const actorName = await getActorName(actorUserId);
    const memberName = contribution.member?.globalMember?.name ?? 'a member';
    await notifyOtherAdmins({
      actorId: actorUserId,
      type: 'contribution',
      title: 'Chit Fund Contribution',
      message: `${actorName} recorded a contribution of ₹${paidAmount} from ${memberName}`,
      link: `/chit-funds/${id}/contributions`,
    });

    return NextResponse.json(contribution, { status: 201 });

  } catch (error) {
    return errorResponse(toPublicLedgerError(error), 'Create contribution', 'Failed to create contribution');
  }
}

// Prisma's default 5 second limit on an interactive transaction is too tight when the database is
// far from the app server (each statement is a network round trip), so allow these writes longer.
const BALANCE_WRITE_TRANSACTION = { maxWait: 10000, timeout: 20000 };

// Handler for paying part or all of a contribution's outstanding balance.
// The member's single row for the month is topped up, and the cash received is recorded as its
// own ledger entry (dated when it was received) linked back to that contribution.
async function payContributionBalance(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();
  const activePartnerName = request.headers.get('x-active-partner') || 'Me';

  const contributionId = Number(body?.contributionId);
  if (!Number.isSafeInteger(contributionId) || contributionId <= 0) {
    return NextResponse.json({ error: 'Contribution ID is required' }, { status: 400 });
  }

  const chitFund = await prisma.chitFund.findUnique({ where: { id } });
  if (!chitFund || chitFund.createdById !== currentUserId) {
    return NextResponse.json({ error: 'Chit fund not found or permission denied' }, { status: 403 });
  }

  const collector = await prisma.partner.findFirst({
    where: { name: activePartnerName, createdById: currentUserId, isActive: true },
  });
  if (!collector) {
    return NextResponse.json({ error: `Partner "${activePartnerName}" not found` }, { status: 404 });
  }

  try {
    // Read what does not need the lock before the transaction starts, so the transaction itself
    // stays short (every statement inside it is a round trip to the database).
    const target = await prisma.contribution.findFirst({
      where: { id: contributionId, chitFundId: id },
      select: { id: true, month: true, member: { select: { globalMember: { select: { name: true } } } } },
    });
    if (!target) throw new BalancePaymentError('Contribution not found in this chit fund', 404);
    const memberName = target.member.globalMember.name;
    const ctx = await auditContext(request, 'contribution.balance-payment');

    const amountPaid = await prisma.$transaction(async (tx) => {
      // Same lock the loan repayment writers take, so running balances are read and written in order
      // and two payments against one balance cannot both pass the check below.
      await lockPartnerBalances(tx, currentUserId);
      await setAuditContext(tx, ctx);

      // Re-read the amounts under the lock: this is the check that stops a balance being paid twice.
      const existing = await tx.contribution.findFirst({
        where: { id: contributionId, chitFundId: id },
        select: { id: true, amount: true, balance: true, balancePaymentStatus: true, paidDate: true },
      });
      if (!existing) throw new BalancePaymentError('Contribution not found in this chit fund', 404);

      const plan = planBalancePayment(existing, body.amount, body.paidDate);

      // The payment's own ledger entry, linked to the contribution (balanceContributionId and the
      // many-to-one contributionId); lib/ledger works out its running balances under the lock.
      await appendEntry(tx, currentUserId, {
        type: TRANSACTION_TYPES_CONFIG.CHIT_CONTRIBUTION,
        amount: plan.amount,
        date: plan.paidDate,
        note: `Chit contribution from ${memberName} - ${chitFund.name} Month ${target.month} (balance payment)`,
        toPartnerId: collector.id,
        fromPartnerName: null,
        toPartnerName: null,
        enteredBy: collector.name,
        balanceContributionId: existing.id,
        contributionId: existing.id,
      });

      await tx.contribution.update({
        where: { id: existing.id },
        data: {
          amount: plan.newAmount,
          balance: plan.newBalance,
          balancePaymentStatus: plan.balancePaymentStatus,
          actualBalancePaymentDate: plan.actualBalancePaymentDate,
        },
        select: { id: true },
      });
      return plan.amount;
    }, BALANCE_WRITE_TRANSACTION);

    // The payment is committed. Load the row with its relations for the response.
    const contribution = await prisma.contribution.findUnique({
      where: { id: contributionId },
      include: {
        collectedBy: true,
        enteredBy: true,
        member: { include: { globalMember: true } },
      },
    });

    const actorUserId = (await getActorUserId(request)) ?? currentUserId;
    const actorName = await getActorName(actorUserId);
    await notifyOtherAdmins({
      actorId: actorUserId,
      type: 'contribution',
      title: 'Chit Fund Contribution',
      message: `${actorName} recorded a balance payment of ₹${amountPaid} from ${memberName}`,
      link: `/chit-funds/${id}/contributions`,
    });

    return NextResponse.json(contribution);
  } catch (error) {
    if (error instanceof BalancePaymentError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(toPublicLedgerError(error), 'Record balance payment', 'Failed to record balance payment');
  }
}

// Handler for adding an auction to a chit fund
async function addAuction(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();

  // Get the active partner from request headers
  const activePartnerName = request.headers.get('x-active-partner') || 'Me';

  // Validate required fields
  const requiredFields = ['winnerId', 'month', 'amount', 'date'];
  for (const field of requiredFields) {
    if (!body[field]) {
      return NextResponse.json({ error: `${field} is required` }, { status: 400 });
    }
  }

  const chitFund = await prisma.chitFund.findUnique({ where: { id } });
  if (!chitFund || chitFund.createdById !== currentUserId) {
    return NextResponse.json({ error: 'Chit fund not found or permission denied' }, { status: 403 });
  }

  const winner = await prisma.member.findFirst({
    where: { id: parseInt(body.winnerId), chitFundId: id },
    include: { globalMember: true },
  });
  if (!winner) {
    return NextResponse.json({ error: 'Winner not found in this chit fund' }, { status: 404 });
  }
  
  const existingWinner = await prisma.auction.findFirst({
    where: { chitFundId: id, winnerId: parseInt(body.winnerId) },
  });
  if (existingWinner) {
    return NextResponse.json({ error: 'This member has already won an auction in this chit fund' }, { status: 400 });
  }

  const partner = await prisma.partner.findFirst({
    where: { name: activePartnerName, createdById: currentUserId, isActive: true },
  });
  if (!partner) {
    return NextResponse.json({ error: `Partner "${activePartnerName}" not found or inactive`}, { status: 404 });
  }

  try {
    const auctionDate = new Date(body.date);
    const auctionAmount = parseFloat(body.amount);

    // Use a transaction to ensure auction creation, its ledger entry and the chit fund update are
    // atomic, under the partner-balance lock (lib/ledger works out the entry's running balances).
    const ctx = await auditContext(request, 'auction.create');
    const [auction] = await prisma.$transaction(async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      await setAuditContext(tx, ctx);
      // 1. The auction, its AUCTION_PAYOUT entry (linked by auctionId), then the auction's 1:1
      //    link to that entry.
      const createdAuction = await tx.auction.create({
        data: {
          chitFundId: id,
          winnerId: parseInt(body.winnerId),
          month: parseInt(body.month),
          amount: auctionAmount,
          date: auctionDate,
          notes: body.notes || null,
          disbursed_by_id: partner.id,
          entered_by_id: partner.id,
        },
      });
      const entry = await appendEntry(tx, currentUserId, {
        type: TRANSACTION_TYPES_CONFIG.AUCTION_PAYOUT,
        amount: auctionAmount,
        date: auctionDate,
        note: `Auction payout to ${winner.globalMember.name} - ${chitFund.name} Month ${body.month}`,
        fromPartnerId: partner.id,
        fromPartnerName: null,
        toPartnerName: null,
        enteredBy: partner.name,
        auctionId: createdAuction.id,
      });
      const linkedAuction = await tx.auction.update({
        where: { id: createdAuction.id },
        data: { transactionId: entry.id },
        include: {
          winner: { include: { globalMember: true } },
        },
      });

      // 2. Update the chit fund's current month, and mark completed only once every
      // enrolled member has actually received an auction payout. Duration and the
      // actual number of members are independent in this app (multiple auctions can
      // share a month, and the membersCount field can go stale), so neither "month
      // reached duration" nor the membersCount field reliably signals the fund is done.
      const auctionMonth = parseInt(body.month);
      const [totalAuctions, totalMembers] = await Promise.all([
        tx.auction.count({ where: { chitFundId: id } }),
        tx.member.count({ where: { chitFundId: id } }),
      ]);
      await tx.chitFund.update({
        where: { id },
        data: {
          currentMonth: auctionMonth,
          ...(totalMembers > 0 && totalAuctions >= totalMembers && { status: 'Completed' }),
        },
      });

      return [linkedAuction];
    });

    const actorUserId = (await getActorUserId(request)) ?? currentUserId;
    const actorName = await getActorName(actorUserId);
    const winnerName = auction?.winner?.globalMember?.name ?? 'a member';
    await notifyOtherAdmins({
      actorId: actorUserId,
      type: 'auction',
      title: 'Chit Fund Auction',
      message: `${actorName} recorded an auction payout of ₹${body.amount} to ${winnerName}`,
      link: `/chit-funds/${id}/auctions`,
    });

    return NextResponse.json(auction, { status: 201 });
  } catch (error) {
    return errorResponse(toPublicLedgerError(error), 'Create auction', 'Failed to create auction');
  }
}

// Handler for updating a chit fund
async function updateChitFund(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  // Update the chit fund (and replace its fixed amounts) in one audited transaction.
  const ctx = await auditContext(request, 'chitfund.update');
  const updatedChitFund = await withAudit(ctx, async (tx) => {
    const updated = await tx.chitFund.update({
      where: { id },
      data: {
        ...(body.name && { name: body.name }),
        ...(body.totalAmount && { totalAmount: parseFloat(body.totalAmount) }),
        ...(body.monthlyContribution && { monthlyContribution: parseFloat(body.monthlyContribution) }),
        ...(body.firstMonthContribution !== undefined && { firstMonthContribution: body.firstMonthContribution ? parseFloat(body.firstMonthContribution) : null }),
        ...(body.duration && { duration: parseInt(body.duration) }),
        ...(body.membersCount && { membersCount: parseInt(body.membersCount) }),
        ...(body.status && { status: body.status }),
        ...(body.startDate && { startDate: new Date(body.startDate) }),
        ...(body.nextAuctionDate && { nextAuctionDate: new Date(body.nextAuctionDate) }),
        ...(body.description !== undefined && { description: body.description }),
        ...(body.currentMonth && { currentMonth: parseInt(body.currentMonth) }),
        ...(body.chitFundType && { chitFundType: body.chitFundType }),
      },
    });

    // Handle fixed amounts updates if chit fund type is Fixed
    if (body.chitFundType === 'Fixed' && body.fixedAmounts) {
      // First, delete existing fixed amounts for this chit fund
      await tx.chitFundFixedAmount.deleteMany({
        where: { chitFundId: id },
      });

      // Then, create new fixed amounts
      const duration = parseInt(body.duration) || updated.duration;
      const fixedAmountRecords = [];

      for (let i = 1; i <= duration; i++) {
        if (body.fixedAmounts[i]) {
          fixedAmountRecords.push({
            chitFundId: id,
            month: i,
            amount: parseFloat(body.fixedAmounts[i]),
          });
        }
      }

      if (fixedAmountRecords.length > 0) {
        await tx.chitFundFixedAmount.createMany({
          data: fixedAmountRecords,
        });
      }
    }
    return updated;
  });

  return NextResponse.json(updatedChitFund);
}

// Handler for updating a member
async function updateMember(request: NextRequest, id: number, memberId: number, currentUserId: number) {
  const body = await request.json();

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  // Check if the member exists
  const member = await prisma.member.findFirst({
    where: {
      id: memberId,
      chitFundId: id,
    },
  });

  if (!member) {
    return NextResponse.json(
      { error: 'Member not found or does not belong to this chit fund' },
      { status: 404 }
    );
  }

  // Update the member
  const ctx = await auditContext(request, 'chitfund.member.update');
  const updatedMember = await withAudit(ctx, (tx) => tx.member.update({
    where: { id: memberId },
    data: {
      ...(body.contribution && { contribution: parseFloat(body.contribution) }),
      ...(body.joinDate && { joinDate: new Date(body.joinDate) }),
    },
    include: {
      globalMember: true,
    },
  }));

  return NextResponse.json(updatedMember);
}

// Handler for updating a contribution
async function updateContribution(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();

  // Check if the contribution ID is provided
  if (!body.contributionId) {
    return NextResponse.json(
      { error: 'Contribution ID is required' },
      { status: 400 }
    );
  }

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  // Check if the contribution exists and belongs to this chit fund
  const contribution = await prisma.contribution.findFirst({
    where: {
      id: parseInt(body.contributionId),
      chitFundId: id,
    },
  });

  if (!contribution) {
    return NextResponse.json(
      { error: 'Contribution not found or does not belong to this chit fund' },
      { status: 404 }
    );
  }

  // Money fields follow the append-only ledger rule (lib/ledger/edits.ts): a changed amount or paid
  // date needs a reason (decision D4) and posts ledger entries in the same audited transaction: an
  // adjustment for the difference, or for a new date the original entry reversed and appended again.
  let newAmount: number | undefined;
  let newPaidDate: Date | undefined;
  if (body.amount) {
    const amount = parseFloat(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: 'Please enter a valid amount' }, { status: 400 });
    }
    if (!sameMoney(amount, contribution.amount)) newAmount = amount;
  }
  if (body.paidDate) {
    const date = new Date(body.paidDate);
    if (Number.isNaN(date.getTime())) return NextResponse.json({ error: 'Please enter a valid paid date' }, { status: 400 });
    if (utcDay(date) !== utcDay(contribution.paidDate)) newPaidDate = date;
  }

  const ctx = await auditContext(request, 'contribution.update');
  const moneyFields = [newAmount !== undefined && 'the contribution amount', newPaidDate && 'the paid date'].filter(Boolean) as string[];
  if (moneyFields.length) {
    const missingReason = requireEditReason(ctx, moneyFields.join(' and '));
    if (missingReason) return missingReason;
  }

  // The outstanding balance follows a corrected amount: what the month expects (as when the
  // contribution was recorded) minus what is now paid.
  let balanceFields: { balance: number; balancePaymentStatus: string | null; actualBalancePaymentDate?: null } | null = null;
  if (newAmount !== undefined && body.balancePaymentStatus === undefined) {
    const expected = contribution.month === 1 && chitFund.firstMonthContribution ? chitFund.firstMonthContribution : chitFund.monthlyContribution;
    const balance = Math.max(0, Math.round((expected - newAmount) * 100) / 100);
    if (balance > 0) {
      balanceFields = { balance, balancePaymentStatus: 'Pending', ...(contribution.balancePaymentStatus === 'Paid' ? { actualBalancePaymentDate: null } : {}) };
    } else if ((contribution.balance || 0) > 0) {
      balanceFields = { balance: 0, balancePaymentStatus: 'Paid' };
    }
  }

  try {
    const result = await withAudit(ctx, async (tx) => {
      // Optimistic concurrency: the edit (and the balance worked out above) is based on the row read
      // at the start of the request. Re-checked under the partner-balance lock, which a balance
      // payment also holds, so a payment committed in between is never silently overwritten (409).
      // The client may also send the updatedAt it showed (expectedUpdatedAt).
      await lockPartnerBalances(tx, currentUserId);
      const current = await tx.contribution.findUnique({ where: { id: contribution.id }, select: { updatedAt: true } });
      assertNotStale(contribution.updatedAt, current?.updatedAt, body.expectedUpdatedAt);
      let ledger: { entries: { id: number }[]; transactionId: number | null } = { entries: [], transactionId: null };
      if (moneyFields.length) {
        const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get('x-active-partner'));
        ledger = await correctRecordLedger(tx, currentUserId, {
          label: `contribution #${contribution.id} (month ${contribution.month})`,
          originalId: contribution.transactionId,
          linked: { contributionId: contribution.id },
          type: TRANSACTION_TYPES_CONFIG.CHIT_CONTRIBUTION,
          partnerSide: 'to',
          links: { contributionId: contribution.id },
          amount: newAmount,
          date: newPaidDate,
        }, ctx.reason!.trim(), enteredBy);
      }
      const updated = await tx.contribution.update({
        where: { id: contribution.id, updatedAt: contribution.updatedAt },
        data: {
          ...(newAmount !== undefined && { amount: newAmount }),
          ...(newPaidDate && { paidDate: newPaidDate }),
          ...(ledger.transactionId && { transactionId: ledger.transactionId }),
          ...(balanceFields ?? {}),
          ...(body.notes !== undefined && { notes: body.notes }),
          ...(body.balancePaymentStatus !== undefined && { balancePaymentStatus: body.balancePaymentStatus }),
          ...(body.balancePaymentDate !== undefined && { balancePaymentDate: body.balancePaymentDate ? new Date(body.balancePaymentDate) : null }),
          ...(body.actualBalancePaymentDate !== undefined && { actualBalancePaymentDate: body.actualBalancePaymentDate ? new Date(body.actualBalancePaymentDate) : null }),
          // If marking as paid, set balance to 0
          ...(body.balancePaymentStatus === 'Paid' && { balance: 0 }),
        },
      });
      return { updated, ledgerEntryIds: ledger.entries.map((e) => e.id) };
    });
    return NextResponse.json({ ...result.updated, ledgerEntryIds: result.ledgerEntryIds });
  } catch (error) {
    return errorResponse(staleRecordError(toPublicLedgerError(error)), 'Update contribution', 'Failed to update contribution');
  }
}

// Handler for updating an auction
async function updateAuction(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();

  // Check if the auction ID is provided
  if (!body.auctionId) {
    return NextResponse.json(
      { error: 'Auction ID is required' },
      { status: 400 }
    );
  }

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  // Check if the auction exists and belongs to this chit fund
  const auction = await prisma.auction.findFirst({
    where: {
      id: parseInt(body.auctionId),
      chitFundId: id,
    },
  });

  if (!auction) {
    return NextResponse.json(
      { error: 'Auction not found or does not belong to this chit fund' },
      { status: 404 }
    );
  }

  // A new winner must be a member of this chit fund.
  if (body.winnerId) {
    const winner = await prisma.member.findFirst({
      where: { id: parseInt(body.winnerId), chitFundId: id },
      select: { id: true },
    });
    if (!winner) {
      return NextResponse.json({ error: 'Winner not found in this chit fund' }, { status: 404 });
    }
    // Same rule as addAuction: one win per member (per-winner profit assumes it).
    const existingWinner = await prisma.auction.findFirst({
      where: { chitFundId: id, winnerId: winner.id, id: { not: auction.id } },
      select: { id: true },
    });
    if (existingWinner) {
      return NextResponse.json({ error: 'This member has already won an auction in this chit fund' }, { status: 400 });
    }
  }

  // Money fields follow the append-only ledger rule (lib/ledger/edits.ts): a changed amount or date
  // needs a reason (decision D4) and posts ledger entries in the same audited transaction.
  let newAmount: number | undefined;
  let newDate: Date | undefined;
  if (body.amount) {
    const amount = parseFloat(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: 'Please enter a valid amount' }, { status: 400 });
    }
    if (!sameMoney(amount, auction.amount)) newAmount = amount;
  }
  if (body.date) {
    const date = new Date(body.date);
    if (Number.isNaN(date.getTime())) return NextResponse.json({ error: 'Please enter a valid date' }, { status: 400 });
    if (utcDay(date) !== utcDay(auction.date)) newDate = date;
  }

  // Update the auction (and the fund's next auction date) in one audited transaction.
  const ctx = await auditContext(request, 'auction.update');
  const moneyFields = [newAmount !== undefined && 'the auction amount', newDate && 'the auction date'].filter(Boolean) as string[];
  if (moneyFields.length) {
    const missingReason = requireEditReason(ctx, moneyFields.join(' and '));
    if (missingReason) return missingReason;
  }
  try {
    const result = await withAudit(ctx, async (tx) => {
      // Optimistic concurrency, as in updateContribution: based on the row read at the start,
      // re-checked under the partner-balance lock (409 when it changed; expectedUpdatedAt optional).
      await lockPartnerBalances(tx, currentUserId);
      const current = await tx.auction.findUnique({ where: { id: auction.id }, select: { updatedAt: true } });
      assertNotStale(auction.updatedAt, current?.updatedAt, body.expectedUpdatedAt);
      let ledger: { entries: { id: number }[]; transactionId: number | null } = { entries: [], transactionId: null };
      if (moneyFields.length) {
        const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get('x-active-partner'));
        ledger = await correctRecordLedger(tx, currentUserId, {
          label: `auction #${auction.id} (month ${auction.month})`,
          originalId: auction.transactionId,
          linked: { auctionId: auction.id },
          type: TRANSACTION_TYPES_CONFIG.AUCTION_PAYOUT,
          partnerSide: 'from',
          links: { auctionId: auction.id },
          amount: newAmount,
          date: newDate,
        }, ctx.reason!.trim(), enteredBy);
      }
      const updated = await tx.auction.update({
        where: { id: auction.id, updatedAt: auction.updatedAt },
        data: {
          ...(body.winnerId && { winnerId: parseInt(body.winnerId) }),
          ...(newAmount !== undefined && { amount: newAmount }),
          ...(newDate && { date: newDate }),
          ...(ledger.transactionId && { transactionId: ledger.transactionId }),
          ...(body.notes !== undefined && { notes: body.notes }),
        },
        include: {
          winner: {
            include: {
              globalMember: true,
            },
          },
        },
      });

      // If next auction date is provided, update the chit fund
      if (body.nextAuctionDate) {
        await tx.chitFund.update({
          where: { id },
          data: {
            nextAuctionDate: new Date(body.nextAuctionDate),
          },
        });
      }
      return { updated, ledgerEntryIds: ledger.entries.map((e) => e.id) };
    });
    return NextResponse.json({ ...result.updated, ledgerEntryIds: result.ledgerEntryIds });
  } catch (error) {
    return errorResponse(staleRecordError(toPublicLedgerError(error)), 'Update auction', 'Failed to update auction');
  }
}

// Handler for deleting a chit fund
// async function deleteChitFund(request: NextRequest, id: number, currentUserId: number) {
//   // Check if the chit fund exists
//   const chitFund = await prisma.chitFund.findUnique({
//     where: { id },
//   });

//   if (!chitFund) {
//     return NextResponse.json(
//       { error: 'Chit fund not found' },
//       { status: 404 }
//     );
//   }

//   // Check if the current user is the owner
//   if (chitFund.createdById !== currentUserId) {
//     return NextResponse.json(
//       { error: 'You do not have permission to delete this chit fund' },
//       { status: 403 }
//     );
//   }

//   console.log("chitFund->", chitFund)

//   // Delete the chit fund
//   await prisma.chitFund.delete({
//     where: { id },
//   });

//   return NextResponse.json({ success: true });
// }

// A whole fund can own hundreds of ledger entries; each reversal is a few queries under the lock.
const CHIT_FUND_DELETE_TRANSACTION = { maxWait: 10000, timeout: 120000 };

async function deleteChitFund(request: NextRequest, id: number, currentUserId: number) {
  const chitFund = await prisma.chitFund.findUnique({ where: { id } });

  if (!chitFund) {
    return NextResponse.json({ error: 'Chit fund not found' }, { status: 404 });
  }

  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json({ error: 'You do not have permission to delete this chit fund' }, { status: 403 });
  }

  const ctx = await auditContext(request, 'chitfund.delete');
  const missingReason = requireDeleteReason(ctx);
  if (missingReason) return missingReason;
  const reason = ctx.reason!.trim();

  try {
    // The ledger is append-only (decision D6): every live entry of the fund's contributions (their
    // own entries and the later balance payments) and auctions gets a reversal, so the fund's money
    // nets to zero; then the records are deleted. One audited transaction, so every reversal and
    // every cascaded row is logged with its full old values under the same txId.
    const reversedTransactionIds = await prisma.$transaction(async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      await setAuditContext(tx, ctx);

      const contributions = await tx.contribution.findMany({ where: { chitFundId: id }, select: { id: true, transactionId: true } });
      const auctions = await tx.auction.findMany({ where: { chitFundId: id }, select: { id: true, transactionId: true } });
      const contributionIds = contributions.map((c) => c.id);
      const auctionIds = auctions.map((a) => a.id);
      const linked: Prisma.TransactionWhereInput[] = [];
      if (contributionIds.length) {
        linked.push({ contributionId: { in: contributionIds } }, { balanceContributionId: { in: contributionIds } });
      }
      if (auctionIds.length) linked.push({ auctionId: { in: auctionIds } });

      const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get('x-active-partner'));
      const reversals = await reverseRecordEntries(tx, currentUserId, {
        ids: [...contributions.map((c) => c.transactionId), ...auctions.map((a) => a.transactionId)],
        linked: linked.length ? { OR: linked } : undefined,
        label: `chit fund "${chitFund.name}"`,
      }, reason, { enteredBy });

      // Deletion order matters due to foreign key constraints (the entries' links to the deleted
      // contributions and auctions are set to NULL by the FKs).
      await tx.contribution.deleteMany({ where: { chitFundId: id } });
      await tx.auction.deleteMany({ where: { chitFundId: id } });
      await tx.member.deleteMany({ where: { chitFundId: id } });
      // Fixed amounts (for Fixed type chit funds)
      await tx.chitFundFixedAmount.deleteMany({ where: { chitFundId: id } });
      await tx.chitFund.delete({ where: { id } });
      return reversals.map((r) => r.reversesId as number);
    }, CHIT_FUND_DELETE_TRANSACTION);

    return NextResponse.json({ success: true, reversedTransactionIds });
  } catch (error) {
    return errorResponse(toPublicLedgerError(error), 'Delete chit fund', 'Failed to delete chit fund');
  }
}


// Handler for deleting a member
async function deleteMember(request: NextRequest, id: number, memberId: number, currentUserId: number) {
  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  console.log("chitFund->", chitFund)

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  // Check if the member exists
  const member = await prisma.member.findFirst({
    where: {
      id: memberId,
      chitFundId: id,
    },
  });

  console.log("member->", member)

  if (!member) {
    return NextResponse.json(
      { error: 'Member not found or does not belong to this chit fund' },
      { status: 404 }
    );
  }

  // Check if the member has contributions or auctions
  const [contributionsCount, auctionsCount] = await Promise.all([
    prisma.contribution.count({
      where: {
        memberId,
      },
    }),
    prisma.auction.count({
      where: {
        winnerId: memberId,
      },
    }),
  ]);

  if (contributionsCount > 0 || auctionsCount > 0) {
    return NextResponse.json(
      { error: 'Cannot delete member with contributions or auctions' },
      { status: 400 }
    );
  }

  // Delete the member
  const ctx = await auditContext(request, 'chitfund.member.delete');
  const missingReason = requireDeleteReason(ctx);
  if (missingReason) return missingReason;
  await withAudit(ctx, (tx) => tx.member.delete({
    where: { id: memberId },
  }));

  return NextResponse.json({ success: true });
}

// Handler for removing a member from a chit fund
async function removeMemberFromChitFund(request: NextRequest, id: number, memberId: number, currentUserId: number) {
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json({ error: 'Chit fund not found' }, { status: 404 });
  }

  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to modify this chit fund' },
      { status: 403 }
    );
  }

  const member = await prisma.member.findFirst({
    where: {
      id: memberId,
      chitFundId: id,
    },
  });

  if (!member) {
    return NextResponse.json(
      { error: 'Member not found or does not belong to this chit fund' },
      { status: 404 }
    );
  }

  const [contributionsCount, auctionsCount] = await Promise.all([
    prisma.contribution.count({ where: { memberId } }),
    prisma.auction.count({ where: { winnerId: memberId } }),
  ]);

  if (contributionsCount > 0 || auctionsCount > 0) {
    return NextResponse.json(
      { error: 'Cannot remove member with contributions or auctions' },
      { status: 400 }
    );
  }

  // Delete the member from the chit fund
  const ctx = await auditContext(request, 'chitfund.member.remove');
  const missingReason = requireDeleteReason(ctx);
  if (missingReason) return missingReason;
  await withAudit(ctx, (tx) => tx.member.delete({
    where: { id: memberId },
  }));

  return NextResponse.json({ success: true });
}



// Handler for deleting a contribution
async function deleteContribution(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();
  const { contributionId } = body;

  if (!contributionId) {
    return NextResponse.json({ error: 'Contribution ID is required' }, { status: 400 });
  }

  const chitFund = await prisma.chitFund.findUnique({ where: { id } });
  if (!chitFund || chitFund.createdById !== currentUserId) {
    return NextResponse.json({ error: 'Chit fund not found or permission denied' }, { status: 403 });
  }

  try {
    const ctx = await auditContext(request, 'contribution.delete');
    const missingReason = requireDeleteReason(ctx);
    if (missingReason) return missingReason;
    const reason = ctx.reason!.trim();

    // The ledger is append-only: the contribution's entries (its own, and the later payments toward
    // its balance) get reversals, then the contribution is deleted, in one audited transaction.
    const reversedTransactionIds = await prisma.$transaction(async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      await setAuditContext(tx, ctx);
      // 1. Fetch the contribution to get its transactionId
      const contribution = await tx.contribution.findUnique({
        where: { id: parseInt(contributionId) },
        select: { id: true, chitFundId: true, transactionId: true },
      });

      if (!contribution || contribution.chitFundId !== id) {
        throw new PublicError('Contribution not found or does not belong to this chit fund', 404);
      }

      // 2. Reverse every live entry of the contribution: the 1:1 entry, its balance payments
      //    (balanceContributionId) and anything else linked by contributionId.
      const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get('x-active-partner'));
      const reversals = await reverseRecordEntries(tx, currentUserId, {
        ids: [contribution.transactionId],
        linked: { OR: [{ contributionId: contribution.id }, { balanceContributionId: contribution.id }] },
        label: `contribution #${contribution.id}`,
      }, reason, { enteredBy });

      // 3. Delete the contribution itself (the entries' links to it are set to NULL by the FKs)
      await tx.contribution.delete({
        where: { id: contribution.id },
      });
      return reversals.map((r) => r.reversesId as number);
    }, BALANCE_WRITE_TRANSACTION);

    return NextResponse.json({ success: true, reversedTransactionIds });
  } catch (error) {
    return errorResponse(toPublicLedgerError(error), 'Delete contribution', 'Failed to delete contribution');
  }
}

// Handler for deleting an auction
async function deleteAuction(request: NextRequest, id: number, currentUserId: number) {
  const body = await request.json();
  const { auctionId } = body;

  if (!auctionId) {
    return NextResponse.json({ error: 'Auction ID is required' }, { status: 400 });
  }

  const chitFund = await prisma.chitFund.findUnique({ where: { id } });
  if (!chitFund || chitFund.createdById !== currentUserId) {
    return NextResponse.json({ error: 'Chit fund not found or permission denied' }, { status: 403 });
  }

  try {
    const ctx = await auditContext(request, 'auction.delete');
    const missingReason = requireDeleteReason(ctx);
    if (missingReason) return missingReason;
    const reason = ctx.reason!.trim();

    // The ledger is append-only: the auction's payout entry gets a reversal, then the auction is
    // deleted, in one audited transaction.
    const reversedTransactionIds = await prisma.$transaction(async (tx) => {
      await lockPartnerBalances(tx, currentUserId);
      await setAuditContext(tx, ctx);
      // 1. Fetch the auction to get its transactionId
      const auction = await tx.auction.findUnique({
        where: { id: parseInt(auctionId) },
        select: { id: true, chitFundId: true, transactionId: true },
      });

      if (!auction || auction.chitFundId !== id) {
        throw new PublicError('Auction not found or does not belong to this chit fund', 404);
      }

      // 2. Reverse every live entry of the auction (the 1:1 payout, and anything linked by auctionId)
      const enteredBy = await resolveEnteredBy(tx, currentUserId, request.headers.get('x-active-partner'));
      const reversals = await reverseRecordEntries(tx, currentUserId, {
        ids: [auction.transactionId],
        linked: { auctionId: auction.id },
        label: `auction #${auction.id}`,
      }, reason, { enteredBy });

      // 3. Delete the auction itself (the entries' links to it are set to NULL by the FK)
      await tx.auction.delete({
        where: { id: auction.id },
      });
      return reversals.map((r) => r.reversesId as number);
    }, BALANCE_WRITE_TRANSACTION);

    return NextResponse.json({ success: true, reversedTransactionIds });
  } catch (error) {
    return errorResponse(toPublicLedgerError(error), 'Delete auction', 'Failed to delete auction');
  }
}

// Handler for getting auctions of a chit fund
async function getAuctions(request: NextRequest, id: number, currentUserId: number) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const pageSize = Math.min(parseInt(searchParams.get('pageSize') || '10'), MAX_PAGE_SIZE);

  // Validate pagination parameters
  const validPage = page > 0 ? page : 1;
  const validPageSize = pageSize > 0 ? pageSize : 10;

  // Calculate skip value for pagination
  const skip = (validPage - 1) * validPageSize;

  // Check if the chit fund exists
  const chitFund = await prisma.chitFund.findUnique({
    where: { id },
  });

  if (!chitFund) {
    return NextResponse.json(
      { error: 'Chit fund not found' },
      { status: 404 }
    );
  }

  // Check if the current user is the owner
  if (chitFund.createdById !== currentUserId) {
    return NextResponse.json(
      { error: 'You do not have permission to view this chit fund' },
      { status: 403 }
    );
  }

  // Get total count for pagination
  const totalCount = await prisma.auction.count({
    where: { chitFundId: id },
  });

  // Get paginated auctions
  const auctions = await prisma.auction.findMany({
    where: { chitFundId: id },
    include: {
      winner: {
        include: {
          globalMember: true,
        },
      },
    },
    orderBy: { month: 'desc' },
    skip,
    take: validPageSize,
  });

  return NextResponse.json({
    auctions,
    totalCount,
    page: validPage,
    pageSize: validPageSize,
    totalPages: Math.ceil(totalCount / validPageSize)
  });
}
