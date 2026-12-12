/**
 * Audit log queries (GET /api/audit, app/api/audit/route.ts). Everything is scoped to one data
 * owner: `"dataOwnerId" = owner`, the org of the signed-in admin or partner login
 * (getCurrentUserId). Another owner's rows never leave the database.
 *
 * EVENTS. The audit trigger writes one row per changed record; rows written by one database
 * transaction share a txId and form one user-level event (a loan delete = its Loan, Repayment,
 * Transaction and PaymentSchedule rows plus FK side effects). Rows of one request that used
 * several transactions (same requestId, different txIds) stay separate events. The baseline
 * SNAPSHOT rows were written by the migration in one transaction, so they are one event.
 *
 * PRIMARY ROW (the headline): lowest primaryRank() (lib/auditFormat.ts), ties by lowest id:
 *   0 the row of the action's own table (loan.delete → the Loan row, auth.* → the EVENT row)
 *   1 any INSERT / DELETE · 2 any UPDATE · 3 EVENT · 4 SNAPSHOT
 *   5 FK side effects: an UPDATE that only nulled link columns (ON DELETE SET NULL), e.g.
 *     Repayment.transactionId when its Transaction was deleted. They are only ever children.
 * rankSql below is the same rule in SQL; the list pages events in Postgres (DISTINCT ON txId),
 * so pagination, counts and filters are by event, never by row.
 *
 * FILTERS (all optional; events match on their primary row unless noted):
 *   from, to   YYYY-MM-DD, inclusive, server-local days (as lib/activitiesList.ts)
 *   actor      a user id (actorUserId), 'system' (source system) or 'database' (source db)
 *   entity     AUDIT_ENTITIES: from the action prefix, else from the table (db writes)
 *   operation  create | edit | delete | event (INSERT / UPDATE / DELETE / EVENT or SNAPSHOT)
 *   source     app | system | db
 *   q          any row of the event: record id ("57" or "#57"), or text in actor name, action,
 *              reason, request id or a `name` column of the data
 *   order      'desc' (default, newest first) | 'asc'
 * All values are bound parameters; only whitelisted constants are spliced into SQL.
 */
import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { buildMeta, MAX_PAGE_SIZE, type ListMeta, type SortOrder } from './list/types';
import {
  ACTION_ENTITIES,
  AUDIT_ENTITIES,
  AUDIT_OPERATIONS,
  AUDIT_SOURCES,
  AUDITED_TABLES,
  FK_NULLABLE_FIELDS,
  FK_TABLES,
  TABLE_ENTITY,
  entityOf,
  groupRowsIntoEvents,
  opKeyOf,
  pickPrimaryRow,
  type AuditChildCount,
  type AuditEntity,
  type AuditEvent,
  type AuditOpKey,
  type AuditRefs,
  type AuditRow,
} from './auditFormat';

export const AUDIT_LIST_SORTS = ['time'] as const;
export const AUDIT_EXPORT_MAX_EVENTS = 10_000;
export const AUDIT_EVENT_MAX_ROWS = 500;
export const AUDIT_RECORD_MAX_ROWS = 2_000;

export interface AuditListQuery {
  page: number;
  pageSize: number;
  q: string | null;
  from: string | null;
  to: string | null;
  /** A user id, or 'system' / 'database'. */
  actor: number | 'system' | 'database' | null;
  entity: AuditEntity | null;
  operation: AuditOpKey | null;
  source: (typeof AUDIT_SOURCES)[number] | null;
  sort: 'time';
  order: SortOrder;
}

export interface AuditListResult {
  events: AuditEvent[];
  meta: ListMeta;
  summary: { historyStart: string | null };
}

export class AuditQueryError extends Error {}

type SearchParamsLike = Pick<URLSearchParams, 'get'>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ALL = 'all';

function positiveInt(value: string | null, fallback: number): number {
  const n = parseInt(value ?? '', 10);
  return n > 0 ? n : fallback;
}

function validDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

/** Reads a filter: missing, '' and 'all' → null. */
function param(searchParams: SearchParamsLike, name: string): string | null {
  const value = searchParams.get(name);
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed && trimmed !== ALL ? trimmed : null;
}

function oneOf<T extends string>(value: string | null, allowed: readonly T[], name: string): T | null {
  if (value === null) return null;
  if (!(allowed as readonly string[]).includes(value)) throw new AuditQueryError(`Invalid ${name}`);
  return value as T;
}

/**
 * Parses and validates the list / export params. Paging follows the list contract (lenient,
 * capped at MAX_PAGE_SIZE); a bad filter value throws AuditQueryError (the route answers 400).
 */
