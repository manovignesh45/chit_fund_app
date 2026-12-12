/**
 * GET /api/audit: the audit log of the signed-in org (read only; there is no write method).
 *
 * Who: any admin or partner login (middleware.ts already rejects other roles). Every query is
 * scoped to the data owner, getCurrentUserId(), so one org never sees another's rows.
 * Bad parameters answer 400 with { error }; only server faults answer 500.
 *
 * ?action=list (default): paged events, newest first. Params: page, pageSize (≤100), q, from, to
 *   (YYYY-MM-DD), actor (user id | 'system' | 'database'), entity, operation, source, order, kind
 *   (changes [default: no sign-ins or exports; the baseline counts as a change] | signins | exports
 *   | everything, 'all' accepted for everything).
 *   → { events: AuditEvent[], meta: ListMeta, summary: { historyStart: ISO | null } }
 *
 * ?action=event&key=<txId>:<epochMs>: one event with every row (≤500). The key is the event's
 *   `key` from the list (lib/auditFormat.ts eventKeyOf): txId plus the transaction time, since a
 *   txId alone can repeat after a restore into another cluster.
 *   → { event: AuditEvent, rows: AuditRow[] (primary first), truncated: boolean }   404 if none
 *
 * ?action=record&table=Loan&recordId=57[&page=1&pageSize=10&scope=related|record]: history of one
 *   record plus its child records' rows (lib/auditList.ts RECORD_RELATIONS: Loan → repayments,
 *   schedules, recovery events and their transactions; ChitFund → members, contributions,
 *   auctions, bookings, fixed amounts and their transactions; GlobalMember → chit memberships and
 *   their contributions, loans and their repayments; …). Works for deleted records. Paged by events (list contract); scope 'record' keeps
 *   only events that touched the record itself. The baseline SNAPSHOT rows are collapsed into one
 *   "Baseline at go-live" event (counts only, the record's own snapshot as its primary row).
 *   → { table, recordId, scope, events: AuditEvent[] (one page, newest first, built from the
 *       related rows only), meta: ListMeta, summary: { historyStart, counts: { related, record } },
 *       rows: AuditRow[] (the record's own, oldest first), childRows: AuditRow[] (non-snapshot
 *       child rows of this page's events), lastKnown: object | null, deleted, truncated }
 *   The History tabs (app/components/audit/RecordHistoryPanel.tsx) build on this.
 *
 * ?action=actors: people who appear in the log → { actors: [{ id, name, partner }] }
 *
 * ?action=export + the list filters: .xlsx of up to 10,000 events (one row per event), and an
 *   'export.audit' audit event { count, filters }.
 *
 * Types: AuditEvent / AuditRow / AuditChildCount in lib/auditFormat.ts.
 */
import { NextRequest, NextResponse } from 'next/server';
import * as XLSX from 'xlsx';
import { getCurrentUserId } from '../../../lib/auth';
import { auditContext } from '../../../lib/audit/context';
import { recordEvent } from '../../../lib/audit/withAudit';
import {
  AuditQueryError,
  describeFilters,
  getAuditActors,
  getAuditEvent,
  getAuditExport,
  getAuditList,
  getRecordHistory,
  isAuditedTable,
  parseAuditListQuery,
  parseRecordQuery,
  AUDIT_EXPORT_MAX_EVENTS,
} from '../../../lib/auditList';
import {
  actorDisplay,
  childrenSummary,
  describeEvent,
  diffRow,
  parseEventKey,
  tableLabel,
  type AuditEvent,
} from '../../../lib/auditFormat';
import { formatDate } from '../../../lib/format';

export const dynamic = 'force-dynamic';

const ACTIONS = ['list', 'event', 'record', 'actors', 'export'] as const;

const badRequest = (error: string) => NextResponse.json({ error }, { status: 400 });

