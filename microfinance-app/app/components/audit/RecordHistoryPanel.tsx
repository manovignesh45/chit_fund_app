'use client';

/**
 * History tab of a detail page (loan, chit fund, member): the record's audit events, newest
 * first: time, actor badge, headline and reason. A row opens the shared AuditEventSheet (field
 * diff, full record, cascaded rows). "Including related" (default) adds the record's child
 * records (a loan's repayments, schedules and their transactions; a chit fund's members,
 * contributions and auctions; a member's chit memberships, contributions, loans and repayments);
 * "This record only" keeps
 * the events that touched the record itself. The baseline snapshot arrives as one collapsed
 * "Baseline at go-live" event.
 *
 * Data: GET /api/audit?action=record&table=…&recordId=…&page=…&pageSize=…&scope=… (paged by
 * events on the server, lib/auditList.ts getRecordHistory). Page and scope are local state, not
 * URL params: the member page's Timeline tab already owns ?page= / ?pageSize=. Mount it only once
 * its tab is opened (the pages keep a `visited` set), so the request is lazy.
 */
import * as React from 'react';
import dynamic from 'next/dynamic';

import { cn } from '@/lib/utils';
import { formatDate } from '@/lib/format';
import { useAuditRecordHistory } from '@/lib/query/audit';
import type { AuditEvent, AuditRecordScope } from '@/lib/auditFormat';
import { Skeleton } from '@/components/ui/skeleton';
import { RefreshProgress } from '@/components/kit/data-table';
import { EmptyState } from '@/components/kit/empty-state';
import { ErrorState } from '@/components/kit/error-state';
import { formatRange, ListPagination } from '@/components/kit/list-pagination';
import { SegmentedControl } from '@/components/kit/period-picker';
import { SectionCard } from '@/components/kit/section-card';
import { ActorLabel, EventSummary, EventTime, OperationBadge } from './audit-bits';

const AuditEventSheet = dynamic(() => import('./AuditEventSheet'), { ssr: false });

const PAGE_SIZE = 25;

export interface RecordHistoryPanelProps {
  /** Audited table of the record: 'Loan', 'ChitFund', 'GlobalMember'. */
  table: string;
  recordId: number;
  /** "loan", "chit fund", "member" (in sentences). */
  noun: string;
  /** What "Including related" adds, e.g. "repayments, payment schedules and their transactions". */
  related: string;
}

export function RecordHistoryPanel({ table, recordId, noun, related }: RecordHistoryPanelProps) {
  const [scope, setScope] = React.useState<AuditRecordScope>('related');
  const [page, setPage] = React.useState(1);
  const [open, setOpen] = React.useState<AuditEvent | null>(null);

  const query = useAuditRecordHistory(table, recordId, { page, pageSize: PAGE_SIZE, scope });
  // keepPreviousData is on globally: never show another record's history while this one loads.
  const data = query.data && query.data.table === table && query.data.recordId === recordId ? query.data : undefined;
  const meta = data?.meta;
  const events = data?.events ?? [];
  const initialLoading = !data && !query.error;
  const refreshing = !!data && query.isValidating && (data.scope !== scope || data.meta.page !== page);

  // An out-of-range page (the history shrank, e.g. after a scope change) snaps to the last page.
  React.useEffect(() => {
    if (meta && meta.totalPages > 0 && page > meta.totalPages) setPage(meta.totalPages);
  }, [meta, page]);

  const changeScope = (next: AuditRecordScope) => {
    setScope(next);
    setPage(1);
  };

  const historyStart = data?.summary.historyStart ?? null;
  const counts = data?.summary.counts;
  const deletedRow = data?.deleted ? data.rows[data.rows.length - 1] : null;

  let body: React.ReactNode;
  if (initialLoading) {
    body = (
      <ul aria-hidden="true" className="divide-y">
        {Array.from({ length: 4 }, (_, i) => (
          <li key={i} className="space-y-2 px-4 py-3 sm:px-6">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </li>
        ))}
      </ul>
    );
  } else if (query.error && !data) {
    body = (
      <div className="p-3 sm:p-4">
        <ErrorState compact title="Couldn't load the history" error={query.error} onRetry={() => void query.mutate()} />
      </div>
    );
  } else if (events.length === 0) {
    body = (
      <div className="p-3 sm:p-4">
        <EmptyState
          compact
          title="No changes logged yet."
          description={
            historyStart
              ? `Changes to this ${noun} made after ${formatDate(historyStart)} appear here, with who made them and when.`
              : `Changes to this ${noun} appear here, with who made them and when.`
          }
        />
      </div>
    );
  } else {
    body = (
      <ul aria-label={`History of this ${noun}`} className={cn('divide-y transition-opacity duration-150', refreshing && 'opacity-60')}>
        {events.map((event) => {
          const snapshot = event.primary.operation === 'SNAPSHOT';
          return (
            <li key={event.txId}>
              <button
                type="button"
                onClick={() => setOpen(event)}
                className="block min-h-11 w-full px-4 py-3 text-left transition-colors hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6"
              >
                <div className="flex items-start justify-between gap-3">
                  <EventSummary event={event} />
                  <OperationBadge operation={event.primary.operation} className="max-sm:hidden" />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {snapshot ? <span>System</span> : <ActorLabel row={event.primary} />}
                  <EventTime value={event.occurredAt} />
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <SectionCard
      title="History"
      description={
        <>
          Every change to this {noun}, newest first.
          {historyStart ? <> History starts on {formatDate(historyStart)}.</> : null}
        </>
      }
      flush
    >
      <div className="space-y-3 px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="max-w-full overflow-x-auto">
            <SegmentedControl
              aria-label="Show changes"
              size="sm"
              value={scope}
              onChange={changeScope}
              options={[
                { value: 'record', label: counts ? `This record only (${counts.record})` : 'This record only' },
                { value: 'related', label: counts ? `Including related (${counts.related})` : 'Including related' },
              ]}
            />
          </div>
          {meta && meta.totalCount > 0 ? (
            <p className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
              {formatRange(meta.page, meta.pageSize, meta.totalCount)}
            </p>
          ) : null}
        </div>
        {scope === 'related' ? <p className="text-xs text-muted-foreground">Includes its {related}.</p> : null}
        {deletedRow ? (
          <p role="status" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
            This {noun} was deleted on {formatDate(deletedRow.occurredAt, { withTime: true })}. Its last known state is in the newest entry.
          </p>
        ) : null}
        {data?.truncated ? <p className="text-xs text-muted-foreground">This history is very long: only the most recent changes are shown.</p> : null}
      </div>
      <div className="relative border-t" aria-busy={initialLoading || refreshing || undefined}>
        <RefreshProgress active={refreshing} />
        {body}
      </div>
      {meta && meta.totalPages > 1 ? (
        <div className="border-t px-4 py-3 sm:px-6">
          <ListPagination page={meta.page} pageSize={PAGE_SIZE} totalCount={meta.totalCount} onPageChange={setPage} disabled={refreshing} />
        </div>
      ) : null}

      <AuditEventSheet event={open} onClose={() => setOpen(null)} />
    </SectionCard>
  );
}

/** Placeholder shown in the History tab before it is first opened. */
export function RecordHistorySkeleton() {
  return (
    <SectionCard title="History">
      <Skeleton className="h-40 w-full" />
    </SectionCard>
  );
}
