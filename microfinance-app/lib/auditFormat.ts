/**
 * Human-readable audit log: entity names, field labels, value formatting, primary-row choice and
 * event headlines. Pure functions, no React, no Prisma: shared by the API (lib/auditList.ts,
 * export), the /audit page and the History tabs, and unit-tested by tests/test-audit-list.js.
 *
 * Rows come from "AuditLog" (migration 20261212_add_audit_log): one row per changed record, written
 * by the audit_row_change() trigger, grouped into one user-level EVENT by (txId, occurredAt), see
 * eventKeyOf(). oldData / newData
 * are to_jsonb() of the full row, so timestamps arrive as "2026-11-06T00:00:00" (UTC, no zone).
 */
import { formatDate, formatMoney } from './format';
import { ledgerTypeLabel } from './ledgerEntries';

export type AuditOperation = 'INSERT' | 'UPDATE' | 'DELETE' | 'SNAPSHOT' | 'EVENT';
export type AuditSource = 'app' | 'system' | 'db';
export type AuditData = Record<string, unknown>;

/** One AuditLog row as the API returns it (ids as numbers, txId as a string: it is a bigint). */
export interface AuditRow {
  id: number;
  occurredAt: string;
  txId: string;
  requestId: string | null;
  source: AuditSource | string;
  action: string | null;
  reason: string | null;
  actorUserId: number | null;
  actorName: string | null;
  actorPartnerId: number | null;
  dataOwnerId: number | null;
  ip: string | null;
  userAgent: string | null;
  dbUser: string | null;
  tableName: string;
  recordId: number | null;
  operation: AuditOperation | string;
  oldData: AuditData | null;
  newData: AuditData | null;
  changedFields: string[];
}

/** Rows of an event other than the headline row, counted by table and operation. */
export interface AuditChildCount {
  tableName: string;
  operation: string;
  count: number;
  /** True for FK `ON DELETE SET NULL` side effects (only a link column was nulled). */
  sideEffect: boolean;
}

/** Display names of referenced records, keyed `Table:id` (e.g. 'Loan:57' → borrower name). */
export type AuditRefs = Record<string, string>;

/**
 * Opaque id of an event: `"<txId>:<occurredAt epoch ms>"`. Every row of one transaction shares
 * txId and occurredAt (now() is the transaction start), and txid_current() alone can repeat after
 * a dump/restore into another cluster, so both form the key. GET /api/audit?action=event&key=…
 */
export function eventKeyOf(row: Pick<AuditRow, 'txId' | 'occurredAt'>): string {
  return `${row.txId}:${Date.parse(row.occurredAt)}`;
}

/** eventKeyOf() back into its parts; null for anything malformed. */
export function parseEventKey(key: string | null | undefined): { txId: string; at: Date } | null {
  const m = /^(\d{1,18}):(\d{1,15})$/.exec(key ?? '');
  if (!m) return null;
  const at = new Date(Number(m[2]));
  return Number.isNaN(at.getTime()) ? null : { txId: m[1], at };
}

/** One user-level event: the rows that share a txId and occurredAt (one database transaction). */
export interface AuditEvent {
  /** eventKeyOf(): the event's id (list keys, the event sheet request). */
  key: string;
  txId: string;
  occurredAt: string;
  /** Rows in the event (for record history: rows related to the record). */
  rowCount: number;
  primary: AuditRow;
  entity: AuditEntity | null;
  op: AuditOpKey;
  children: AuditChildCount[];
  refs: AuditRefs;
  /**
   * Record history only: the baseline entry whose primary row is the record's own SNAPSHOT row
   * (so the sheet can show the record as it was at go-live).
   */
  recordSnapshot?: boolean;
}

// ───────────────────────────────────────────────────────────── entities and filters

export const AUDIT_ENTITIES = [
  'loan', 'repayment', 'chitfund', 'contribution', 'auction', 'member',
  'transaction', 'partner', 'user', 'template', 'auth', 'export',
] as const;
export type AuditEntity = (typeof AUDIT_ENTITIES)[number] | 'system';

export const AUDIT_ENTITY_LABELS: Record<AuditEntity, string> = {
  loan: 'Loans',
  repayment: 'Repayments',
  chitfund: 'Chit funds',
  contribution: 'Contributions',
  auction: 'Auctions',
  member: 'Members',
  transaction: 'Transactions',
  partner: 'Partners',
  user: 'Users',
  template: 'Templates',
  auth: 'Sign-ins',
  export: 'Exports',
  system: 'System',
};

export const AUDIT_OPERATIONS = ['create', 'edit', 'delete', 'event'] as const;
export type AuditOpKey = (typeof AUDIT_OPERATIONS)[number];
export const AUDIT_OPERATION_LABELS: Record<AuditOpKey, string> = {
  create: 'Created',
  edit: 'Edited',
  delete: 'Deleted',
  event: 'Sign-ins, exports, other',
};

/**
 * What the /audit list shows (`kind`): record changes (default; includes the baseline snapshot),
 * sign-ins (auth.*), exports (export.*) or everything. The API also accepts 'all' for 'everything'.
 */
export const AUDIT_KINDS = ['changes', 'signins', 'exports', 'everything'] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];
export const AUDIT_DEFAULT_KIND: AuditKind = 'changes';
export const AUDIT_KIND_LABELS: Record<AuditKind, string> = {
  changes: 'Changes',
  signins: 'Sign-ins',
  exports: 'Exports',
  everything: 'Everything',
};

/** Record history scope (`scope`): the record and its related child records, or the record only. */
export const AUDIT_RECORD_SCOPES = ['related', 'record'] as const;
export type AuditRecordScope = (typeof AUDIT_RECORD_SCOPES)[number];

export const AUDIT_SOURCES = ['app', 'system', 'db'] as const;
export const AUDIT_SOURCE_LABELS: Record<string, string> = { app: 'App', system: 'System', db: 'Database' };