export function parseAuditListQuery(searchParams: SearchParamsLike): AuditListQuery {
  const from = param(searchParams, 'from');
  const to = param(searchParams, 'to');
  if (from && !validDay(from)) throw new AuditQueryError('Invalid from date (YYYY-MM-DD)');
  if (to && !validDay(to)) throw new AuditQueryError('Invalid to date (YYYY-MM-DD)');
  if (from && to && from > to) throw new AuditQueryError('from is after to');

  const rawActor = param(searchParams, 'actor');
  let actor: AuditListQuery['actor'] = null;
  if (rawActor === 'system' || rawActor === 'database') actor = rawActor;
  else if (rawActor !== null) {
    if (!/^\d{1,9}$/.test(rawActor) || Number(rawActor) <= 0) throw new AuditQueryError('Invalid actor');
    actor = Number(rawActor);
  }

  const sort = param(searchParams, 'sort');
  if (sort !== null && !(AUDIT_LIST_SORTS as readonly string[]).includes(sort)) throw new AuditQueryError('Invalid sort');
  const order = param(searchParams, 'order');
  if (order !== null && order !== 'asc' && order !== 'desc') throw new AuditQueryError('Invalid order');

  return {
    page: positiveInt(searchParams.get('page'), 1),
    pageSize: Math.min(positiveInt(searchParams.get('pageSize'), 10), MAX_PAGE_SIZE),
    q: (searchParams.get('q') ?? '').trim().slice(0, 200) || null,
    from,
    to,
    actor,
    entity: oneOf(param(searchParams, 'entity'), AUDIT_ENTITIES, 'entity'),
    operation: oneOf(param(searchParams, 'operation'), AUDIT_OPERATIONS, 'operation'),
    source: oneOf(param(searchParams, 'source'), AUDIT_SOURCES, 'source'),
    sort: 'time',
    order: order === 'asc' ? 'asc' : 'desc',
  };
}

/** The filters of a query as plain values (export file, export.audit event details). */
export function describeFilters(query: AuditListQuery): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const name of ['q', 'from', 'to', 'actor', 'entity', 'operation', 'source'] as const) {
    const value = query[name];
    if (value !== null && value !== undefined) out[name] = value;
  }
  if (query.order === 'asc') out.order = 'asc';
  return out;
}

// ───────────────────────────────────────────────────────────── SQL pieces

/** Escape LIKE wildcards so `q` is matched literally. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Table that headlines an event with this row's action (NULL when the action names none). */
const primaryTableSql = Prisma.sql`(CASE ${Prisma.join(
  ACTION_ENTITIES.map((e) => Prisma.sql`WHEN a.action LIKE ${`${e.prefix}%`} THEN ${e.table}::text`),
  ' '
)} END)`;

/** Filter entity of a row: action prefix first, else its table. */
const entitySql = Prisma.sql`COALESCE(
  (CASE ${Prisma.join(ACTION_ENTITIES.map((e) => Prisma.sql`WHEN a.action LIKE ${`${e.prefix}%`} THEN ${e.entity}::text`), ' ')} END),
  (CASE a."tableName" ${Prisma.join(Object.entries(TABLE_ENTITY).map(([table, entity]) => Prisma.sql`WHEN ${table}::text THEN ${entity}::text`), ' ')} END))`;

const opSql = Prisma.sql`(CASE a.operation WHEN 'INSERT' THEN 'create' WHEN 'UPDATE' THEN 'edit' WHEN 'DELETE' THEN 'delete' ELSE 'event' END)`;

/** FK side effect: an UPDATE that only nulled link columns (isSideEffectRow). */
const sideEffectSql = Prisma.sql`(a.operation = 'UPDATE' AND cardinality(a."changedFields") > 0
  AND a."changedFields" <@ ${[...FK_NULLABLE_FIELDS]}::text[]
  AND NOT EXISTS (SELECT 1 FROM unnest(a."changedFields") AS f(name) WHERE a."newData" -> f.name IS NOT NULL AND a."newData" -> f.name <> 'null'::jsonb))`;

/** primaryRank() in SQL. */
const rankSql = Prisma.sql`(CASE
  WHEN a.operation = 'SNAPSHOT' THEN 4
  WHEN ${sideEffectSql} THEN 5
  WHEN a."tableName" = ${primaryTableSql} THEN 0
  WHEN a.operation IN ('DELETE', 'INSERT') THEN 1
  WHEN a.operation = 'UPDATE' THEN 2
  ELSE 3 END)`;

const ROW_COLUMNS = Prisma.sql`a.id, a."occurredAt", a."txId", a."requestId", a.source, a.action, a.reason, a."actorUserId",
  a."actorName", a."actorPartnerId", a."dataOwnerId", a.ip, a."userAgent", a."dbUser", a."tableName", a."recordId",
  a.operation, a."oldData", a."newData", a."changedFields"`;

