/**
 * Deleting a money record (loan, repayment, contribution, auction, recovery receipt) under the
 * append-only ledger rule (plan: ~/.claude/plans/ledger-corrections-plan.md, section 3.2 and
 * Phase 2): the record's ledger entries are never deleted. Each entry that is still live gets its
 * reversal (lib/ledger reverseEntries), then the caller deletes the business record (decision D5).
 *
 * Run inside the caller's audited transaction (withAudit, or a $transaction that called
 * setAuditContext), and reverse BEFORE deleting the record.
 */
import type { Prisma, Transaction } from '@prisma/client';
import { PublicError } from '../apiError';
import {
  ENTRY_KINDS,
  LEDGER_TYPES,
  LedgerError,
  lockPartnerBalances,
  reverseEntries,
  type ReverseEntryOptions,
  type Tx,
} from './index';

/** An entry that still counts: not a reversal, and not reversed yet. */
export const LIVE_ENTRY: Prisma.TransactionWhereInput = {
  reversesId: null,
  reversedBy: { is: null },
  OR: [{ entryKind: null }, { entryKind: { not: ENTRY_KINDS.REVERSAL } }],
};

/**
 * A refused ledger operation as an error the route may show (lib/apiError PublicError):
 * NOT_FOUND / WRONG_OWNER -> 404, ALREADY_REVERSED / IS_REVERSAL -> 409, INVALID /
 * UNSUPPORTED_TYPE -> 400. Anything else (including NO_AUDIT_CONTEXT, a wiring bug) is returned
 * unchanged, so the route answers with its generic 500.
 */
export function toPublicLedgerError(error: unknown): unknown {
  if (!(error instanceof LedgerError)) return error;
  switch (error.code) {
    case 'NOT_FOUND':
    case 'WRONG_OWNER':
      return new PublicError(error.message, 404);
    case 'ALREADY_REVERSED':
    case 'IS_REVERSAL':
      return new PublicError(error.message, 409);
    case 'INVALID':
    case 'UNSUPPORTED_TYPE':
      return new PublicError(error.message, 400);
    default:
      return error;
  }
}

/**
 * The partner name to store as "entered by" on entries posted for this request: the active
 * partner (x-active-partner header) when it is one of the owner's partners, else undefined (the
 * reversal then keeps the original's entered_by).
 */
export async function resolveEnteredBy(tx: Tx, ownerId: number, partnerName: string | null | undefined): Promise<string | undefined> {
  const name = (partnerName ?? '').trim();
  if (!name) return undefined;
  const partner = await tx.partner.findFirst({ where: { name, createdById: ownerId }, select: { name: true } });
  return partner?.name ?? undefined;
}

export interface RecordEntries {
  /** Entries named directly, e.g. the record's 1:1 transactionId. null / undefined are skipped. */
  ids?: Array<number | null | undefined>;
  /** Entries linked to the record by a many-to-one link, e.g. { loanId: 5 }. */
  linked?: Prisma.TransactionWhereInput;
  /** The record, for messages: "loan #5". */
  label: string;
}

/**
 * Reverse every live entry of one record (the ids given plus the entries matching `linked`, of
 * this owner), in entry order, and return the reversals. Entries already reversed, reversal rows
 * and zero-amount entries (no money effect) are skipped, so the record's entries net to zero
 * afterwards whatever was posted before.
 *
 * Legacy entry types ('loan_given', 'loan_repaid', ...) are not reversible by the ledger helpers
 * (the balance code paths disagree on them); such a record is refused with a 409 before anything
 * is written, and the admin has to correct the entry type first.
 */
export async function reverseRecordEntries(
  tx: Tx,
  ownerId: number,
  record: RecordEntries,
  reason: string,
  opts: ReverseEntryOptions = {}
): Promise<Transaction[]> {
  // The live set is read under the same lock the reversals take, so it cannot change in between.
  await lockPartnerBalances(tx, ownerId);
  const ids = (record.ids ?? []).filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0);
  const match: Prisma.TransactionWhereInput[] = [];
  if (ids.length) match.push({ id: { in: ids } });
  if (record.linked) match.push(record.linked);
  if (match.length === 0) return [];

  // Zero-amount entries (legacy rows) have no money effect: they are left as they are.
  const entries = await tx.transaction.findMany({
    where: { createdById: ownerId, NOT: { amount: 0 }, AND: [LIVE_ENTRY, { OR: match }] },
    select: { id: true, type: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const legacy = entries.filter((e) => !LEDGER_TYPES.has(e.type));
  if (legacy.length > 0) {
    const list = legacy.map((e) => `#${e.id} (${e.type})`).join(', ');
    throw new PublicError(
      `Cannot delete ${record.label}: its ledger ${legacy.length === 1 ? 'entry' : 'entries'} ${list} ` +
        `${legacy.length === 1 ? 'has an old entry type that' : 'have old entry types that'} cannot be reversed automatically. ` +
        'Nothing was changed. Please ask the admin to correct the entry type first.',
      409
    );
  }
  try {
    return await reverseEntries(tx, ownerId, entries.map((e) => e.id), reason, opts);
  } catch (error) {
    throw toPublicLedgerError(error);
  }
}
