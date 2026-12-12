'use client';

/**
 * Audit log (List template): every create, edit and delete on the org's records, plus sign-ins
 * and exports, newest first. One row per event (the rows of one database transaction); the
 * server groups and pages them in SQL (lib/auditList.ts), so filters and counts cover the whole
 * log. List state is in the URL (kind, q, entity, actor, operation, source, from, to, order, page,
 * pageSize). `kind` picks Changes (default, omitted from the URL; includes the baseline snapshot),
 * Sign-ins, Exports or Everything; the export honours it like every other filter. A row opens the
 * event sheet: field diff, the full record for creates and deletes, the cascaded rows and the
 * technical details. Any admin or partner login of the org can read it.
 */
import * as React from 'react';
import dynamic from 'next/dynamic';
import { Download } from 'lucide-react';

import { formatDate } from '@/lib/format';
import { useListParams } from '@/lib/list/useListParams';
import { useListQuery } from '@/lib/list/useListQuery';
import { ALL } from '@/lib/list/types';
import { queryKeys } from '@/lib/query/keys';
import { prefetchQuery, whenIdle } from '@/lib/query/prefetch';
import { AUDIT, auditExportUrl, useAuditActors, type AuditListSummary } from '@/lib/query/audit';
import {
  AUDIT_DEFAULT_KIND,
  AUDIT_ENTITIES,
  AUDIT_ENTITY_LABELS,
  AUDIT_KIND_LABELS,
  AUDIT_KINDS,
  AUDIT_OPERATIONS,
  AUDIT_OPERATION_LABELS,
  AUDIT_SOURCE_LABELS,
  AUDIT_SOURCES,
  type AuditEvent,
  type AuditKind,
} from '@/lib/auditFormat';

import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/kit/data-table';
import { EmptyState } from '@/components/kit/empty-state';
import { FilterChips } from '@/components/kit/filter-chips';
import { FormField } from '@/components/kit/form-field';
import { formatRange } from '@/components/kit/list-pagination';
import { ListToolbar } from '@/components/kit/list-toolbar';
import { NativeSelect } from '@/components/kit/native-select';
import { PageContainer } from '@/components/kit/page-container';
import { iconOnPhone, PageHeader } from '@/components/kit/page-header';
import { DateRangePicker, describePeriod, SegmentedControl } from '@/components/kit/period-picker';
import { SearchInput } from '@/components/kit/search-input';
import { ActorLabel, EventSummary, EventTime, OperationBadge } from '../components/audit/audit-bits';

const AuditEventSheet = dynamic(() => import('../components/audit/AuditEventSheet'), { ssr: false });

const FILTERS = ['kind', 'entity', 'actor', 'operation', 'source', 'from', 'to'] as const;
type Filter = (typeof FILTERS)[number];
const SORTS = ['time'] as const;

// Sign-ins and exports have their own `kind`; the record type filter lists record entities only.
const RECORD_ENTITIES = AUDIT_ENTITIES.filter((e) => e !== 'auth' && e !== 'export');
const ENTITY_OPTIONS = [{ value: ALL, label: 'All records' }, ...RECORD_ENTITIES.map((e) => ({ value: e, label: AUDIT_ENTITY_LABELS[e] }))];
const KIND_OPTIONS = AUDIT_KINDS.map((k) => ({ value: k, label: AUDIT_KIND_LABELS[k] }));
const KIND_CHIPS: Record<AuditKind, string> = { changes: 'Changes', signins: 'Sign-ins only', exports: 'Exports only', everything: 'Everything' };
const isKind = (value: string | null): value is AuditKind => !!value && (AUDIT_KINDS as readonly string[]).includes(value);
const OPERATION_OPTIONS = [{ value: ALL, label: 'Any change' }, ...AUDIT_OPERATIONS.map((o) => ({ value: o, label: AUDIT_OPERATION_LABELS[o] }))];
const SOURCE_OPTIONS = [{ value: ALL, label: 'Anywhere' }, ...AUDIT_SOURCES.map((s) => ({ value: s, label: AUDIT_SOURCE_LABELS[s] }))];
const SORT_OPTIONS = [
  { value: 'default', label: 'Newest first' },
  { value: 'time:asc', label: 'Oldest first' },
];

export default function AuditPage() {
  return (
    <PageContainer>
      <AuditList />
    </PageContainer>
  );
}