interface RawRow {
  id: bigint;
  occurredAt: Date;
  txId: bigint;
  requestId: string | null;
  source: string;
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
  operation: string;
  oldData: Record<string, unknown> | null;
  newData: Record<string, unknown> | null;
  changedFields: string[] | null;
}

export function toAuditRow(r: RawRow): AuditRow {
  return {
    id: Number(r.id),
    occurredAt: new Date(r.occurredAt).toISOString(),
    txId: String(r.txId),
    requestId: r.requestId,
    source: r.source,
    action: r.action,
    reason: r.reason,
    actorUserId: r.actorUserId,
    actorName: r.actorName,
    actorPartnerId: r.actorPartnerId,
    dataOwnerId: r.dataOwnerId,
    ip: r.ip,
    userAgent: r.userAgent,
    dbUser: r.dbUser,
    tableName: r.tableName,
    recordId: r.recordId,
    operation: r.operation,
    oldData: r.oldData,
    newData: r.newData,
    changedFields: r.changedFields ?? [],
  };
}

function eventFilters(query: AuditListQuery): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];
  if (query.entity) conditions.push(Prisma.sql`ev.entity = ${query.entity}`);
  if (query.operation) conditions.push(Prisma.sql`ev.op = ${query.operation}`);
  if (query.source) conditions.push(Prisma.sql`ev.source = ${query.source}`);
  if (query.actor === 'system') conditions.push(Prisma.sql`ev.source = 'system'`);
  else if (query.actor === 'database') conditions.push(Prisma.sql`ev.source = 'db'`);
  else if (typeof query.actor === 'number') conditions.push(Prisma.sql`ev."actorUserId" = ${query.actor}`);
  if (query.q) conditions.push(Prisma.sql`ev.qhit`);
  return conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
}

function qHitSql(q: string | null): Prisma.Sql {
  if (!q) return Prisma.sql`false`;
  const pattern = likePattern(q);
  const parts: Prisma.Sql[] = [
    Prisma.sql`a."actorName" ILIKE ${pattern}`,
    Prisma.sql`a.action ILIKE ${pattern}`,
    Prisma.sql`a.reason ILIKE ${pattern}`,
    Prisma.sql`a."requestId" = ${q}`,
    Prisma.sql`a."newData" ->> 'name' ILIKE ${pattern}`,
    Prisma.sql`a."oldData" ->> 'name' ILIKE ${pattern}`,
  ];
  const id = /^#?(\d{1,9})$/.exec(q);
  if (id) parts.push(Prisma.sql`a."recordId" = ${Number(id[1])}`);
  return Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
}

/**
 * The events CTE: one row per txId of the owner (primary row's id, time, actor, source, entity,
 * op, row count and whether any row matches q). Date bounds apply to rows: every row of a
 * transaction has the same occurredAt (now() is the transaction start).
 */
function eventsCte(owner: number, query: AuditListQuery): Prisma.Sql {
  const rowConditions: Prisma.Sql[] = [Prisma.sql`a."dataOwnerId" = ${owner}`];
  // No `Z`: the server's local midnight, as lib/activitiesList.ts.
  if (query.from) rowConditions.push(Prisma.sql`a."occurredAt" >= ${new Date(`${query.from}T00:00:00`)}`);
  if (query.to) rowConditions.push(Prisma.sql`a."occurredAt" <= ${new Date(`${query.to}T23:59:59.999`)}`);
  return Prisma.sql`
    WITH r AS (
      SELECT a.id, a."txId", a."occurredAt", a.source, a."actorUserId", ${entitySql} AS entity, ${opSql} AS op,
             ${rankSql} AS rank, ${qHitSql(query.q)} AS qhit
      FROM "AuditLog" a
      WHERE ${Prisma.join(rowConditions, ' AND ')}
    ),
    p AS (
      SELECT DISTINCT ON (r."txId") r.id, r."txId", r."occurredAt", r.source, r."actorUserId", r.entity, r.op
      FROM r ORDER BY r."txId", r.rank, r.id
    ),
    g AS (
      SELECT r."txId", COUNT(*)::int AS n, bool_or(r.qhit) AS qhit FROM r GROUP BY r."txId"
    ),
    ev AS (
      SELECT p.*, g.n, g.qhit FROM p JOIN g ON g."txId" = p."txId"
    )`;
}

interface RawEvent {
  id: bigint;
  txId: bigint;
  n: number;
}