/** Pseudo-actors for the actor filter: rows written by the scheduler, or directly in the database. */
export const AUDIT_PSEUDO_ACTORS = { system: 'system', database: 'db' } as const;

/** Every table the trigger audits, plus '_event' (recordEvent rows). */
export const AUDITED_TABLES = [
  'Transaction', 'Loan', 'ChitFund', 'Repayment', 'Contribution', 'Auction', 'Member', 'GlobalMember',
  'AuctionBooking', 'ChitFundFixedAmount', 'ChitFundTemplate', 'PaymentSchedule', 'Partner', 'User',
  'LoanRecoveryEvent', 'LoanTopUp',
] as const;

/**
 * Action prefix → filter entity and the table whose row is the event's headline. Most specific
 * first (the first match wins). lib/auditList.ts builds its SQL CASE from this list, so the SQL and
 * pickPrimaryRow() always agree.
 */
export const ACTION_ENTITIES: ReadonlyArray<{ prefix: string; entity: AuditEntity; table: string }> = [
  { prefix: 'chitfund.member.', entity: 'member', table: 'Member' },
  { prefix: 'chitfund.', entity: 'chitfund', table: 'ChitFund' },
  { prefix: 'auction-booking.', entity: 'chitfund', table: 'AuctionBooking' },
  { prefix: 'auction.', entity: 'auction', table: 'Auction' },
  { prefix: 'contribution.', entity: 'contribution', table: 'Contribution' },
  { prefix: 'repayment.', entity: 'repayment', table: 'Repayment' },
  { prefix: 'loan.', entity: 'loan', table: 'Loan' },
  { prefix: 'member.', entity: 'member', table: 'GlobalMember' },
  { prefix: 'transactions.', entity: 'transaction', table: 'Transaction' },
  { prefix: 'transaction.', entity: 'transaction', table: 'Transaction' },
  { prefix: 'partner.', entity: 'partner', table: 'Partner' },
  { prefix: 'user.', entity: 'user', table: 'User' },
  { prefix: 'template.', entity: 'template', table: 'ChitFundTemplate' },
  { prefix: 'auth.', entity: 'auth', table: '_event' },
  { prefix: 'export.', entity: 'export', table: '_event' },
  { prefix: 'audit.', entity: 'system', table: '' },
];

/** Entity of a row written without an action (database / script writes). */
export const TABLE_ENTITY: Record<string, AuditEntity> = {
  Loan: 'loan',
  PaymentSchedule: 'loan',
  LoanRecoveryEvent: 'loan',
  LoanTopUp: 'loan',
  Repayment: 'repayment',
  ChitFund: 'chitfund',
  ChitFundFixedAmount: 'chitfund',
  AuctionBooking: 'chitfund',
  Contribution: 'contribution',
  Auction: 'auction',
  GlobalMember: 'member',
  Member: 'member',
  Transaction: 'transaction',
  Partner: 'partner',
  User: 'user',
  ChitFundTemplate: 'template',
};

function actionEntry(action: string | null | undefined) {
  if (!action) return null;
  return ACTION_ENTITIES.find((entry) => action.startsWith(entry.prefix)) ?? null;
}

/** The table whose row should headline an event with this action ('' or null: none). */
export function primaryTableForAction(action: string | null | undefined): string | null {
  return actionEntry(action)?.table || null;
}

export function entityOf(row: Pick<AuditRow, 'action' | 'tableName'>): AuditEntity | null {
  return actionEntry(row.action)?.entity ?? TABLE_ENTITY[row.tableName] ?? null;
}

export function opKeyOf(operation: string): AuditOpKey {
  if (operation === 'INSERT') return 'create';
  if (operation === 'UPDATE') return 'edit';
  if (operation === 'DELETE') return 'delete';
  return 'event';
}

// ───────────────────────────────────────────────────────────── primary row

/** Link columns that an FK `ON DELETE SET NULL` can null (the side-effect rows of a delete). */
export const FK_NULLABLE_FIELDS = [
  'transactionId', 'balanceContributionId', 'partnerId', 'templateId', 'dataOwnerId', 'createdById',
  'collected_by_id', 'entered_by_id', 'disbursed_by_id', 'from_partner_id', 'to_partner_id',
] as const;

/**
 * An UPDATE that only nulled link columns: what Postgres writes when a referenced row is deleted
 * (`ON DELETE SET NULL`), e.g. Repayment.transactionId when its Transaction goes. Never a headline.
 */
export function isSideEffectRow(row: Pick<AuditRow, 'operation' | 'changedFields' | 'newData'>): boolean {
  if (row.operation !== 'UPDATE' || !row.changedFields?.length) return false;
  return row.changedFields.every(
    (field) => (FK_NULLABLE_FIELDS as readonly string[]).includes(field) && (row.newData?.[field] ?? null) === null
  );
}

/**
 * Lower is better: 0 the row of the action's own table, 1 a create/delete, 2 an edit, 3 an
 * out-of-band event, 4 a baseline snapshot, 5 an FK side effect. Ties: lowest id.
 * Mirrored in SQL by lib/auditList.ts (rankSql); keep them in step.
 */
export function primaryRank(row: Pick<AuditRow, 'operation' | 'changedFields' | 'newData' | 'tableName' | 'action'>): number {
  if (row.operation === 'SNAPSHOT') return 4;
  if (isSideEffectRow(row)) return 5;
  if (row.tableName === primaryTableForAction(row.action)) return 0;
  if (row.operation === 'DELETE' || row.operation === 'INSERT') return 1;
  if (row.operation === 'UPDATE') return 2;
  return 3;
}

