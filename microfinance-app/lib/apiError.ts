import { NextResponse } from 'next/server';

/**
 * An error whose message is written for the person using the app (validation, not found,
 * permission, conflict). API catch blocks may return its message and status to the client.
 * Any other error is logged server-side and answered with a generic message (errorResponse),
 * so database, file-system or library error text never reaches a client.
 */
export class PublicError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = 'PublicError';
  }
}

/**
 * Catch-block response: a PublicError keeps its own message and status; anything else is
 * logged with `context` and answered `{ error: genericMessage }` with `status`.
 */
export function errorResponse(error: unknown, context: string, genericMessage: string, status = 500) {
  if (error instanceof PublicError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  console.error(`${context} failed:`, error);
  return NextResponse.json({ error: genericMessage }, { status });
}

/**
 * Optimistic concurrency for record edits: the record changed between the read the edit is based on
 * and its write (e.g. a balance payment committed in between). 409, nothing written.
 */
export const STALE_RECORD_MESSAGE = 'This record was changed by someone else meanwhile (for example a payment was recorded). Refresh the page and try again. Nothing was changed.';

/** The 409 for an edit whose record changed meanwhile: a guarded update (`where: { id, updatedAt }`) that matched nothing (Prisma P2025). */
export function staleRecordError(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code === 'P2025' ? new PublicError(STALE_RECORD_MESSAGE, 409) : error;
}

/** Throws the 409 unless `current` (re-read under the lock) is the `updatedAt` the edit was based on (and, when sent, the client's). */
export function assertNotStale(basedOn: Date, current: Date | null | undefined, expected?: unknown): void {
  if (expected !== undefined && expected !== null && expected !== '') {
    const t = new Date(expected as string).getTime();
    if (!Number.isFinite(t) || t !== basedOn.getTime()) throw new PublicError(STALE_RECORD_MESSAGE, 409);
  }
  if (!current || current.getTime() !== basedOn.getTime()) throw new PublicError(STALE_RECORD_MESSAGE, 409);
}
