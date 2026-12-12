import type { Prisma } from '@prisma/client';
import prisma from '../prisma';
import type { AuditContext } from './context';

const text = (value: string | number | null | undefined): string => (value == null ? '' : String(value));

/**
 * Copies the audit context into the transaction-local `audit.*` settings read by the
 * audit_row_change() trigger. One statement, bound parameters only. set_config(..., true) lasts
 * until the transaction ends, so it never leaks to other users of a pooled connection; call it
 * inside an interactive transaction (right after any pg_advisory_xact_lock), before the writes.
 * Null fields are sent as '', which the trigger treats as unset.
 */
export async function setAuditContext(tx: Prisma.TransactionClient, ctx: AuditContext): Promise<void> {
  await tx.$executeRaw`SELECT
    set_config('audit.request_id', ${text(ctx.requestId)}::text, true),
    set_config('audit.source', ${text(ctx.source)}::text, true),
    set_config('audit.action', ${text(ctx.action)}::text, true),
    set_config('audit.reason', ${text(ctx.reason)}::text, true),
    set_config('audit.actor_id', ${text(ctx.actorUserId)}::text, true),
    set_config('audit.actor_name', ${text(ctx.actorName)}::text, true),
    set_config('audit.partner_id', ${text(ctx.actorPartnerId)}::text, true),
    set_config('audit.owner_id', ${text(ctx.dataOwnerId)}::text, true),
    set_config('audit.ip', ${text(ctx.ip)}::text, true),
    set_config('audit.user_agent', ${text(ctx.userAgent)}::text, true)`;
}

/**
 * Runs `fn` in an interactive transaction whose row changes are attributed to `ctx`.
 * Defaults: 30 s timeout, 10 s maxWait.
 */
export async function withAudit<T>(
  ctx: AuditContext,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  opts?: { timeout?: number; maxWait?: number }
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await setAuditContext(tx, ctx);
      return fn(tx);
    },
    { timeout: opts?.timeout ?? 30_000, maxWait: opts?.maxWait ?? 10_000 }
  );
}

/**
 * Logs an out-of-band event with no row change (login, logout, export, ...) as one AuditLog row:
 * operation 'EVENT', tableName '_event' unless given, `details` stored as newData. One INSERT
 * statement (its own transaction, so txId is that transaction's id). Never throws: a failure is
 * logged to the console and swallowed, so auditing cannot break the user's action.
 */
export async function recordEvent(
  ctx: AuditContext,
  action: string,
  details?: Record<string, unknown>,
  opts?: { tableName?: string; recordId?: number }
): Promise<void> {
  try {
    const newData = details == null ? null : JSON.stringify(details);
    await prisma.$executeRaw`INSERT INTO "AuditLog" (
        "txId", "requestId", "source", "action", "reason",
        "actorUserId", "actorName", "actorPartnerId", "dataOwnerId", "ip", "userAgent",
        "tableName", "recordId", "operation", "newData", "changedFields")
      VALUES (
        txid_current(), ${ctx.requestId || null}::text, ${ctx.source}::text, ${action}::text, ${ctx.reason ?? null}::text,
        ${ctx.actorUserId ?? null}::integer, ${ctx.actorName ?? null}::text, ${ctx.actorPartnerId ?? null}::integer,
        ${ctx.dataOwnerId ?? null}::integer, ${ctx.ip ?? null}::text, ${ctx.userAgent ?? null}::text,
        ${opts?.tableName ?? '_event'}::text, ${opts?.recordId ?? null}::integer, 'EVENT', ${newData}::jsonb, '{}'::text[])`;
  } catch (error) {
    console.error(`Audit: failed to record event ${action}:`, error);
  }
}