export function pickPrimaryRow<T extends AuditRow>(rows: readonly T[]): T | null {
  let best: T | null = null;
  let bestRank = Infinity;
  for (const row of rows) {
    const rank = primaryRank(row);
    if (rank < bestRank || (rank === bestRank && best && row.id < best.id)) {
      best = row;
      bestRank = rank;
    }
  }
  return best;
}

/** Child counts of `rows` minus the primary row, by table / operation / side effect. */
export function countChildren(rows: readonly AuditRow[], primary: AuditRow | null): AuditChildCount[] {
  const counts = new Map<string, AuditChildCount>();
  for (const row of rows) {
    if (primary && row.id === primary.id) continue;
    const sideEffect = isSideEffectRow(row);
    const key = `${row.tableName}|${row.operation}|${sideEffect}`;
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { tableName: row.tableName, operation: row.operation, count: 1, sideEffect });
  }
  return [...counts.values()].sort((a, b) => Number(a.sideEffect) - Number(b.sideEffect) || b.count - a.count || a.tableName.localeCompare(b.tableName));
}

/** Groups rows (any order) into events by eventKeyOf(), newest first; the primary row by pickPrimaryRow. */
export function groupRowsIntoEvents(rows: readonly AuditRow[], refs: AuditRefs = {}): AuditEvent[] {
  const byEvent = new Map<string, AuditRow[]>();
  for (const row of rows) {
    const key = eventKeyOf(row);
    const list = byEvent.get(key);
    if (list) list.push(row);
    else byEvent.set(key, [row]);
  }
  const events: AuditEvent[] = [];
  for (const [key, list] of byEvent) {
    list.sort((a, b) => a.id - b.id);
    const primary = pickPrimaryRow(list) as AuditRow;
    events.push({
      key,
      txId: primary.txId,
      occurredAt: primary.occurredAt,
      rowCount: list.length,
      primary,
      entity: entityOf(primary),
      op: opKeyOf(primary.operation),
      children: countChildren(list, primary),
      refs,
    });
  }
  return events.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : b.primary.id - a.primary.id));
}

// ───────────────────────────────────────────────────────────── names and labels

export const TABLE_LABELS: Record<string, string> = {
  Transaction: 'Transaction',
  Loan: 'Loan',
  ChitFund: 'Chit fund',
  Repayment: 'Repayment',
  Contribution: 'Contribution',
  Auction: 'Auction',
  Member: 'Chit fund member',
  GlobalMember: 'Member',
  AuctionBooking: 'Auction booking',
  ChitFundFixedAmount: 'Fixed amount',
  ChitFundTemplate: 'Template',
  PaymentSchedule: 'Payment schedule',
  Partner: 'Partner',
  User: 'User',
  LoanRecoveryEvent: 'Recovery event',
  LoanTopUp: 'Loan top-up',
  _event: 'Event',
};

const PLURAL: Record<string, string> = {
  Transaction: 'transactions',
  Loan: 'loans',
  ChitFund: 'chit funds',
  Repayment: 'repayments',
  Contribution: 'contributions',
  Auction: 'auctions',
  Member: 'chit fund members',
  GlobalMember: 'members',
  AuctionBooking: 'auction bookings',
  ChitFundFixedAmount: 'fixed amounts',
  ChitFundTemplate: 'templates',
  PaymentSchedule: 'payment schedules',
  Partner: 'partners',
  User: 'users',
  LoanRecoveryEvent: 'recovery events',
  LoanTopUp: 'loan top-ups',
  _event: 'events',
};

export function tableLabel(table: string): string {
  return TABLE_LABELS[table] ?? humanize(table);
}

export function tableLabelPlural(table: string, count: number): string {
  if (count === 1) return tableLabel(table).toLowerCase();
  return PLURAL[table] ?? `${tableLabel(table).toLowerCase()}s`;
}

/** Column → table it points at. FK values render as "Loan #57 (Ravi K)". */
export const FK_TABLES: Record<string, string> = {
  loanId: 'Loan',
  chitFundId: 'ChitFund',
  memberId: 'Member',
  winnerId: 'Member',
  globalMemberId: 'GlobalMember',
  borrowerId: 'GlobalMember',
  transactionId: 'Transaction',
  balanceContributionId: 'Contribution',
  contributionId: 'Contribution',
  auctionId: 'Auction',
  reversesId: 'Transaction',
  templateId: 'ChitFundTemplate',
  collected_by_id: 'Partner',
  entered_by_id: 'Partner',
  disbursed_by_id: 'Partner',
  from_partner_id: 'Partner',
  to_partner_id: 'Partner',
  partnerId: 'Partner',
  createdById: 'User',
  dataOwnerId: 'User',
  actorId: 'User',
};

const COMMON_LABELS: Record<string, string> = {
  id: 'ID',
  amount: 'Amount',
  paidDate: 'Paid on',
  date: 'Date',
  period: 'Period',
  month: 'Month',
  notes: 'Notes',
  note: 'Note',
  status: 'Status',
  name: 'Name',
  contact: 'Contact',
  email: 'Email',
  address: 'Address',
  description: 'Description',
  duration: 'Duration',
  loanId: 'Loan',
  chitFundId: 'Chit fund',
  memberId: 'Member',
  winnerId: 'Winner',
  globalMemberId: 'Member',
  borrowerId: 'Borrower',
  transactionId: 'Transaction',
  templateId: 'Template',
  collected_by_id: 'Collected by',
  entered_by_id: 'Entered by',
  disbursed_by_id: 'Disbursed by',
  createdById: 'Owner',
  createdAt: 'Created',
  updatedAt: 'Updated',
  requestId: 'Request ID',
};

