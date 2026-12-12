/**
 * Audit log data family (the /audit page and, later, the History tabs).
 *
 *   const query = useListQuery<AuditEvent>(AUDIT, list, { itemsKey: 'events' });
 *   const { data } = useAuditEvent(txId);                 // one event, every row
 *   const { data } = useAuditActors();                    // actor filter options
 *   const { data } = useAuditRecordHistory('Loan', 57);   // a record + its child rows
 *
 * Keys: ['audit', 'list', null, params]   → `/audit?action=list&…`
 *       ['audit', 'event', txId]          → `/audit?action=event&txId=…`
 *       ['audit', 'actors', null]         → `/audit?action=actors`
 *       ['audit', 'record', id, {table}]  → `/audit?action=record&table=…&recordId=…`
 * The log only grows and the page revalidates on mount, so no write invalidates it.
 * Server: app/api/audit/route.ts (response shapes documented there).
 */
import useSWR, { type SWRConfiguration } from 'swr';
import { queryKeys, registerEndpoint } from './keys';
import type { AuditEvent, AuditRow } from '../auditFormat';

export const AUDIT = 'audit';

registerEndpoint(AUDIT, (action, id, params) => {
  const search = new URLSearchParams({ action });
  if (action === 'event' && id !== null && id !== undefined) search.set('txId', String(id));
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
  events: AuditEvent[];
  rows: AuditRow[];
  childRows: AuditRow[];
  lastKnown: Record<string, unknown> | null;
  deleted: boolean;
  truncated: boolean;
}

export interface AuditListSummary {
  historyStart: string | null;
}

/** All rows of one event, fetched when its sheet opens (cached for a re-open). */
export function useAuditEvent(txId: string | null, config?: SWRConfiguration<AuditEventResponse>) {
  return useSWR<AuditEventResponse>(txId ? queryKeys.action(AUDIT, 'event', txId) : null, config);
}

export function useAuditActors(config?: SWRConfiguration<{ actors: AuditActor[] }>) {
  return useSWR<{ actors: AuditActor[] }>(queryKeys.action(AUDIT, 'actors', null), config);
}

export function useAuditRecordHistory(table: string | null, recordId: number | null, config?: SWRConfiguration<AuditRecordHistoryResponse>) {
  return useSWR<AuditRecordHistoryResponse>(
    table && recordId ? queryKeys.action(AUDIT, 'record', recordId, { table }) : null,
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