async function loadEventPage(owner: number, query: AuditListQuery, limit: number, offset: number): Promise<{ events: AuditEvent[]; totalCount: number }> {
  const cte = eventsCte(owner, query);
  const where = eventFilters(query);
  const direction = Prisma.raw(query.order === 'asc' ? 'ASC' : 'DESC');
  const [page, counted] = await Promise.all([
    prisma.$queryRaw<RawEvent[]>`${cte}
      SELECT ev.id, ev."txId", ev.n FROM ev ${where}
      ORDER BY ev."occurredAt" ${direction}, ev.id ${direction}
      LIMIT ${limit} OFFSET ${offset}`,
    prisma.$queryRaw<{ n: number }[]>`${cte} SELECT COUNT(*)::int AS n FROM ev ${where}`,
  ]);
  const events = await hydrateEvents(owner, page);
  return { events, totalCount: counted[0]?.n ?? 0 };
}

/** Full primary rows, child counts and names for a page of events (in page order). */
async function hydrateEvents(owner: number, page: RawEvent[]): Promise<AuditEvent[]> {
  if (!page.length) return [];
  const ids = page.map((e) => e.id.toString());
  const txIds = page.map((e) => e.txId.toString());
  const [primaries, children] = await Promise.all([
    prisma.$queryRaw<RawRow[]>`SELECT ${ROW_COLUMNS} FROM "AuditLog" a WHERE a.id = ANY(${ids}::bigint[]) AND a."dataOwnerId" = ${owner}`,
    prisma.$queryRaw<{ txId: bigint; tableName: string; operation: string; sideEffect: boolean; count: number }[]>`
      SELECT a."txId", a."tableName", a.operation, ${sideEffectSql} AS "sideEffect", COUNT(*)::int AS count
      FROM "AuditLog" a
      WHERE a."txId" = ANY(${txIds}::bigint[]) AND a."dataOwnerId" = ${owner} AND a.id <> ALL(${ids}::bigint[])
      GROUP BY 1, 2, 3, 4`,
  ]);
  const rowById = new Map(primaries.map((r) => [String(r.id), toAuditRow(r)]));
  const childrenByTx = new Map<string, AuditChildCount[]>();
  for (const c of children) {
    const key = String(c.txId);
    const list = childrenByTx.get(key) ?? [];
    list.push({ tableName: c.tableName, operation: c.operation, count: c.count, sideEffect: c.sideEffect });
    childrenByTx.set(key, list);
  }
  const rows = page.map((e) => rowById.get(e.id.toString())).filter((r): r is AuditRow => !!r);
  const refs = await resolveRefs(owner, rows);
  return page.flatMap((e) => {
    const primary = rowById.get(e.id.toString());
    if (!primary) return [];
    const list = (childrenByTx.get(primary.txId) ?? []).sort(
      (a, b) => Number(a.sideEffect) - Number(b.sideEffect) || b.count - a.count || a.tableName.localeCompare(b.tableName)
    );
    return [{
      txId: primary.txId,
      occurredAt: primary.occurredAt,
      rowCount: e.n,
      primary,
      entity: entityOf(primary),
      op: opKeyOf(primary.operation),
      children: list,
      refs: pickRefs(refs, [primary]),
    }];
  });
}

export async function getAuditList(owner: number, query: AuditListQuery): Promise<AuditListResult> {
  const { page, pageSize } = query;
  const [{ events, totalCount }, historyStart] = await Promise.all([
    loadEventPage(owner, query, pageSize, (page - 1) * pageSize),
    getHistoryStart(owner),
  ]);
  return {
    events,
    meta: buildMeta({ page, pageSize, totalCount, sort: query.sort, order: query.order, q: query.q }),
    summary: { historyStart },
  };
}

/** Events for the Excel export: same filters, first AUDIT_EXPORT_MAX_EVENTS, plus whether more exist. */
export async function getAuditExport(owner: number, query: AuditListQuery): Promise<{ events: AuditEvent[]; totalCount: number; truncated: boolean }> {
  const { events, totalCount } = await loadEventPage(owner, query, AUDIT_EXPORT_MAX_EVENTS, 0);
  return { events, totalCount, truncated: totalCount > events.length };
}

/** When this owner's audit history starts (the baseline snapshot, else the first row). */
export async function getHistoryStart(owner: number): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ at: Date | null }[]>`SELECT MIN("occurredAt") AS at FROM "AuditLog" WHERE "dataOwnerId" = ${owner}`;
  return rows[0]?.at ? new Date(rows[0].at).toISOString() : null;
}

export interface AuditActorOption {
  id: number;
  name: string;
  partner: boolean;
}

