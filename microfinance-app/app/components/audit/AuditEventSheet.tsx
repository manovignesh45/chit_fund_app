'use client';

/**
 * One audit event in place: a side panel on desktop, a bottom sheet on phones (same pattern as
 * NotificationDetailSheet). Shows who / when / why, the headline change (field diff for an edit,
 * the full record for a create or delete: deleted records stay readable through their DELETE
 * row), the other rows of the same transaction (cascades and link clean-ups, collapsed) and the
 * technical details. All rows come from GET /api/audit?action=event&txId=… when it opens.
 *
 * Loaded with next/dynamic by app/audit/page.tsx and RecordHistoryPanel, so it stays out of the
 * first paint. A record history's baseline entry (recordSnapshot) also shows the record as it was
 * at go-live; the snapshot's counts come from the event itself (no request).
 */
import * as React from 'react';
import Link from 'next/link';

import { cn } from '@/lib/utils';
import { formatDate } from '@/lib/format';
import {
  actorDisplay,
  capitalize,
  childrenSummary,
  describeEvent,
  isSideEffectRow,
  recordHref,
  recordHrefLabel,
  recordLabel,
  tableLabel,
  tableLabelPlural,
  type AuditEvent,
  type AuditRow,
} from '@/lib/auditFormat';
import { useAuditEvent } from '@/lib/query/audit';
import { DESKTOP_QUERY, useMediaQuery } from '@/hooks/use-media-query';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { errorMessage } from '@/components/kit/error-state';
import { ActorLabel, OperationBadge, RowChange } from './audit-bits';

interface Props {
  event: AuditEvent | null;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">{children}</p>;
}

function Details({ summary, children, defaultOpen = false }: { summary: React.ReactNode; children: React.ReactNode; defaultOpen?: boolean }) {
  return (
    <details className="group rounded-lg border" open={defaultOpen}>
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-sm font-medium text-foreground marker:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">{summary}</span>
        <span aria-hidden="true" className="text-muted-foreground transition-transform group-open:rotate-90">›</span>
      </summary>
      <div className="space-y-3 border-t px-3 py-3">{children}</div>
    </details>
  );
}

/** The baseline snapshot: counts by table instead of thousands of records. */
function SnapshotSummary({ event }: { event: AuditEvent }) {
  const counts = new Map<string, number>();
  counts.set(event.primary.tableName, 1);
  for (const c of event.children) counts.set(c.tableName, (counts.get(c.tableName) ?? 0) + c.count);
  const list = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return (
    <div>
      <SectionTitle>Records captured</SectionTitle>
      <div className="divide-y rounded-lg border">
        {list.map(([table, count]) => (
          <div key={table} className="flex items-center justify-between px-3 py-2 text-sm">
            <span className="text-muted-foreground">{capitalize(tableLabelPlural(table, 2))}</span>
            <span className="font-medium tabular-nums text-foreground">{count.toLocaleString('en-IN')}</span>
          </div>
        ))}
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">
        The state of every record when the audit log was switched on. Changes after this moment are logged one by one.
      </p>
    </div>
  );
}

