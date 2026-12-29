/**
 * Transactions data family: keys, endpoints, writes and invalidation.
 *
 *   const query = useListQuery<TransactionRecord>(TRANSACTIONS, list, { itemsKey: 'transactions' });
 *   const summary = useTransactionSummary(filters);
 *   await transactionWrites.create(body, partnerName);
 *   await invalidateTransactions();
 *
 * Keys: ['transactions', action, null, params]. URLs: list → `/transactions?…`, other
 * actions → `/transactions/<action>?…` (summary, aggregations, pending-loans, pending-chits,
 * classify).
 */
import useSWR from 'swr';
import { invalidateDashboardCache } from '../dashboardCache';
import { apiFetch } from './fetcher';
import { invalidate, MONEY_TAGS } from './invalidate';
import { queryKeys, registerEndpoint, type QueryKey, type QueryParams } from './keys';
import type { Aggregations, AggregationMonth } from './dashboard';
import { PARTNERS } from './dashboard';
import { REPORTS } from './reports';
import type { RecordAmountCategory, RecordAmountDirection } from '../recordAmountCategories';

export const TRANSACTIONS = 'transactions';

registerEndpoint(TRANSACTIONS, (action, _id, params) => {
  const query = new URLSearchParams(params).toString();
  const path = action === 'list' ? '/transactions' : `/transactions/${action}`;
  return `${path}${query ? `?${query}` : ''}`;
});

// ─────────────────────────────────────────────────────────────── types

export interface TransactionRecord {
  id: number;
  type: string;
  amount: number;
  member?: string;
  from_partner?: string | null;
  to_partner?: string | null;
  action_performer: string;
  entered_by: string;
  date: string;
  createdAt: string;
  note?: string | null;
  /** RECORD_AMOUNT only; null = unclassified (lib/recordAmountCategories.ts). */
  category?: string | null;
  partnerBalance?: number | null;
  totalBalance?: number | null;
  /** Correction entries (lib/ledger): null for a normal entry; their amount is signed. */
  entryKind?: 'REVERSAL' | 'ADJUSTMENT' | 'TOPUP' | null;
  /** On a reversal: the entry it cancels. */
  reversesId?: number | null;
  /** On an original that was reversed: its reversal. */
  reversedById?: number | null;
  /** A reversal's original note (the member name is in it). */
  reversesNote?: string | null;
  /** Borrower / member of the record the entry is linked to (Transaction.loanId etc.). */
  linkedMemberName?: string | null;
  loanId?: number | null;
}

export interface PartnerSummaryRow {
  partnerName: string;
  loanRepayments: number;
  loanDisbursements: number;
  documentCharges: number;
  chitContributions: number;
  auctionPayouts: number;
  recordedAmounts: number;
  partnerTransfers: number;
  partnerTotalAmount: number;
}

export interface TransactionSummaryResponse {
  totalLoanRepayment: number;
  totalLoanDisbursement: number;
  totalDocumentCharges: number;
  totalChitContributions: number;
  totalAuctionPayouts: number;
  totalRecordedAmount: number;
  totalPartnerTransfers: number;
  totalAmount: number;
  totalTransactions: number;
  partnerBreakdown: PartnerSummaryRow[];
}

export interface PendingLoan {
  id: number;
  borrowerName: string;
  loanType: string;
  totalAmount: number;
  installmentAmount: number;
  pendingAmount: number;
  pendingPeriods: number;
  repaymentType: string;
  maxDaysOverdue?: number;
  periods?: PendingPeriod[];
}

export interface PendingPeriod {
  period: number;
  dueDate: string;
  outstanding: number;
  status: string;
  daysOverdue: number;
}

export interface PendingChitMember {
  memberId?: number;
  memberName: string;
  pendingAmount: number;
  pendingPeriods: number;
  pendingMonths?: number[];
  maxDaysOverdue?: number;
  periods?: PendingPeriod[];
}

export interface PendingChitFund {
  id: number;
  name: string;
  totalAmount: number;
  installmentAmount: number;
  frequency: string;
  pendingMembers: PendingChitMember[];
  totalPendingAmount: number;
}

/** Body of POST /api/transactions for a manual entry (as TransactionForm has always sent it). */
export interface ManualTransactionBody {
  type: string;
  amount: string;
  date: string;
  note: string;
  from_partner_id: string | number | null;
  to_partner_id: string | number | null;
  /** RECORD_AMOUNT only (required there); not sent for a partner transfer. */
  category?: string;
}

/** A RECORD_AMOUNT entry with no usable category (GET /api/transactions/classify). */
export interface UnclassifiedEntry {
  id: number;
  date: string;
  amount: number;
  direction: RecordAmountDirection;
  partnerName: string | null;
  note: string | null;
  /** Stored value: null, or one that does not fit the direction. */
  category: string | null;
  /** Best guess from the note; the user confirms it (null for a classified entry). */
  suggestedCategory: RecordAmountCategory | null;
  /** Only in the `all` listing: true when the stored category is usable. */
  classified?: boolean;
}