/** People who appear as actors in this owner's log (latest name each), for the actor filter. */
export async function getAuditActors(owner: number): Promise<AuditActorOption[]> {
  const rows = await prisma.$queryRaw<{ id: number; name: string | null; partner: boolean }[]>`
    SELECT DISTINCT ON (a."actorUserId") a."actorUserId" AS id, a."actorName" AS name,
           (a."actorPartnerId" IS NOT NULL OR a."actorUserId" <> a."dataOwnerId") AS partner
    FROM "AuditLog" a
    WHERE a."dataOwnerId" = ${owner} AND a."actorUserId" IS NOT NULL
    ORDER BY a."actorUserId", a.id DESC`;
  return rows
    .map((r) => ({ id: r.id, name: r.name || `User #${r.id}`, partner: !!r.partner }))
    .sort((a, b) => Number(a.partner) - Number(b.partner) || a.name.localeCompare(b.name));
}

export interface AuditEventDetail {
  event: AuditEvent;
  /** Every row of the event (at most AUDIT_EVENT_MAX_ROWS, primary first, then by id). */
  rows: AuditRow[];
  truncated: boolean;
}

/** One event (all rows of a txId) for the detail sheet, or null when this owner has none. */
export async function getAuditEvent(owner: number, txId: string): Promise<AuditEventDetail | null> {
  const [rawRows, totals] = await Promise.all([
    prisma.$queryRaw<RawRow[]>`
      SELECT ${ROW_COLUMNS} FROM "AuditLog" a
      WHERE a."txId" = ${txId}::bigint AND a."dataOwnerId" = ${owner}
      ORDER BY ${rankSql}, a.id
      LIMIT ${AUDIT_EVENT_MAX_ROWS}`,
    prisma.$queryRaw<{ tableName: string; operation: string; sideEffect: boolean; count: number }[]>`
      SELECT a."tableName", a.operation, ${sideEffectSql} AS "sideEffect", COUNT(*)::int AS count
      FROM "AuditLog" a WHERE a."txId" = ${txId}::bigint AND a."dataOwnerId" = ${owner}
      GROUP BY 1, 2, 3`,
  ]);
  if (!rawRows.length) return null;
  const rows = rawRows.map(toAuditRow);
  const primary = pickPrimaryRow(rows) as AuditRow;
  const rowCount = totals.reduce((n, t) => n + t.count, 0);
  // Child counts over the whole event (not only the rows returned), minus the primary row.
  const children: AuditChildCount[] = totals
    .map((t) => {
      const isPrimaryGroup = t.tableName === primary.tableName && t.operation === primary.operation && !t.sideEffect;
      return { tableName: t.tableName, operation: t.operation, sideEffect: t.sideEffect, count: t.count - (isPrimaryGroup ? 1 : 0) };
    })
    .filter((t) => t.count > 0)
    .sort((a, b) => Number(a.sideEffect) - Number(b.sideEffect) || b.count - a.count || a.tableName.localeCompare(b.tableName));
  const refs = await resolveRefs(owner, rows);
  const ordered = [primary, ...rows.filter((r) => r.id !== primary.id).sort((a, b) => a.id - b.id)];
  return {
    event: { txId: primary.txId, occurredAt: primary.occurredAt, rowCount, primary, entity: entityOf(primary), op: opKeyOf(primary.operation), children, refs },
    rows: ordered,
    truncated: rowCount > rows.length,
  };
}

// ───────────────────────────────────────────────────────────── record history

export type AuditedTable = (typeof AUDITED_TABLES)[number];

/**
 * Child records whose rows belong in a record's history. Processed in order, so later entries can
 * use rows found by earlier ones.
 *   { table, fk, parent? }  rows of `table` whose data[fk] is the id of a `parent` row found so far
 *                           (default: the record itself)
 *   { table, ref, from }    rows of `table` whose recordId appears as data[ref] in rows of `from`
 */
type Relation = { table: AuditedTable; fk: string; parent?: AuditedTable } | { table: AuditedTable; ref: string; from: AuditedTable };

