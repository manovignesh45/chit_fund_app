/**
 * Small display pieces shared by the /audit page, its event sheet and the History tabs
 * (RecordHistoryPanel): actor name + role badge, operation badge, event time and headline, field
 * diff table and full-record list. Text and values come from lib/auditFormat.ts.
 */
import * as React from 'react';
import { cn } from '@/lib/utils';
import { STATUS_CLASSES, type StatusTone, type StatusVariant } from '@/components/kit/status';
import { formatDate } from '@/lib/format';
import {
  actorDisplay,
  capitalize,
  childrenSummary,
  describeEvent,
  diffRow,
  operationLabel,
  recordFields,
  type AuditEvent,
  type AuditRefs,
  type AuditRow,
} from '@/lib/auditFormat';

const PILL = 'inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full border px-1.5 text-[11px] font-medium leading-none';

const ACTOR_TONE: Record<string, [StatusTone, StatusVariant]> = {
  admin: ['neutral', 'outline'],
  partner: ['info', 'soft'],
  system: ['neutral', 'soft'],
  db: ['warning', 'soft'],
  unknown: ['neutral', 'outline'],
};

export function ActorBadge({ row, className }: { row: AuditRow; className?: string }) {
  const actor = actorDisplay(row);
  const [tone, variant] = ACTOR_TONE[actor.kind] ?? ACTOR_TONE.unknown;
  return <span className={cn(PILL, STATUS_CLASSES[tone][variant], className)}>{actor.badge}</span>;
}

/** "Ravi K [partner]" (name hidden for system / database rows, where the badge says it all). */
export function ActorLabel({ row, className }: { row: AuditRow; className?: string }) {
  const actor = actorDisplay(row);
  const showName = actor.kind === 'admin' || actor.kind === 'partner' || actor.kind === 'unknown';
  return (
    <span className={cn('inline-flex min-w-0 flex-wrap items-center gap-1.5', className)}>
      {showName ? <span className="truncate font-medium text-foreground">{actor.name}</span> : null}
      <ActorBadge row={row} />
    </span>
  );
}

const OP_TONE: Record<string, [StatusTone, StatusVariant]> = {
  INSERT: ['success', 'soft'],
  UPDATE: ['info', 'soft'],
  DELETE: ['destructive', 'soft'],
  SNAPSHOT: ['neutral', 'outline'],
  EVENT: ['neutral', 'soft'],
};

export function OperationBadge({ operation, sideEffect = false, className }: { operation: string; sideEffect?: boolean; className?: string }) {
  const [tone, variant] = sideEffect ? (['neutral', 'outline'] as const) : OP_TONE[operation] ?? OP_TONE.EVENT;
  return <span className={cn(PILL, STATUS_CLASSES[tone][variant], className)}>{sideEffect ? 'Link cleared' : operationLabel(operation)}</span>;
}

const DOT: Record<string, string> = {
  INSERT: 'bg-success',
  UPDATE: 'bg-primary',
  DELETE: 'bg-destructive',
};

/** A small colour cue before a headline that already starts with its verb (decorative). */
export function OperationDot({ operation }: { operation: string }) {
  return <span aria-hidden="true" className={cn('mr-2 inline-block h-2 w-2 rounded-full align-[1px]', DOT[operation] ?? 'bg-muted-foreground/40')} />;
}

/** Field | Before | After for an UPDATE. Stacks into label + "before → after" on phones. */
export function DiffTable({ row, refs }: { row: AuditRow; refs: AuditRefs }) {
  const changes = diffRow(row, refs);
  if (!changes.length) return <p className="text-sm text-muted-foreground">Only internal fields changed.</p>;
  return (
    <div className="overflow-hidden rounded-lg border">
      <table className="w-full text-sm">
        <thead className="bg-muted/60 text-left text-xs text-muted-foreground max-sm:sr-only">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">Field</th>
            <th scope="col" className="px-3 py-2 font-medium">Before</th>
            <th scope="col" className="px-3 py-2 font-medium">After</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {changes.map((c) => (
            <tr key={c.field} className="max-sm:flex max-sm:flex-col max-sm:gap-0.5 max-sm:px-3 max-sm:py-2">
              <th scope="row" className="px-3 py-2 text-left align-top font-medium text-muted-foreground max-sm:p-0 max-sm:text-xs">{c.label}</th>
              <td className="break-words px-3 py-2 align-top text-muted-foreground line-through decoration-muted-foreground/40 max-sm:p-0">
                <span className="sr-only">Before: </span>
                {c.before}
              </td>
              <td className="break-words px-3 py-2 align-top font-medium text-foreground max-sm:p-0">
                <span className="sr-only">After: </span>
                <span aria-hidden="true" className="mr-1 text-muted-foreground sm:hidden">→</span>
                {c.after}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Every visible field of a record (INSERT: as created; DELETE: as it was before deletion). */
export function RecordFields({ row, refs, className }: { row: AuditRow; refs: AuditRefs; className?: string }) {
  const fields = recordFields(row, refs);
  if (!fields.length) return <p className="text-sm text-muted-foreground">No data recorded.</p>;
  return (
    <dl className={cn('grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 rounded-lg border px-3 py-2.5 text-sm', className)}>
      {fields.map((f) => (
        <React.Fragment key={f.field}>
          <dt className="text-muted-foreground">{f.label}</dt>
          <dd className="min-w-0 break-words text-foreground">{f.value}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

/** The change a row carries: a diff for edits, the full record otherwise. */
export function RowChange({ row, refs }: { row: AuditRow; refs: AuditRefs }) {
  if (row.operation === 'UPDATE') return <DiffTable row={row} refs={refs} />;
  return <RecordFields row={row} refs={refs} />;
}

export function EventTime({ value, className }: { value: string; className?: string }) {
  return (
    <time dateTime={value} className={cn('whitespace-nowrap tabular-nums', className)}>
      {formatDate(value, { withTime: true })}
    </time>
  );
}

/** Headline, cascaded rows and reason for one event. */
export function EventSummary({ event, compact = false }: { event: AuditEvent; compact?: boolean }) {
  // The headline already counts the rows of a snapshot or a one-time link backfill.
  const extra = event.primary.operation === 'SNAPSHOT' || event.primary.action === 'ledger.backfill-links' ? '' : childrenSummary(event.children);
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="break-words text-sm text-foreground">
        {compact ? null : <OperationDot operation={event.primary.operation} />}
        {capitalize(describeEvent(event))}
      </p>
      {extra ? <p className="text-xs text-muted-foreground">Also: {extra}</p> : null}
      {event.primary.reason ? (
        <p className="break-words text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Reason:</span> {event.primary.reason}
        </p>
      ) : null}
    </div>
  );
}