const TABLE_FIELD_LABELS: Record<string, Record<string, string>> = {
  Loan: {
    loanType: 'Loan type',
    interestRate: 'Interest amount',
    interestPercentage: 'Interest rate (%)',
    documentCharge: 'Document charge',
    currentMonth: 'Current month',
    installmentAmount: 'Instalment',
    duration: 'Duration',
    disbursementDate: 'Disbursed on',
    repaymentType: 'Repayment type',
    remainingAmount: 'Remaining',
    overdueAmount: 'Overdue',
    missedPayments: 'Missed payments',
    nextPaymentDate: 'Next payment',
    nonRecoverableAt: 'Marked non-recoverable',
    nonRecoverableReason: 'Non-recoverable reason',
    nonRecoverableNotes: 'Non-recoverable notes',
    recoveryPrincipalAtMark: 'Principal at mark',
    recoveryDuesAtMark: 'Dues at mark',
    recoveryInterestOutstanding: 'Interest outstanding',
    recoveryAmount: 'Recovered',
    recoveryOutcome: 'Recovery outcome',
    purpose: 'Purpose',
  },
  Repayment: { paymentType: 'Payment type', principalComponent: 'Principal', interestComponent: 'Interest' },
  Contribution: {
    balance: 'Balance',
    balancePaymentDate: 'Balance due',
    balancePaymentStatus: 'Balance status',
    actualBalancePaymentDate: 'Balance paid on',
  },
  Auction: { amount: 'Auction amount', lowestBid: 'Lowest bid', highestBid: 'Highest bid', numberOfBidders: 'Bidders' },
  ChitFund: {
    totalAmount: 'Total amount',
    monthlyContribution: 'Monthly contribution',
    firstMonthContribution: 'First month contribution',
    duration: 'Duration (months)',
    membersCount: 'Members',
    startDate: 'Start date',
    currentMonth: 'Current month',
    nextAuctionDate: 'Next auction',
    chitFundType: 'Type',
  },
  ChitFundTemplate: {
    totalAmount: 'Total amount',
    monthlyContribution: 'Monthly contribution',
    firstMonthContribution: 'First month contribution',
    duration: 'Duration (months)',
    membersCount: 'Members',
    chitFundType: 'Type',
    fixedAmountsPattern: 'Fixed amounts',
    isArchived: 'Archived',
  },
  Member: { joinDate: 'Joined', auctionWon: 'Auction won', auctionMonth: 'Auction month', contribution: 'Contribution' },
  Transaction: {
    type: 'Type',
    from_partner: 'From',
    to_partner: 'To',
    action_performer: 'Performed by',
    entered_by: 'Entered by',
    category: 'Category',
    partnerBalance: 'Partner balance',
    totalBalance: 'Total balance',
    from_partner_id: 'From partner',
    to_partner_id: 'To partner',
    balanceContributionId: 'Balance of contribution',
    entryKind: 'Entry kind',
    reversesId: 'Reverses',
    contributionId: 'Contribution',
    auctionId: 'Auction',
  },
  LoanTopUp: { partnerId: 'Paid by' },
  PaymentSchedule: { dueDate: 'Due date', actualPaymentDate: 'Paid on' },
  Partner: { code: 'Code', isActive: 'Active' },
  User: { role: 'Role', partnerId: 'Partner', dataOwnerId: 'Organisation owner', password: 'Password', pendingEmail: 'New email (not verified yet)', emailVerifiedAt: 'Email verified' },
  LoanRecoveryEvent: { actorId: 'By', action: 'Action', reason: 'Reason', details: 'Details' },
};

/** "balancePaymentStatus" → "Balance payment status", "to_partner_id" → "To partner id". */
export function humanize(field: string): string {
  const words = field
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : field;
}

export function fieldLabel(table: string, field: string): string {
  return TABLE_FIELD_LABELS[table]?.[field] ?? COMMON_LABELS[field] ?? humanize(field);
}

// ───────────────────────────────────────────────────────────── values

const MONEY_FIELDS = new Set([
  'amount', 'totalAmount', 'monthlyContribution', 'firstMonthContribution', 'installmentAmount', 'remainingAmount',
  'overdueAmount', 'documentCharge', 'balance', 'principalComponent', 'interestComponent', 'lowestBid', 'highestBid',
  'contribution', 'partnerBalance', 'totalBalance', 'recoveryPrincipalAtMark', 'recoveryDuesAtMark',
  'recoveryInterestOutstanding', 'recoveryAmount',
]);
const MONEY_BY_TABLE: Record<string, Set<string>> = { Loan: new Set(['interestRate']) };
const DATE_FIELDS = new Set([
  'paidDate', 'date', 'disbursementDate', 'startDate', 'nextAuctionDate', 'nextPaymentDate', 'dueDate',
  'actualPaymentDate', 'balancePaymentDate', 'actualBalancePaymentDate', 'joinDate',
]);
const DATETIME_FIELDS = new Set(['createdAt', 'updatedAt', 'nonRecoverableAt']);

/** Hidden in diffs: bookkeeping columns and the derived columns the trigger ignores. */
export const HIDDEN_DIFF_FIELDS = new Set(['updatedAt', 'createdAt']);
/** Derived columns per table (the trigger's noise arguments): never a meaningful change. */
export const NOISE_FIELDS: Record<string, readonly string[]> = {
  Transaction: ['partnerBalance', 'totalBalance'],
  Loan: ['currentMonth', 'overdueAmount', 'missedPayments', 'nextPaymentDate'],
  ChitFund: ['currentMonth'],
  User: ['sessionVersion'],
};

export function isHiddenField(table: string, field: string, mode: 'diff' | 'record' = 'diff'): boolean {
  if (field === 'updatedAt') return true;
  if (mode === 'diff' && HIDDEN_DIFF_FIELDS.has(field)) return true;
  // In a full record, the id is in the heading and createdById is always the org owner.
  if (mode === 'record' && (field === 'id' || field === 'createdById')) return true;
  if (table === 'User' && field === 'password' && mode === 'record') return true;
  return (NOISE_FIELDS[table] ?? []).includes(field);
}