export const RECORD_RELATIONS: Partial<Record<AuditedTable, Relation[]>> = {
  Loan: [
    { table: 'Repayment', fk: 'loanId' },
    { table: 'PaymentSchedule', fk: 'loanId' },
    { table: 'LoanRecoveryEvent', fk: 'loanId' },
    { table: 'Transaction', ref: 'transactionId', from: 'Loan' },
    { table: 'Transaction', ref: 'transactionId', from: 'Repayment' },
  ],
  ChitFund: [
    { table: 'Member', fk: 'chitFundId' },
    { table: 'Contribution', fk: 'chitFundId' },
    { table: 'Auction', fk: 'chitFundId' },
    { table: 'AuctionBooking', fk: 'chitFundId' },
    { table: 'ChitFundFixedAmount', fk: 'chitFundId' },
    { table: 'Transaction', ref: 'transactionId', from: 'Contribution' },
    { table: 'Transaction', ref: 'transactionId', from: 'Auction' },
    { table: 'Transaction', fk: 'balanceContributionId', parent: 'Contribution' },
  ],
  GlobalMember: [
    { table: 'Member', fk: 'globalMemberId' },
    { table: 'Loan', fk: 'borrowerId' },
  ],
  Member: [
    { table: 'Contribution', fk: 'memberId' },
    { table: 'Auction', fk: 'winnerId' },
    { table: 'AuctionBooking', fk: 'memberId' },
  ],
  Contribution: [
    { table: 'Transaction', ref: 'transactionId', from: 'Contribution' },
    { table: 'Transaction', fk: 'balanceContributionId' },
  ],
  Repayment: [{ table: 'Transaction', ref: 'transactionId', from: 'Repayment' }],
  Auction: [{ table: 'Transaction', ref: 'transactionId', from: 'Auction' }],
  Transaction: [
    { table: 'Loan', fk: 'transactionId' },
    { table: 'Repayment', fk: 'transactionId' },
    { table: 'Contribution', fk: 'transactionId' },
    { table: 'Auction', fk: 'transactionId' },
  ],
  ChitFundTemplate: [{ table: 'ChitFund', fk: 'templateId' }],
  Partner: [{ table: 'User', fk: 'partnerId' }],
};

export interface AuditRecordHistory {
  table: AuditedTable;
  recordId: number;
  /** Events touching the record or its children, newest first (built from the related rows only). */
  events: AuditEvent[];
  /** The record's own rows, oldest first (SNAPSHOT/INSERT … DELETE). */
  rows: AuditRow[];
  /** Rows of related child records, oldest first. */
  childRows: AuditRow[];
  /** The record's last known state (DELETE: its oldData), or null if never logged. */
  lastKnown: Record<string, unknown> | null;
  deleted: boolean;
  truncated: boolean;
}

export function isAuditedTable(value: string | null): value is AuditedTable {
  return value !== null && (AUDITED_TABLES as readonly string[]).includes(value);
}

function idsOf(rows: AuditRow[], table: string): number[] {
  return [...new Set(rows.filter((r) => r.tableName === table && r.recordId != null).map((r) => r.recordId as number))];
}

function refValues(rows: AuditRow[], table: string, field: string): number[] {
  const out = new Set<number>();
  for (const r of rows) {
    if (r.tableName !== table) continue;
    for (const data of [r.oldData, r.newData]) {
      const v = data?.[field];
      if (typeof v === 'number' && Number.isInteger(v)) out.add(v);
    }
  }
  return [...out];
}

/**
 * History of one record plus the child rows that reference it (RECORD_RELATIONS), scoped to the
 * owner. Deleted records keep their history: the DELETE row's oldData is `lastKnown`.
 */
export async function getRecordHistory(owner: number, table: AuditedTable, recordId: number): Promise<AuditRecordHistory> {
  const own = (
    await prisma.$queryRaw<RawRow[]>`
      SELECT ${ROW_COLUMNS} FROM "AuditLog" a
      WHERE a."tableName" = ${table} AND a."recordId" = ${recordId} AND a."dataOwnerId" = ${owner}
      ORDER BY a.id LIMIT ${AUDIT_RECORD_MAX_ROWS}`
  ).map(toAuditRow);

  const all: AuditRow[] = [...own];
  const seen = new Set(own.map((r) => r.id));
  let truncated = own.length >= AUDIT_RECORD_MAX_ROWS;

  for (const relation of RECORD_RELATIONS[table] ?? []) {
    if (all.length >= AUDIT_RECORD_MAX_ROWS) {
      truncated = true;
      break;
    }
    const limit = AUDIT_RECORD_MAX_ROWS - all.length;
    let found: RawRow[] = [];
    if ('fk' in relation) {
      const parents = relation.parent ? idsOf(all, relation.parent) : [recordId];
      if (!parents.length) continue;
      const keys = parents.map(String);
      found = await prisma.$queryRaw<RawRow[]>`
        SELECT ${ROW_COLUMNS} FROM "AuditLog" a
        WHERE a."tableName" = ${relation.table} AND a."dataOwnerId" = ${owner}
          AND (a."newData" ->> ${relation.fk} = ANY(${keys}::text[]) OR a."oldData" ->> ${relation.fk} = ANY(${keys}::text[]))
        ORDER BY a.id LIMIT ${limit}`;
    } else {
      const ids = refValues(all, relation.from, relation.ref);
      if (!ids.length) continue;
      found = await prisma.$queryRaw<RawRow[]>`
        SELECT ${ROW_COLUMNS} FROM "AuditLog" a
        WHERE a."tableName" = ${relation.table} AND a."recordId" = ANY(${ids}::int[]) AND a."dataOwnerId" = ${owner}
        ORDER BY a.id LIMIT ${limit}`;
    }
    if (found.length >= limit) truncated = true;
    for (const raw of found) {
      const row = toAuditRow(raw);
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      all.push(row);
    }
  }

  const refs = await resolveRefs(owner, all);
  const last = own[own.length - 1] ?? null;
  return {
    table,
    recordId,
    events: groupRowsIntoEvents(all, refs).map((event) => ({ ...event, refs: pickRefs(refs, all.filter((r) => r.txId === event.txId)) })),
    rows: own,
    childRows: all.filter((r) => !(r.tableName === table && r.recordId === recordId)).sort((a, b) => a.id - b.id),
    lastKnown: last ? (last.operation === 'DELETE' ? last.oldData : last.newData ?? last.oldData) : null,
    deleted: last?.operation === 'DELETE',
    truncated,
  };
}