function EventDetails({ row }: { row: AuditRow }) {
  const details = row.newData ?? {};
  const entries = Object.entries(details).filter(([, v]) => v !== null && v !== undefined && v !== '');
  if (!entries.length) return null;
  return (
    <div>
      <SectionTitle>Details</SectionTitle>
      <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 rounded-lg border px-3 py-2.5 text-sm">
        {entries.map(([key, value]) => (
          <React.Fragment key={key}>
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="min-w-0 break-words text-foreground">{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd>
          </React.Fragment>
        ))}
      </dl>
    </div>
  );
}

export default function AuditEventSheet({ event, onClose, returnFocusRef }: Props) {
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const open = event !== null;

  // Keep showing the last event while the sheet animates closed.
  const [shown, setShown] = React.useState<AuditEvent | null>(event);
  React.useEffect(() => {
    if (event) setShown(event);
  }, [event]);

  const previousFocus = React.useRef<HTMLElement | null>(null);
  const wasOpen = React.useRef(false);
  if (open && !wasOpen.current && typeof document !== 'undefined') {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpen.current = open;

  const isSnapshot = (event ?? shown)?.primary.operation === 'SNAPSHOT';
  const detail = useAuditEvent(event && !isSnapshot ? event.txId : null);
  const current = event ?? shown;
  if (!current) return null;

  const data = event && detail.data?.event.txId === event.txId ? detail.data : undefined;
  const ev = data?.event ?? current;
  const row = ev.primary;
  const refs = { ...current.refs, ...ev.refs };
  const actor = actorDisplay(row);
  const others = data ? data.rows.filter((r) => r.id !== row.id) : [];
  const loading = open && !isSnapshot && !data && !detail.error;
  const loadError = open && !isSnapshot && !data ? errorMessage(detail.error) : null;
  const href = isSnapshot ? null : recordHref(row);
  const title = capitalize(describeEvent(ev));

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side={isDesktop ? 'right' : 'bottom'}
        className={cn('flex flex-col gap-0 p-0', isDesktop ? 'w-full sm:max-w-[560px]' : 'max-h-[88dvh]')}
        onCloseAutoFocus={(e) => {
          const target = returnFocusRef?.current ?? previousFocus.current;
          if (target && target.isConnected) {
            e.preventDefault();
            target.focus();
          }
        }}
      >
        <SheetHeader className="space-y-1.5 border-b px-4 pb-3 pr-14 pt-4 text-left sm:px-5 sm:pt-5">
          <div className="flex flex-wrap items-center gap-1.5">
            <OperationBadge operation={row.operation} />
            <span className="text-xs text-muted-foreground">{row.operation === 'EVENT' || row.operation === 'SNAPSHOT' ? row.action : tableLabel(row.tableName)}</span>
          </div>
          <SheetTitle className="break-words text-base leading-snug sm:text-lg">{title}</SheetTitle>
          <SheetDescription className="sr-only">Audit event details</SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            {row.operation !== 'SNAPSHOT' ? (
              <>
                <dt className="text-muted-foreground">By</dt>
                <dd className="min-w-0">
                  <ActorLabel row={row} />
                  {actor.kind === 'db' && row.dbUser ? <span className="mt-0.5 block break-all text-xs text-muted-foreground">{row.dbUser}</span> : null}
                </dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">When</dt>
            <dd className="text-foreground">{formatDate(row.occurredAt, { withTime: true })}</dd>
            {row.action && row.operation !== 'SNAPSHOT' ? (
              <>
                <dt className="text-muted-foreground">Action</dt>
                <dd className="break-all font-mono text-xs leading-5 text-foreground">{row.action}</dd>
              </>
            ) : null}
          </dl>

          {row.reason ? (
            <div className="rounded-lg border-l-4 border-primary bg-info-subtle px-3 py-2">
              <p className="text-[11px] font-medium uppercase tracking-wide text-info-text">Reason</p>
              <p className="break-words text-sm text-foreground">{row.reason}</p>
            </div>
          ) : null}

          {isSnapshot ? (
            <>
              {ev.recordSnapshot ? (
                <div>
                  <SectionTitle>{`${recordLabel(row, refs)} at go-live`}</SectionTitle>
                  <RowChange row={row} refs={refs} />
                </div>
              ) : null}
              <SnapshotSummary event={ev} />
            </>
          ) : row.operation === 'EVENT' ? (
            <EventDetails row={row} />
          ) : (
            <div>
              <SectionTitle>
                {row.operation === 'UPDATE'
                  ? `Changes to ${recordLabel(row, refs)}`
                  : row.operation === 'DELETE'
                    ? `${recordLabel(row, refs)} as it was before deletion`
                    : `${recordLabel(row, refs)} as created`}
              </SectionTitle>
              <RowChange row={row} refs={refs} />
            </div>
          )}

          {loading ? (
            <div className="space-y-2" role="status" aria-label="Loading related changes">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          ) : null}
          {loadError ? (
            <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle p-3 text-sm text-destructive-text">
              {loadError}
            </p>
          ) : null}

          {!isSnapshot && (others.length > 0 || (!data && ev.children.length > 0)) ? (
            <div>
              <SectionTitle>Also changed in the same action</SectionTitle>
              {data ? (
                <div className="space-y-2">
                  {others.map((r) => {
                    const sideEffect = isSideEffectRow(r);
                    return (
                      <Details
                        key={r.id}
                        summary={
                          <span className="flex flex-wrap items-center gap-1.5">
                            <OperationBadge operation={r.operation} sideEffect={sideEffect} />
                            <span className="break-words">{recordLabel(r, refs)}</span>
                          </span>
                        }
                      >
                        {sideEffect ? (
                          <p className="text-xs text-muted-foreground">
                            Postgres cleared this link automatically because the record it pointed to was deleted in the same action.
                          </p>
                        ) : null}
                        <RowChange row={r} refs={refs} />
                      </Details>
                    );
                  })}
                  {data.truncated ? (
                    <p className="text-xs text-muted-foreground">
                      Showing the first {data.rows.length.toLocaleString('en-IN')} of {ev.rowCount.toLocaleString('en-IN')} rows.
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">{capitalize(childrenSummary(ev.children))}</p>
              )}
            </div>
          ) : null}

          <Details summary="Technical details">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
              <dt className="text-muted-foreground">Source</dt>
              <dd className="break-all text-foreground">{row.source}</dd>
              {row.requestId ? (
                <>
                  <dt className="text-muted-foreground">Request ID</dt>
                  <dd className="break-all font-mono text-foreground">{row.requestId}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">Transaction ID</dt>
              <dd className="break-all font-mono text-foreground">{ev.txId}</dd>
              {row.ip ? (
                <>
                  <dt className="text-muted-foreground">IP address</dt>
                  <dd className="break-all font-mono text-foreground">{row.ip}</dd>
                </>
              ) : null}
              {row.userAgent ? (
                <>
                  <dt className="text-muted-foreground">Device</dt>
                  <dd className="break-words text-foreground">{row.userAgent}</dd>
                </>
              ) : null}
              {row.dbUser ? (
                <>
                  <dt className="text-muted-foreground">Database user</dt>
                  <dd className="break-all font-mono text-foreground">{row.dbUser}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">Rows</dt>
              <dd className="text-foreground">{ev.rowCount.toLocaleString('en-IN')}</dd>
              {row.recordId != null ? (
                <>
                  <dt className="text-muted-foreground">Record</dt>
                  <dd className="font-mono text-foreground">
                    {row.tableName} #{row.recordId}
                  </dd>
                </>
              ) : null}
            </dl>
          </Details>
        </div>

        <div className="flex gap-2 border-t px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
          <Button type="button" variant="outline" className="flex-1" onClick={onClose}>
            Close
          </Button>
          {href ? (
            <Button asChild className="flex-1">
              <Link href={href} onClick={onClose}>
                {recordHrefLabel(href)}
              </Link>
            </Button>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