export async function GET(request: NextRequest) {
  const owner = await getCurrentUserId(request);
  if (!owner) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const action = searchParams.get('action') ?? 'list';
  if (!(ACTIONS as readonly string[]).includes(action)) return badRequest('Invalid action');

  try {
    switch (action) {
      case 'event': {
        const key = searchParams.get('key') ?? '';
        if (!parseEventKey(key)) return badRequest('Invalid event key');
        const detail = await getAuditEvent(owner, key);
        if (!detail) return NextResponse.json({ error: 'Event not found' }, { status: 404 });
        return NextResponse.json(detail);
      }
      case 'record': {
        const table = searchParams.get('table');
        const rawId = searchParams.get('recordId') ?? searchParams.get('id') ?? '';
        if (!isAuditedTable(table)) return badRequest('Invalid table');
        if (!/^\d{1,9}$/.test(rawId) || Number(rawId) <= 0) return badRequest('Invalid recordId');
        return NextResponse.json(await getRecordHistory(owner, table, Number(rawId), parseRecordQuery(searchParams)));
      }
      case 'actors':
        return NextResponse.json({ actors: await getAuditActors(owner) });
      case 'export':
        return await exportAudit(request, owner, searchParams);
      default: {
        const query = parseAuditListQuery(searchParams);
        return NextResponse.json(await getAuditList(owner, query));
      }
    }
  } catch (error) {
    if (error instanceof AuditQueryError) return badRequest(error.message);
    console.error('Audit log API error:', error);
    return NextResponse.json({ error: 'Failed to load the audit log' }, { status: 500 });
  }
}

/** One spreadsheet row per event. */
function exportRow(event: AuditEvent) {
  const row = event.primary;
  const actor = actorDisplay(row);
  const changes = diffRow(row, event.refs)
    .map((c) => `${c.label}: ${c.before} → ${c.after}`)
    .join('; ');
  return {
    Time: formatDate(row.occurredAt, { withTime: true }),
    Actor: actor.name,
    Role: actor.badge,
    Action: row.action ?? '',
    What: describeEvent(event),
    Reason: row.reason ?? '',
    Record: row.recordId != null ? `${tableLabel(row.tableName)} #${row.recordId}` : tableLabel(row.tableName),
    Changes: changes,
    'Also changed': childrenSummary(event.children),
    Rows: event.rowCount,
    Source: row.source,
    'Database user': row.dbUser ?? '',
    IP: row.ip ?? '',
    'User agent': row.userAgent ?? '',
    'Request ID': row.requestId ?? '',
    'Event ID': event.key,
  };
}

async function exportAudit(request: NextRequest, owner: number, searchParams: URLSearchParams) {
  const query = parseAuditListQuery(searchParams);
  const { events, totalCount, truncated } = await getAuditExport(owner, query);

  const wb = XLSX.utils.book_new();
  const sheet = XLSX.utils.json_to_sheet(events.map(exportRow));
  sheet['!cols'] = [18, 20, 12, 22, 70, 30, 24, 60, 40, 6, 8, 24, 16, 30, 38, 14].map((width) => ({ width }));
  XLSX.utils.book_append_sheet(wb, sheet, 'Audit log');

  const filters = describeFilters(query);
  const info = [
    { Item: 'Exported', Value: formatDate(new Date(), { withTime: true }) },
    { Item: 'Events', Value: `${events.length}${truncated ? ` of ${totalCount} (first ${AUDIT_EXPORT_MAX_EVENTS.toLocaleString('en-IN')})` : ''}` },
    ...Object.entries(filters).map(([name, value]) => ({ Item: `Filter: ${name}`, Value: String(value) })),
  ];
  const infoSheet = XLSX.utils.json_to_sheet(info);
  infoSheet['!cols'] = [{ width: 18 }, { width: 50 }];
  XLSX.utils.book_append_sheet(wb, infoSheet, 'About');

  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const ctx = await auditContext(request, 'export.audit');
  await recordEvent(ctx, 'export.audit', { format: 'xlsx', count: events.length, totalCount, filters });

  const day = new Date().toISOString().slice(0, 10);
  return new NextResponse(buffer, {
    status: 200,
    headers: {
      'Content-Disposition': `attachment; filename="audit-log-${day}.xlsx"`,
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Cache-Control': 'no-store',
    },
  });
}