// ───────────────────────────────────────────────────────────── names (refs)

const NAMED_TABLES = ['Loan', 'ChitFund', 'GlobalMember', 'Member', 'Partner', 'ChitFundTemplate', 'User'] as const;
type NamedTable = (typeof NAMED_TABLES)[number];

/** The (table, id) pairs a set of rows refers to: each row's own record and its FK columns. */
function collectRefs(rows: readonly AuditRow[]): Map<NamedTable, Set<number>> {
  const wanted = new Map<NamedTable, Set<number>>(NAMED_TABLES.map((t) => [t, new Set<number>()]));
  const add = (table: string, id: unknown) => {
    const set = wanted.get(table as NamedTable);
    if (set && typeof id === 'number' && Number.isInteger(id)) set.add(id);
  };
  for (const row of rows) {
    add(row.tableName, row.recordId);
    for (const data of [row.oldData, row.newData]) {
      if (!data) continue;
      for (const [field, table] of Object.entries(FK_TABLES)) add(table, data[field]);
    }
  }
  return wanted;
}

/** Only the refs that `rows` use (keeps each event's payload small). */
function pickRefs(refs: AuditRefs, rows: readonly AuditRow[]): AuditRefs {
  const out: AuditRefs = {};
  for (const [table, ids] of collectRefs(rows)) {
    for (const id of ids) {
      const key = `${table}:${id}`;
      if (refs[key]) out[key] = refs[key];
    }
  }
  // A loan's borrower and a chit member's person are shown through their GlobalMember.
  for (const row of rows) {
    for (const data of [row.oldData, row.newData]) {
      for (const field of ['borrowerId', 'globalMemberId']) {
        const key = `GlobalMember:${data?.[field]}`;
        if (data?.[field] != null && refs[key]) out[key] = refs[key];
      }
    }
  }
  return out;
}

/**
 * Display names for referenced records: 'Loan:57' → borrower name, 'Member:12' → the chit
 * member's name, 'ChitFund:3' → fund name, 'Partner:2' → partner name, and so on. Current rows
 * first (scoped to the owner); records deleted since fall back to their last audit snapshot.
 */