const NAIVE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Timestamps in oldData / newData are UTC without a zone ("2026-11-06T00:00:00"): read them as UTC. */
export function parseDbDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = String(value);
  const date = new Date(NAIVE_TIMESTAMP.test(text) ? `${text}Z` : text);
  return Number.isNaN(date.getTime()) ? null : date;
}

const EMPTY = '—';

/** "Loan #57 (Ravi K)", "Partner A", or "Partner #3" when the name is unknown. */
export function refLabel(table: string, id: unknown, refs: AuditRefs = {}): string {
  if (id === null || id === undefined || id === '') return EMPTY;
  const name = refs[`${table}:${id}`];
  if ((table === 'Partner' || table === 'User') && name) return name;
  return name ? `${tableLabel(table)} #${id} (${name})` : `${tableLabel(table)} #${id}`;
}

export function isMoneyField(table: string, field: string): boolean {
  return MONEY_FIELDS.has(field) || !!MONEY_BY_TABLE[table]?.has(field);
}

/** Display text for one field value: money in ₹, dates as "06 Nov 2026", FKs as names, null as "—". */
export function formatFieldValue(table: string, field: string, value: unknown, refs: AuditRefs = {}): string {
  if (value === null || value === undefined || value === '') return EMPTY;
  if (table === 'User' && field === 'password') return '••••••';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (FK_TABLES[field] && (typeof value === 'number' || /^\d+$/.test(String(value)))) return refLabel(FK_TABLES[field], value, refs);
  if (isMoneyField(table, field)) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return String(value);
    return formatMoney(n, { decimals: Number.isInteger(n) ? 0 : 2 });
  }
  if (DATE_FIELDS.has(field) || DATETIME_FIELDS.has(field)) {
    const date = parseDbDate(value);
    if (!date) return String(value);
    return formatDate(date, { withTime: DATETIME_FIELDS.has(field) });
  }
  if (field === 'interestPercentage' && typeof value === 'number') return `${value}%`;
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  if (typeof value === 'object') {
    const text = JSON.stringify(value);
    return text.length > 200 ? `${text.slice(0, 197)}…` : text;
  }
  return String(value);
}

export interface FieldChange {
  field: string;
  label: string;
  before: string;
  after: string;
}

/** Field | Before | After for an UPDATE row (changed fields minus hidden ones). */
export function diffRow(row: Pick<AuditRow, 'tableName' | 'operation' | 'changedFields' | 'oldData' | 'newData'>, refs: AuditRefs = {}): FieldChange[] {
  if (row.operation !== 'UPDATE') return [];
  return (row.changedFields ?? [])
    .filter((field) => !isHiddenField(row.tableName, field, 'diff'))
    .map((field) => ({
      field,
      label: fieldLabel(row.tableName, field),
      before: formatFieldValue(row.tableName, field, row.oldData?.[field], refs),
      after: formatFieldValue(row.tableName, field, row.newData?.[field], refs),
    }));
}

export interface FieldValue {
  field: string;
  label: string;
  value: string;
}

/** The full record of an INSERT / DELETE / SNAPSHOT row (DELETE: the row as it was before). */
export function recordFields(row: Pick<AuditRow, 'tableName' | 'operation' | 'oldData' | 'newData'>, refs: AuditRefs = {}): FieldValue[] {
  const data = row.operation === 'DELETE' ? row.oldData : row.newData ?? row.oldData;
  if (!data || typeof data !== 'object') return [];
  return Object.keys(data)
    .filter((field) => !isHiddenField(row.tableName, field, 'record'))
    .map((field) => ({ field, label: fieldLabel(row.tableName, field), value: formatFieldValue(row.tableName, field, data[field], refs) }));
}

// ───────────────────────────────────────────────────────────── actor

export interface ActorDisplay {
  name: string;
  /** Short badge: 'admin', 'partner', 'system', 'database (psql)'. */
  badge: string;
  kind: 'admin' | 'partner' | 'system' | 'db' | 'unknown';
}

/** "postgres / psql @ 10.0.0.5" → "psql". */
function dbClient(dbUser: string | null): string | null {
  if (!dbUser) return null;
  const match = /\/\s*([^@]+?)\s*(?:@|$)/.exec(dbUser);
  const app = match?.[1]?.trim();
  return app && app !== '?' ? app : null;
}

export function actorDisplay(row: Pick<AuditRow, 'source' | 'actorName' | 'actorUserId' | 'actorPartnerId' | 'dataOwnerId' | 'dbUser'>): ActorDisplay {
  if (row.source === 'db') {
    const client = dbClient(row.dbUser);
    return { name: 'Database', badge: client ? `database (${client})` : 'database', kind: 'db' };
  }
  if (row.source === 'system') return { name: 'System', badge: 'system', kind: 'system' };
  if (row.actorUserId == null && !row.actorName) return { name: 'Unknown user', badge: 'unknown', kind: 'unknown' };
  const name = row.actorName || `User #${row.actorUserId}`;
  const partner = row.actorPartnerId != null || (row.actorUserId != null && row.dataOwnerId != null && row.actorUserId !== row.dataOwnerId);
  return partner ? { name, badge: 'partner', kind: 'partner' } : { name, badge: 'admin', kind: 'admin' };
}

// ───────────────────────────────────────────────────────────── headline

const CHILD_TABLES = new Set(['Repayment', 'Contribution', 'Auction', 'Member', 'AuctionBooking', 'ChitFundFixedAmount', 'PaymentSchedule', 'LoanRecoveryEvent', 'LoanTopUp']);

const EXPORT_LABELS: Record<string, string> = {
  loans: 'loans',
  members: 'members',
  transactions: 'transactions',
  chitfunds: 'chit funds',
  chitfund: 'a chit fund',
  'chitfund-members': 'chit fund members',
  dashboard: 'the dashboard report',
  'dashboard-email': 'the dashboard report by email',
  audit: 'the audit log',
};