function AuditList() {
  const list = useListParams<Filter>({ id: 'audit', filters: FILTERS, sortable: SORTS, defaults: { kind: AUDIT_DEFAULT_KIND } });
  const p = list.params;
  const kind: AuditKind = isKind(p.kind) ? p.kind : AUDIT_DEFAULT_KIND;
  const noRecordType = kind === 'signins' || kind === 'exports';
  const query = useListQuery<AuditEvent, AuditListSummary>(AUDIT, list, { itemsKey: 'events' });
  const meta = query.meta;
  const actors = useAuditActors();

  const [open, setOpen] = React.useState<AuditEvent | null>(null);

  // Preload the next page once this one has settled.
  React.useEffect(() => {
    if (!list.ready || !meta?.hasNext || query.isRefreshing) return;
    const next = queryKeys.list(AUDIT, { ...list.apiParams, page: meta.page + 1 });
    return whenIdle(() => prefetchQuery(next));
  }, [list.ready, list.apiParams, meta, query.isRefreshing]);

  const actorOptions = React.useMemo(() => {
    const people = (actors.data?.actors ?? []).map((a) => ({ value: String(a.id), label: a.partner ? `${a.name} (partner)` : a.name }));
    // Keep a selected actor visible even before the options load.
    if (p.actor && !['system', 'database'].includes(p.actor) && !people.some((o) => o.value === p.actor)) {
      people.push({ value: p.actor, label: `User #${p.actor}` });
    }
    return [{ value: ALL, label: 'Anyone' }, ...people, { value: 'system', label: 'System (scheduled)' }, { value: 'database', label: 'Database (direct changes)' }];
  }, [actors.data, p.actor]);
  const actorLabel = (value: string) => actorOptions.find((o) => o.value === value)?.label ?? value;

  const historyStart = query.summary?.historyStart ?? null;

  const columns: DataTableColumn<AuditEvent>[] = [
    { id: 'time', header: 'When', sortable: true, width: '11rem', cell: (e) => <EventTime value={e.occurredAt} /> },
    {
      id: 'actor',
      header: 'Who',
      width: '13rem',
      cell: (e) => (e.primary.operation === 'SNAPSHOT' ? <span className="text-sm text-muted-foreground">System</span> : <ActorLabel row={e.primary} className="text-sm" />),
    },
    { id: 'what', header: 'What happened', cell: (e) => <EventSummary event={e} /> },
    {
      id: 'view',
      header: <span className="sr-only">Details</span>,
      align: 'right',
      width: '5.5rem',
      cell: (e) => (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            setOpen(e);
          }}
          className="rounded-sm text-sm font-medium text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Details
        </button>
      ),
    },
  ];

  const chipLabel = (name: string, value: string): string => {
    if (name === 'q') return `Search: ${value}`;
    if (name === 'kind') return isKind(value) ? KIND_CHIPS[value] : value;
    if (name === 'entity') return AUDIT_ENTITY_LABELS[value as keyof typeof AUDIT_ENTITY_LABELS] ?? value;
    if (name === 'actor') return `By ${actorLabel(value)}`;
    if (name === 'operation') return AUDIT_OPERATION_LABELS[value as keyof typeof AUDIT_OPERATION_LABELS] ?? value;
    if (name === 'source') return `Source: ${AUDIT_SOURCE_LABELS[value] ?? value}`;
    if (name === 'from') return `From ${formatDate(value)}`;
    if (name === 'to') return `To ${formatDate(value)}`;
    return value;
  };
  const chips = list.activeFilters.map((f) => ({
    key: f.name,
    label: chipLabel(f.name, f.value),
    onRemove: () => list.setParams({ [f.name]: null } as Parameters<typeof list.setParams>[0]),
  }));
  const filterCount = (p.from ? 1 : 0) + (p.to ? 1 : 0) + (p.actor ? 1 : 0) + (p.operation ? 1 : 0) + (p.source ? 1 : 0);

  const entityOptions =
    p.entity && !ENTITY_OPTIONS.some((o) => o.value === p.entity)
      ? [...ENTITY_OPTIONS, { value: p.entity, label: AUDIT_ENTITY_LABELS[p.entity as keyof typeof AUDIT_ENTITY_LABELS] ?? p.entity }]
      : ENTITY_OPTIONS;
  // Sign-ins and exports have no record type: picking one of them clears the record type filter.
  const changeKind = (next: AuditKind) =>
    list.setParams(next === 'signins' || next === 'exports' ? { kind: next, entity: null } : { kind: next });

  const emptyState = list.isFiltered ? (
    <EmptyState variant="no-results" description={p.q ? `No events match "${p.q}".` : 'No events match these filters.'} onClearFilters={list.clearFilters} />
  ) : (
    <EmptyState title="Nothing logged yet" description="Every change to loans, chit funds, members, transactions, partners and users appears here, with who made it and when." />
  );

  const exportExcel = () => {
    window.open(auditExportUrl(list.apiParams), '_blank');
  };

  return (
    <div>
      <PageHeader
        title="Audit log"
        count={meta?.totalCount}
        description={
          <>
            Who changed what, and when.
            {historyStart ? <> History starts on {formatDate(historyStart)}.</> : null}
          </>
        }
        actions={
          <Button className={iconOnPhone} variant="outline" onClick={exportExcel} aria-label="Export to Excel" disabled={!meta?.totalCount}>
            <Download aria-hidden="true" />
            <span className="max-sm:sr-only">Export</span>
          </Button>
        }
      />

      <div className="mb-3 overflow-x-auto">
        <SegmentedControl aria-label="Show" size="sm" value={kind} onChange={changeKind} options={KIND_OPTIONS} />
      </div>

      <ListToolbar
        search={
          <SearchInput
            value={p.q}
            onChange={(q) => list.setParams({ q })}
            placeholder="Search by record #, name, person or reason"
            label="Search the audit log by record number, name, person, action or reason"
          />
        }
        primaryFilter={
          <NativeSelect
            aria-label="Record type"
            className="w-44"
            value={noRecordType ? ALL : p.entity ?? ALL}
            disabled={noRecordType}
            onValueChange={(value) => list.setParams({ entity: value === ALL ? null : value })}
            options={entityOptions}
          />
        }
        filters={
          <>
            <FormField label="Period">
              <DateRangePicker from={p.from} to={p.to} onChange={(from, to) => list.setParams({ from, to })} />
            </FormField>
            <FormField label="Who">
              <NativeSelect value={p.actor ?? ALL} onValueChange={(value) => list.setParams({ actor: value === ALL ? null : value })} options={actorOptions} />
            </FormField>
            <FormField label="Change">
              <NativeSelect value={p.operation ?? ALL} onValueChange={(value) => list.setParams({ operation: value === ALL ? null : value })} options={OPERATION_OPTIONS} />
            </FormField>
            <FormField label="Made in">
              <NativeSelect value={p.source ?? ALL} onValueChange={(value) => list.setParams({ source: value === ALL ? null : value })} options={SOURCE_OPTIONS} />
            </FormField>
          </>
        }
        filterCount={filterCount}
        sort={
          <NativeSelect
            aria-label="Sort by"
            size="sm"
            value={p.sort ? `${p.sort}:${p.order ?? 'asc'}` : 'default'}
            onValueChange={(value) => {
              if (value === 'default') return list.setParams({ sort: null, order: null });
              const [sort, order] = value.split(':');
              list.setParams({ sort, order: order as 'asc' | 'desc' });
            }}
            options={SORT_OPTIONS}
          />
        }
        chips={<FilterChips chips={chips} onClearAll={list.clearFilters} />}
        resultSummary={meta ? `${formatRange(meta.page, meta.pageSize, meta.totalCount)}${p.from || p.to ? ` · ${describePeriod(p.from, p.to)}` : ''}` : null}
      />

      <DataTable<AuditEvent>
        label="Audit log"
        columns={columns}
        rows={query.items}
        getRowId={(e) => e.txId}
        isInitialLoading={query.isInitialLoading}
        isRefreshing={query.isRefreshing}
        error={query.error}
        onRetry={() => void query.mutate()}
        sort={{ sort: p.sort, order: p.order }}
        onSortChange={(next) => list.setParams({ sort: next.sort, order: next.order })}
        onRowClick={(e) => setOpen(e)}
        emptyState={emptyState}
        pagination={
          meta
            ? {
                page: meta.page,
                pageSize: p.pageSize,
                totalCount: meta.totalCount,
                onPageChange: (page) => list.setParams({ page }),
                onPageSizeChange: (pageSize) => list.setParams({ pageSize }),
              }
            : undefined
        }
        renderCard={(e) => (
          <div className="space-y-2">
            <div className="flex items-start justify-between gap-3">
              <EventSummary event={e} compact />
              <OperationBadge operation={e.primary.operation} />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {e.primary.operation === 'SNAPSHOT' ? <span>System</span> : <ActorLabel row={e.primary} />}
              <EventTime value={e.occurredAt} />
            </div>
          </div>
        )}
      />

      <AuditEventSheet event={open} onClose={() => setOpen(null)} />
    </div>
  );
}