export interface UnclassifiedEntriesResponse {
  entries: UnclassifiedEntry[];
  /** Entries without a usable category (also in the `all` listing). */
  count: number;
}

export interface CategoryUpdate {
  id: number;
  category: RecordAmountCategory;
}

// ─────────────────────────────────────────────────────────────── keys

export const transactionKeys = {
  list: (params?: QueryParams): QueryKey => queryKeys.list(TRANSACTIONS, params),
  summary: (params?: QueryParams): QueryKey => queryKeys.action(TRANSACTIONS, 'summary', null, params ?? {}),
  aggregations: (startDate: string, endDate: string): QueryKey =>
    queryKeys.action(TRANSACTIONS, 'aggregations', null, { startDate, endDate }),
  /** `endMonth` ("YYYY-MM") is the window's last month; null = the current month. */
  aggregationMonths: (months: number, endMonth: string | null = null): QueryKey =>
    queryKeys.action(TRANSACTIONS, 'aggregations', null, { months, endMonth }),
  pendingLoans: (startDate: string, endDate: string): QueryKey =>
    queryKeys.action(TRANSACTIONS, 'pending-loans', null, { startDate, endDate }),
  pendingChits: (startDate: string, endDate: string): QueryKey =>
    queryKeys.action(TRANSACTIONS, 'pending-chits', null, { startDate, endDate }),
  unclassified: (): QueryKey => queryKeys.action(TRANSACTIONS, 'classify', null),
  /** Every Record Amount entry that moves cash, classified ones too (to correct a category). */
  recordAmountEntries: (): QueryKey => queryKeys.action(TRANSACTIONS, 'classify', null, { all: 1 }),
};

// ─────────────────────────────────────────────────────────────── reads

export function useTransactionSummary(params: QueryParams | null) {
  return useSWR<TransactionSummaryResponse>(params ? transactionKeys.summary(params) : null);
}

export function useAggregations(startDate: string | null, endDate: string | null) {
  return useSWR<Aggregations>(startDate && endDate ? transactionKeys.aggregations(startDate, endDate) : null);
}

export function useAggregationMonths(months: number, endMonth: string | null = null) {
  return useSWR<{ months: AggregationMonth[] }>(transactionKeys.aggregationMonths(months, endMonth));
}

/** A pending list belongs to one month: never show another month's while it loads. */
const ONE_MONTH = { keepPreviousData: false };

export function usePendingLoans(range: { startDate: string; endDate: string } | null) {
  return useSWR<{ pendingLoans: PendingLoan[] }>(range ? transactionKeys.pendingLoans(range.startDate, range.endDate) : null, ONE_MONTH);
}

/**
 * Record Amount entries that still need a category, with suggestions; with `includeClassified`,
 * every entry (classified ones carry `classified: true`).
 */
export function useUnclassifiedEntries(enabled = true, includeClassified = false) {
  return useSWR<UnclassifiedEntriesResponse>(
    enabled ? (includeClassified ? transactionKeys.recordAmountEntries() : transactionKeys.unclassified()) : null
  );
}

export function usePendingChits(range: { startDate: string; endDate: string } | null) {
  return useSWR<{ pendingChitFunds: PendingChitFund[] }>(range ? transactionKeys.pendingChits(range.startDate, range.endDate) : null, ONE_MONTH);
}

// ─────────────────────────────────────────────────────────────── writes

export const transactionWrites = {
  /** Manual entry; `partner` goes in x-active-partner (the selected partner's name, or ''). */
  create: (body: ManualTransactionBody, partner: string) =>
    apiFetch<unknown>('/transactions', { method: 'POST', body, headers: { 'x-active-partner': partner } }),
  /** Set the category of Record Amount entries (all or none); balances are not touched. */
  setCategories: (items: CategoryUpdate[]) =>
    apiFetch<{ updated: CategoryUpdate[] }>('/transactions/classify', { method: 'PATCH', body: { items } }),
  /** Recompute every stored running balance (POST /api/recalculate-balances, no body, as before). */
  recalculateBalances: () =>
    apiFetch<{ transactionsProcessed?: number; finalTotalBalance?: number }>('/recalculate-balances', { method: 'POST' }),
};

// ─────────────────────────────────────────────────────────────── invalidation

/**
 * After a category change: the transactions family (list badges, entries to classify) and
 * the reports (a category moves amounts between report lines). Balances do not change, so the dashboard and partner balances are left alone.
 */
export function invalidateTransactionCategories(): Promise<void> {
  return invalidate(TRANSACTIONS, REPORTS);
}

/** After a manual transaction, a partner transfer or a balance recalculation. */
export function invalidateTransactions(): Promise<void> {
  invalidateDashboardCache();
  return invalidate(PARTNERS, ...MONEY_TAGS);
}