const RECOVERY_VERBS: Record<string, string> = {
  mark: 'marked non-recoverable',
  collect: 'recorded a recovery collection on',
  settle: 'settled the recovery of',
  restore: 'restored',
  reverse: 'reversed a recovery collection on',
};

function rowData(row: Pick<AuditRow, 'operation' | 'oldData' | 'newData'>): AuditData {
  return (row.operation === 'DELETE' ? row.oldData : row.newData ?? row.oldData) ?? {};
}

function str(value: unknown): string | null {
  return value === null || value === undefined || value === '' ? null : String(value);
}

/** "Repayment #812", "Loan #57 (Ravi K)", "Member #9 (Ravi K)", "Chit fund #3 (Gold 1L)". */
export function recordLabel(row: Pick<AuditRow, 'tableName' | 'recordId' | 'operation' | 'oldData' | 'newData'>, refs: AuditRefs = {}): string {
  const data = rowData(row);
  const id = row.recordId ?? data.id;
  const label = tableLabel(row.tableName);
  if (id === null || id === undefined) return label;
  let name: string | null = null;
  switch (row.tableName) {
    case 'Loan':
      name = refs[`Loan:${id}`] ?? (data.borrowerId != null ? refs[`GlobalMember:${data.borrowerId}`] : null) ?? null;
      break;
    case 'Member':
      name = refs[`Member:${id}`] ?? (data.globalMemberId != null ? refs[`GlobalMember:${data.globalMemberId}`] : null) ?? null;
      break;
    case 'GlobalMember':
    case 'ChitFund':
    case 'ChitFundTemplate':
    case 'Partner':
    case 'User':
      name = str(data.name) ?? refs[`${row.tableName}:${id}`] ?? null;
      break;
    default:
      name = null;
  }
  return name ? `${label} #${id} (${name})` : `${label} #${id}`;
}

