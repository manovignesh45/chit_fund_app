/**
 * Audit log data family (the /audit page and, later, the History tabs).
 *
 *   const query = useListQuery<AuditEvent>(AUDIT, list, { itemsKey: 'events' });
 *   const { data } = useAuditEvent(event.key);            // one event, every row
 *   const { data } = useAuditActors();                    // actor filter options
 *   const { data } = useAuditRecordHistory('Loan', 57, { page: 1, pageSize: 25, scope: 'related' });
 *
 * Keys: ['audit', 'list', null, params]   → `/audit?action=list&…`
 *       ['audit', 'event', key]           → `/audit?action=event&key=<txId>:<epochMs>`
 *       ['audit', 'actors', null]         → `/audit?action=actors`
 *       ['audit', 'record', id, {table, page, pageSize, scope}]
 *                                         → `/audit?action=record&table=…&recordId=…&page=…`
 * The log only grows and the page revalidates on mount, so no write invalidates it.
 * Server: app/api/audit/route.ts (response shapes documented there).
 */
import useSWR, { type SWRConfiguration } from 'swr';
import { queryKeys, registerEndpoint } from './keys';
import type { AuditEvent, AuditRecordScope, AuditRow } from '../auditFormat';
import type { ListMeta } from '../list/types';

export const AUDIT = 'audit';

registerEndpoint(AUDIT, (action, id, params) => {
  const search = new URLSearchParams({ action });
  if (action === 'event' && id !== null && id !== undefined) search.set('key', String(id));
  if (action === 'record' && id !== null && id !== undefined) search.set('recordId', String(id));
  for (const [name, value] of Object.entries(params)) search.set(name, value);
  return `/audit?${search.toString()}`;
});

export interface AuditEventResponse {
  event: AuditEvent;
  rows: AuditRow[];
  truncated: boolean;
}

export interface AuditActor {
  id: number;
  name: string;
  partner: boolean;
}

export interface AuditRecordHistoryResponse {
  table: string;
  recordId: number;
  scope: AuditRecordScope;
  /** One page of events, newest first; the baseline is one collapsed event. */
  events: AuditEvent[];
  meta: ListMeta;
  summary: { historyStart: string | null; counts: Record<AuditRecordScope, number> };
  rows: AuditRow[];
  childRows: AuditRow[];
  lastKnown: Record<string, unknown> | null;
  deleted: boolean;
  truncated: boolean;
}

export interface AuditListSummary {
  historyStart: string | null;
}

/** All rows of one event (its `key`, eventKeyOf), fetched when its sheet opens (cached for a re-open). */
export function useAuditEvent(key: string | null, config?: SWRConfiguration<AuditEventResponse>) {
  return useSWR<AuditEventResponse>(key ? queryKeys.action(AUDIT, 'event', key) : null, config);
}

export function useAuditActors(config?: SWRConfiguration<{ actors: AuditActor[] }>) {
  return useSWR<{ actors: AuditActor[] }>(queryKeys.action(AUDIT, 'actors', null), config);
}

export interface AuditRecordHistoryParams {
  page?: number;
  pageSize?: number;
  scope?: AuditRecordScope;
}

/** One page of a record's history (History tabs). Pass table null to skip the request. */
export function useAuditRecordHistory(
  table: string | null,
  recordId: number | null,
  params: AuditRecordHistoryParams = {},
  config?: SWRConfiguration<AuditRecordHistoryResponse>
) {
  const { page = 1, pageSize = 10, scope = 'related' } = params;
  return useSWR<AuditRecordHistoryResponse>(
    table && recordId ? queryKeys.action(AUDIT, 'record', recordId, { table, page, pageSize, scope }) : null,
    config
  );
}

/** The export URL for the current filters (opened in a new tab, like the transactions export). */
export function auditExportUrl(params: Record<string, string | number>): string {
  const search = new URLSearchParams({ action: 'export' });
  for (const [name, value] of Object.entries(params)) {
    if (name === 'page' || name === 'pageSize') continue;
    search.set(name, String(value));
  }
  return `/api/audit?${search.toString()}`;
}