export async function resolveRefs(owner: number, rows: readonly AuditRow[]): Promise<AuditRefs> {
  const wanted = collectRefs(rows);
  const refs: AuditRefs = {};
  const ids = (t: NamedTable) => [...(wanted.get(t) ?? [])];
  if (![...wanted.values()].some((s) => s.size)) return refs;

  const [loans, funds, people, members, partners, templates, users] = await Promise.all([
    ids('Loan').length
      ? prisma.$queryRaw<{ id: number; name: string | null; borrowerId: number }[]>`
          SELECT l.id, g.name, l."borrowerId" FROM "Loan" l LEFT JOIN "GlobalMember" g ON g.id = l."borrowerId"
          WHERE l.id = ANY(${ids('Loan')}::int[]) AND l."createdById" = ${owner}`
      : [],
    ids('ChitFund').length
      ? prisma.$queryRaw<{ id: number; name: string }[]>`SELECT id, name FROM "ChitFund" WHERE id = ANY(${ids('ChitFund')}::int[]) AND "createdById" = ${owner}`
      : [],
    ids('GlobalMember').length
      ? prisma.$queryRaw<{ id: number; name: string }[]>`SELECT id, name FROM "GlobalMember" WHERE id = ANY(${ids('GlobalMember')}::int[]) AND "createdById" = ${owner}`
      : [],
    ids('Member').length
      ? prisma.$queryRaw<{ id: number; name: string | null; globalMemberId: number }[]>`
          SELECT m.id, g.name, m."globalMemberId" FROM "Member" m
          JOIN "ChitFund" f ON f.id = m."chitFundId" LEFT JOIN "GlobalMember" g ON g.id = m."globalMemberId"
          WHERE m.id = ANY(${ids('Member')}::int[]) AND f."createdById" = ${owner}`
      : [],
    ids('Partner').length
      ? prisma.$queryRaw<{ id: number; name: string }[]>`SELECT id, name FROM "Partner" WHERE id = ANY(${ids('Partner')}::int[]) AND "createdById" = ${owner}`
      : [],
    ids('ChitFundTemplate').length
      ? prisma.$queryRaw<{ id: number; name: string }[]>`SELECT id, name FROM "ChitFundTemplate" WHERE id = ANY(${ids('ChitFundTemplate')}::int[]) AND "createdById" = ${owner}`
      : [],
    ids('User').length
      ? prisma.$queryRaw<{ id: number; name: string }[]>`
          SELECT id, name FROM "User" WHERE id = ANY(${ids('User')}::int[]) AND (id = ${owner} OR "dataOwnerId" = ${owner})`
      : [],
  ]);
  for (const r of loans) if (r.name) refs[`Loan:${r.id}`] = r.name;
  for (const r of funds) refs[`ChitFund:${r.id}`] = r.name;
  for (const r of people) refs[`GlobalMember:${r.id}`] = r.name;
  for (const r of members) if (r.name) refs[`Member:${r.id}`] = r.name;
  for (const r of partners) refs[`Partner:${r.id}`] = r.name;
  for (const r of templates) refs[`ChitFundTemplate:${r.id}`] = r.name;
  for (const r of users) refs[`User:${r.id}`] = r.name;

  // Deleted since: the last audit row of each missing record (scoped), then its person's name.
  const missing: { table: NamedTable; ids: number[] }[] = NAMED_TABLES.map((t) => ({ table: t, ids: ids(t).filter((id) => !refs[`${t}:${id}`]) })).filter((m) => m.ids.length);
  if (!missing.length) return refs;
  const lastKnown = await prisma.$queryRaw<{ tableName: string; recordId: number; data: Record<string, unknown> | null }[]>`
    SELECT DISTINCT ON (a."tableName", a."recordId") a."tableName", a."recordId", COALESCE(a."newData", a."oldData") AS data
    FROM "AuditLog" a
    WHERE a."dataOwnerId" = ${owner} AND (${Prisma.join(
      missing.map((m) => Prisma.sql`(a."tableName" = ${m.table} AND a."recordId" = ANY(${m.ids}::int[]))`),
      ' OR '
    )})
    ORDER BY a."tableName", a."recordId", a.id DESC`;
  const personIds = new Set<number>();
  for (const r of lastKnown) {
    const data = r.data ?? {};
    if (r.tableName === 'Loan' || r.tableName === 'Member') {
      const person = Number(r.tableName === 'Loan' ? data.borrowerId : data.globalMemberId);
      if (Number.isInteger(person)) personIds.add(person);
    } else if (typeof data.name === 'string') {
      refs[`${r.tableName}:${r.recordId}`] = data.name;
    }
  }
  const unknownPeople = [...personIds].filter((id) => !refs[`GlobalMember:${id}`]);
  if (unknownPeople.length) {
    const current = await prisma.$queryRaw<{ id: number; name: string }[]>`
      SELECT id, name FROM "GlobalMember" WHERE id = ANY(${unknownPeople}::int[]) AND "createdById" = ${owner}`;
    for (const r of current) refs[`GlobalMember:${r.id}`] = r.name;
    const stillMissing = unknownPeople.filter((id) => !refs[`GlobalMember:${id}`]);
    if (stillMissing.length) {
      const past = await prisma.$queryRaw<{ recordId: number; name: string | null }[]>`
        SELECT DISTINCT ON (a."recordId") a."recordId", COALESCE(a."newData", a."oldData") ->> 'name' AS name
        FROM "AuditLog" a WHERE a."tableName" = 'GlobalMember' AND a."recordId" = ANY(${stillMissing}::int[]) AND a."dataOwnerId" = ${owner}
        ORDER BY a."recordId", a.id DESC`;
      for (const r of past) if (r.name) refs[`GlobalMember:${r.recordId}`] = r.name;
    }
  }
  for (const r of lastKnown) {
    const data = r.data ?? {};
    if (r.tableName === 'Loan' && refs[`GlobalMember:${data.borrowerId}`]) refs[`Loan:${r.recordId}`] = refs[`GlobalMember:${data.borrowerId}`];
    if (r.tableName === 'Member' && refs[`GlobalMember:${data.globalMemberId}`]) refs[`Member:${r.recordId}`] = refs[`GlobalMember:${data.globalMemberId}`];
  }
  return refs;
}