/** " on Loan #57 (Ravi K)" / " in Chit fund #3 (Gold 1L)" for child records, else "". */
function parentContext(row: AuditRow, refs: AuditRefs): string {
  const data = rowData(row);
  const parts: string[] = [];
  if (row.tableName === 'Contribution' && data.memberId != null) {
    const who = refs[`Member:${data.memberId}`];
    parts.push(`${who ? `from ${who}` : `from member #${data.memberId}`}${data.month != null ? `, month ${data.month}` : ''}`);
  } else if (row.tableName === 'Auction') {
    const who = data.winnerId != null ? refs[`Member:${data.winnerId}`] : null;
    parts.push(`${data.month != null ? `month ${data.month}` : ''}${who ? `${data.month != null ? ', ' : ''}won by ${who}` : ''}`);
  } else if ((row.tableName === 'AuctionBooking' || row.tableName === 'ChitFundFixedAmount') && data.month != null) {
    const who = data.memberId != null ? refs[`Member:${data.memberId}`] : null;
    parts.push(`month ${data.month}${who ? `, ${who}` : ''}`);
  } else if ((row.tableName === 'Repayment' || row.tableName === 'PaymentSchedule') && data.period != null) {
    parts.push(`period ${data.period}`);
  }
  const detail = parts.filter(Boolean).join('');
  let text = detail ? ` (${detail})` : '';
  if (data.loanId != null && row.tableName !== 'Loan') text += ` on ${refLabel('Loan', data.loanId, refs)}`;
  else if (data.chitFundId != null && row.tableName !== 'ChitFund') text += ` in ${refLabel('ChitFund', data.chitFundId, refs)}`;
  else if (row.tableName === 'Transaction' && data.contributionId != null) text += ` on ${refLabel('Contribution', data.contributionId, refs)}`;
  else if (row.tableName === 'Transaction' && data.auctionId != null) text += ` on ${refLabel('Auction', data.auctionId, refs)}`;
  return text;
}

/** Signed money for a headline: "+₹10,000" / "−₹5,000" (a real minus sign). */
function signedMoney(value: unknown): string {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  return formatMoney(n, { decimals: Number.isInteger(n) ? 0 : 2, signed: true }).replace(/^-/, '\u2212');
}

/**
 * A new ledger correction entry (lib/ledger), or null for any other row:
 *   REVERSAL   "reversed Loan disbursement #123 on Loan #57 (Ravi K) (−₹30,000)"
 *   ADJUSTMENT "adjusted Loan disbursement on Loan #57 (Ravi K) by +₹10,000"
 *   TOPUP      "recorded a top-up on Loan #57 (Ravi K) — ₹10,000"
 */
export function describeLedgerCorrection(row: Pick<AuditRow, 'tableName' | 'operation' | 'oldData' | 'newData'>, refs: AuditRefs = {}): string | null {
  if (row.tableName !== 'Transaction' || row.operation !== 'INSERT') return null;
  const data = rowData(row);
  const kind = data.entryKind;
  if (kind !== 'REVERSAL' && kind !== 'ADJUSTMENT' && kind !== 'TOPUP') return null;
  const context = parentContext(row as AuditRow, refs);
  const type = ledgerTypeLabel(str(data.type));
  if (kind === 'REVERSAL') {
    const original = data.reversesId != null ? ` #${data.reversesId}` : '';
    return `reversed ${type}${original}${context} (${signedMoney(data.amount)})`;
  }
  if (kind === 'ADJUSTMENT') return `adjusted ${type}${context} by ${signedMoney(data.amount)}`;
  return `recorded a top-up${context} — ${formatFieldValue('Transaction', 'amount', data.amount, refs)}`;
}

/**
 * The record's amount for a headline: creates and deletes show it; an edit shows "old → new" only
 * when the amount itself changed (an edit of the purpose is not about the amount).
 */
function amountText(row: AuditRow): string {
  const field = row.tableName === 'ChitFund' || row.tableName === 'ChitFundTemplate' ? 'totalAmount' : 'amount';
  if (row.operation === 'UPDATE') {
    if (!row.changedFields.includes(field)) return '';
    return ` — ${formatFieldValue(row.tableName, field, row.oldData?.[field])} → ${formatFieldValue(row.tableName, field, row.newData?.[field])}`;
  }
  const value = rowData(row)[field];
  if (typeof value !== 'number') return '';
  return ` — ${formatFieldValue(row.tableName, field, value)}`;
}

function changedList(row: AuditRow): string {
  const labels = (row.changedFields ?? [])
    .filter((field) => !isHiddenField(row.tableName, field, 'diff'))
    .map((field) => fieldLabel(row.tableName, field).toLowerCase());
  if (!labels.length) return '';
  const shown = labels.slice(0, 3).join(', ');
  return `: ${shown}${labels.length > 3 ? ` +${labels.length - 3} more` : ''}`;
}

/**
 * What happened, without the actor: "deleted Repayment #812 (period 4) on Loan #57 (Ravi K) —
 * ₹2,500". The /audit list shows the actor in its own column; eventSentence() adds it.
 */
export function describeEvent(event: Pick<AuditEvent, 'primary' | 'rowCount' | 'children' | 'refs' | 'recordSnapshot'>): string {
  const row = event.primary;
  const refs = event.refs ?? {};
  const action = row.action ?? '';
  const data = rowData(row);

  if (row.operation === 'SNAPSHOT') {
    if (event.recordSnapshot) {
      const others = event.rowCount - 1;
      const related = others > 0 ? ` and ${others.toLocaleString('en-IN')} related record${others === 1 ? '' : 's'}` : '';
      return `Baseline at go-live: ${recordLabel(row, refs)}${related}`;
    }
    return `Baseline snapshot at go-live: ${event.rowCount.toLocaleString('en-IN')} record${event.rowCount === 1 ? '' : 's'}`;
  }
  if (row.operation === 'EVENT') {
    const details = row.newData ?? {};
    // auth.partner-login*: a sign-in by partner id that the app used to have; old events remain.
    if (action === 'auth.login' || action === 'auth.partner-login') return details.twoStep === 'backup-code' ? 'signed in with a backup code' : 'signed in';
    if (action === 'auth.logout') return 'signed out';
    if (action === 'auth.login.failed' || action === 'auth.partner-login.failed') {
      const who = str(details.email) ?? (details.partnerId != null ? `partner #${details.partnerId}` : null);
      const why = str(details.reason)?.replace(/-/g, ' ');
      return `failed sign-in${who ? ` as ${who}` : ''}${why ? ` (${why})` : ''}`;
    }
    if (action === 'user.send-verification') return `emailed a verification link to ${str(details.email) ?? 'a login'}${details.name ? ` for ${details.name}` : ''}`;
    if (action === 'user.password-link') return `${details.delivery === 'email' ? `emailed a password link to ${str(details.email)}` : 'created a password link to share'}${details.name ? ` for ${details.name}` : ''}`;
    if (action === 'transactions.recalculate-balances') {
      const count = typeof details.count === 'number' ? ` (${details.count.toLocaleString('en-IN')} ${details.count === 1 ? 'transaction' : 'transactions'})` : '';
      return `recalculated running balances${count}`;
    }
    if (action.startsWith('export.')) {
      const what = EXPORT_LABELS[action.slice('export.'.length)] ?? action.slice('export.'.length).replace(/-/g, ' ');
      const count = typeof details.count === 'number' ? ` (${details.count.toLocaleString('en-IN')} ${details.count === 1 ? 'row' : 'rows'})` : '';
      return `exported ${what}${count}`;
    }
    return action ? action.replace(/[.-]/g, ' ') : 'event';
  }

  const target = recordLabel(row, refs);
  const context = parentContext(row, refs);
  const amount = amountText(row);
  const sameTable = 1 + event.children.filter((c) => c.tableName === row.tableName && c.operation === row.operation && !c.sideEffect).reduce((n, c) => n + c.count, 0);

  if (action === 'ledger.backfill-links') {
    // The one-time migration that linked existing ledger entries to their records (20261213).
    return `linked ${sameTable.toLocaleString('en-IN')} existing ${tableLabelPlural('Transaction', sameTable)} to their loans, contributions and auctions (one-time update)`;
  }
  if (action === 'transaction.classify') return `classified ${sameTable} ${tableLabelPlural('Transaction', sameTable)}${sameTable === 1 ? ` (${target})` : ''}`;
  if (action === 'transactions.recalculate-balances') return 'recalculated running balances';
  if (action === 'template.archive') return `archived ${target}`;
  if (action === 'contribution.balance-payment') return `recorded a balance payment for ${target}${context}${amount}`;
  if (action === 'user.set-password') return `set the password of ${target}`;
  if (action === 'user.reset-password') return `set a new password for ${target} with a password link`;
  if (action === 'user.create-superadmin') return `created the superadmin ${target} on the server`;
  if (action === 'user.reset-superadmin-password') return `reset the superadmin password of ${target} on the server`;
  if (action === 'user.two-step-on') return `turned on two-step login for ${target}`;
  if (action === 'user.two-step-off') return `turned off two-step login for ${target} on the server`;
  if (action === 'user.change-email') return `changed the email of ${target}`;
  if (action === 'user.verify-email') return `verified the email of ${target}`;
  if (action === 'user.change-password') return `changed the password of ${target}`;
  if (action === 'chitfund.member.add' && row.tableName === 'Member') return `added ${target} to ${refLabel('ChitFund', data.chitFundId, refs)}`;
  if (action === 'chitfund.member.remove' && row.tableName === 'Member') return `removed ${target} from ${refLabel('ChitFund', data.chitFundId, refs)}`;
  if (action === 'loan.topup') {
    // The loan's UPDATE is the headline row; the top-up is the difference in its amount.
    const loanLabel = row.tableName === 'Loan' ? target : refLabel('Loan', data.loanId, refs);
    const added = row.tableName === 'Loan' && typeof row.newData?.amount === 'number' && typeof row.oldData?.amount === 'number'
      ? row.newData.amount - row.oldData.amount
      : row.tableName === 'LoanTopUp' || (row.tableName === 'Transaction' && data.entryKind === 'TOPUP') ? data.amount : null;
    return `recorded a top-up on ${loanLabel}${typeof added === 'number' ? ` — ${formatFieldValue('Loan', 'amount', added, refs)}` : ''}`;
  }
  if (action.startsWith('loan.recovery.')) {
    const verb = RECOVERY_VERBS[action.slice('loan.recovery.'.length)];
    if (verb) return `${verb} ${row.tableName === 'Loan' ? target : refLabel('Loan', data.loanId, refs)}`;
  }

  const correction = describeLedgerCorrection(row, refs);
  if (correction) return correction;
  if (row.operation === 'INSERT') {
    const verb = row.tableName === 'Transaction' ? 'recorded' : CHILD_TABLES.has(row.tableName) ? 'added' : 'created';
    return `${verb} ${target}${context}${amount}`;
  }
  if (row.operation === 'DELETE') return `deleted ${target}${context}${amount}`;
  if (row.operation === 'UPDATE') {
    if (isSideEffectRow(row)) return `unlinked ${target}${context}`;
    return `edited ${target}${context}${changedList(row)}${amount}`;
  }
  return `${row.operation.toLowerCase()} ${target}`;
}

/** "Ravi (partner) deleted Repayment #812 on Loan #57 — ₹2,500 · reason: duplicate". */
export function eventSentence(event: Pick<AuditEvent, 'primary' | 'rowCount' | 'children' | 'refs'>): string {
  const actor = actorDisplay(event.primary);
  const text = describeEvent(event);
  const reason = event.primary.reason ? ` · reason: ${event.primary.reason}` : '';
  if (event.primary.operation === 'SNAPSHOT') return `${text}${reason}`;
  const who = actor.kind === 'admin' || actor.kind === 'partner' ? `${actor.name} (${actor.badge})` : actor.kind === 'unknown' ? actor.name : capitalize(actor.badge);
  return `${who} ${text}${reason}`;
}

/** "also 2 transactions deleted, 1 repayment unlinked" (child rows of an event), or "". */
export function childrenSummary(children: readonly AuditChildCount[]): string {
  if (!children.length) return '';
  const verb = (c: AuditChildCount) =>
    c.sideEffect ? 'unlinked' : c.operation === 'INSERT' ? 'added' : c.operation === 'DELETE' ? 'deleted' : c.operation === 'UPDATE' ? 'edited' : c.operation === 'SNAPSHOT' ? 'in the snapshot' : 'logged';
  return children.map((c) => `${c.count.toLocaleString('en-IN')} ${tableLabelPlural(c.tableName, c.count)} ${verb(c)}`).join(', ');
}

/** "Created" / "Edited" / "Deleted" / "Event" / "Snapshot" for a row's operation. */
export function operationLabel(operation: string): string {
  switch (operation) {
    case 'INSERT':
      return 'Created';
    case 'UPDATE':
      return 'Edited';
    case 'DELETE':
      return 'Deleted';
    case 'SNAPSHOT':
      return 'Snapshot';
    default:
      return 'Event';
  }
}

/** "deleted Repayment #812" → "Deleted Repayment #812". */
export function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/**
 * The app page that shows a row's record (or its parent), or null: Loan → /loans/57, a repayment
 * → its loan, a contribution → its chit fund, a member → /members/9. Not offered for deletes.
 */
export function recordHref(row: Pick<AuditRow, 'tableName' | 'recordId' | 'operation' | 'oldData' | 'newData'>): string | null {
  if (row.operation === 'DELETE' || row.operation === 'EVENT') return null;
  const data = row.newData ?? row.oldData ?? {};
  const id = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);
  switch (row.tableName) {
    case 'Loan':
      return id(row.recordId) ? `/loans/${row.recordId}` : null;
    case 'Repayment':
    case 'PaymentSchedule':
    case 'LoanRecoveryEvent':
      return id(data.loanId) ? `/loans/${data.loanId}` : null;
    case 'ChitFund':
      return id(row.recordId) ? `/chit-funds/${row.recordId}` : null;
    case 'Contribution':
    case 'Auction':
    case 'Member':
    case 'AuctionBooking':
    case 'ChitFundFixedAmount':
      return id(data.chitFundId) ? `/chit-funds/${data.chitFundId}` : null;
    case 'GlobalMember':
      return id(row.recordId) ? `/members/${row.recordId}` : null;
    case 'ChitFundTemplate':
      return id(row.recordId) ? `/chit-fund-templates/${row.recordId}` : null;
    case 'Transaction':
      // The entry itself (the list's `txn` focus); a reversal also shows the entry it cancels.
      if (!id(row.recordId)) return '/transactions';
      return `/transactions?txn=${id(data.reversesId) ? `${data.reversesId},` : ''}${row.recordId}`;
    case 'Partner':
      return '/partners';
    case 'User':
      return '/users';
    default:
      return null;
  }
}

/** Link text for recordHref(). */
export function recordHrefLabel(href: string): string {
  if (href.startsWith('/loans/')) return 'Open loan';
  if (href.startsWith('/chit-funds/')) return 'Open chit fund';
  if (href.startsWith('/members/')) return 'Open member';
  if (href.startsWith('/chit-fund-templates/')) return 'Open template';
  if (href === '/transactions' || href.startsWith('/transactions?')) return 'Open transactions';
  if (href === '/partners') return 'Open partners';
  if (href === '/users') return 'Open users';
  return 'Open';
}
