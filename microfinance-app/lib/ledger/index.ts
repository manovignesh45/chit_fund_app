/**
 * The cash ledger ("Transaction" rows), append-only for money (plan:
 * ~/.claude/plans/ledger-corrections-plan.md, section 3).
 *
 * Every row stores running balances (partnerBalance, totalBalance) in ENTRY order (createdAt, id).
 * Appending a row never needs a replay: its balances are the latest ones plus its own effect. So a
 * correction is always a NEW row:
 *   - delete  -> reverseEntry: the mirror entry (same type and partners, negated amount);
 *   - edit    -> postAdjustment: an entry for the signed difference (or a loan top-up).
 *
 * All helpers run inside the caller's audited interactive transaction (withAudit, or a
 * $transaction that called setAuditContext); they refuse to run without audit context. They take
 * the per-owner partner-balance lock themselves before reading balances.
 */
import type { Prisma, Transaction } from '@prisma/client';
import { LEDGER_TYPES, ledgerEffect, storedPartnerId } from './effects';
import { lockPartnerBalances } from './lock';

export { lockPartnerBalances } from './lock';
export { LEDGER_TYPES, ledgerEffect, storedPartnerId } from './effects';
export type { LedgerEffect, LedgerRow } from './effects';

export type Tx = Prisma.TransactionClient;

export const ENTRY_KINDS = { REVERSAL: 'REVERSAL', ADJUSTMENT: 'ADJUSTMENT', TOPUP: 'TOPUP' } as const;
export type EntryKind = (typeof ENTRY_KINDS)[keyof typeof ENTRY_KINDS];

export type LedgerErrorCode =
  | 'NO_AUDIT_CONTEXT'
  | 'WRONG_ISOLATION'
  | 'INVALID'
  | 'UNSUPPORTED_TYPE'
  | 'NOT_FOUND'
  | 'WRONG_OWNER'
  | 'ALREADY_REVERSED'
  | 'IS_REVERSAL';

/** A refused ledger operation. `code` is stable; routes map it to a status (e.g. NOT_FOUND / WRONG_OWNER -> 404, the rest -> 400/409). */
export class LedgerError extends Error {
  readonly code: LedgerErrorCode;
  readonly entryId?: number;
  constructor(code: LedgerErrorCode, message: string, entryId?: number) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.entryId = entryId;
  }
}

export interface AppendEntryInput {
  type: string;
  /** Signed. Negative on reversals and on downward adjustments. */
  amount: number;
  /** The money date (reports, filters). Entry order is createdAt, set here. */
  date: Date;
  fromPartnerId?: number | null;
  toPartnerId?: number | null;
  /** Partner name snapshots; looked up from the partner ids when omitted. */
  fromPartnerName?: string | null;
  toPartnerName?: string | null;
  /** Who entered it (a partner name, like the other creation paths). */
  enteredBy: string;
  /** Defaults to enteredBy. */
  actionPerformer?: string;
  note?: string | null;
  category?: string | null;
  entryKind?: EntryKind | null;
  reversesId?: number | null;
  loanId?: number | null;
  contributionId?: number | null;
  auctionId?: number | null;
  balanceContributionId?: number | null;
  /** Stored as the audit reason of the transaction when the caller's context has none. */
  reason?: string | null;
}

export interface ReverseEntryOptions {
  /** Defaults to the original's date (decision D1: that period nets to zero). */
  date?: Date;
  /** Who entered the reversal (partner name); defaults to the original's entered_by / action_performer. */
  enteredBy?: string;
}

export interface PostAdjustmentInput {
  type: string;
  /** Signed difference (new − old). Zero: nothing is posted. */
  delta: number;
  fromPartnerId?: number | null;
  toPartnerId?: number | null;
  date: Date;
  loanId?: number | null;
  contributionId?: number | null;
  auctionId?: number | null;
  balanceContributionId?: number | null;
  note: string;
  /** Required (decision D4). Appended to the note and used as the audit reason when unset. */
  reason: string;
  /** 'ADJUSTMENT' (default) or 'TOPUP' (more money given on a loan, on its own date). */
  entryKind?: Exclude<EntryKind, 'REVERSAL'>;
  enteredBy: string;
  actionPerformer?: string;
  category?: string | null;
}

// ---------------------------------------------------------------------------------------------

/**
 * Throws unless the transaction carries audit context (audit.source set by setAuditContext /
 * withAudit) and runs at READ COMMITTED. The running balances are read after the partner-balance
 * lock is granted; only READ COMMITTED lets those reads see what the previous lock holder
 * committed. A SERIALIZABLE / REPEATABLE READ snapshot is taken at the transaction's first
 * statement (usually the lock itself, before the wait), so the new entry would be built on a stale
 * latest row and every later running balance would carry the error forward.
 */
export async function assertAuditContext(tx: Tx): Promise<void> {
  const rows = await tx.$queryRaw<{ src: string; iso: string }[]>`
    SELECT coalesce(current_setting('audit.source', true), '') AS src, current_setting('transaction_isolation') AS iso`;
  if (!rows[0]?.src) {
    throw new LedgerError('NO_AUDIT_CONTEXT', 'Ledger writes must run inside withAudit (or a $transaction that calls setAuditContext).');
  }
  if (rows[0].iso !== 'read committed') {
    throw new LedgerError('WRONG_ISOLATION', `Ledger writes must run at READ COMMITTED (this transaction is ${rows[0].iso}): the partner-balance lock serialises them.`);
  }
}

/** Sets the transaction-local audit reason, unless the caller's context already has one. */
async function setAuditReasonIfUnset(tx: Tx, reason: string | null | undefined): Promise<void> {
  const text = (reason ?? '').trim();
  if (!text) return;
  await tx.$executeRaw`SELECT set_config('audit.reason', ${text}::text, true)
    WHERE coalesce(current_setting('audit.reason', true), '') = ''`;
}

/**
 * The "entered by" name for an entry posted on behalf of an older one (a reversal, a moved copy,
 * an adjustment): the first non-empty candidate, else the audit actor's name of this transaction,
 * else 'system'. Legacy rows can carry an empty entered_by / action_performer, which appendEntry
 * refuses, so a correction of such a row must not copy it blindly.
 */
export async function enteredByOrActor(tx: Tx, ...candidates: Array<string | null | undefined>): Promise<string> {
  for (const c of candidates) {
    const text = typeof c === 'string' ? c.trim() : '';
    if (text) return text;
  }
  const rows = await tx.$queryRaw<{ name: string }[]>`SELECT coalesce(current_setting('audit.actor_name', true), '') AS name`;
  return rows[0]?.name?.trim() || 'system';
}

const requireText = (value: unknown, what: string): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new LedgerError('INVALID', `${what} is required.`);
  return text;
};

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const optionalId = (v: number | null | undefined, what: string): number | null => {
  if (v === null || v === undefined) return null;
  if (!isId(v)) throw new LedgerError('INVALID', `${what} must be a positive integer.`);
  return v;
};

/**
 * Running balance of partner `partnerId` after every entry so far, as the reference replay would
 * compute it: the balance stored on the latest row whose stored partner is this partner, plus the
 * effect on this partner of any later rows that moved it without storing its balance (rows with
 * both partner ids where this partner is from_partner_id, e.g. a legacy one-row transfer).
 */
async function currentPartnerBalance(tx: Tx, ownerId: number, partnerId: number): Promise<number> {
  const anchor = await tx.transaction.findFirst({
    where: {
      createdById: ownerId,
      partnerBalance: { not: null },
      OR: [{ to_partner_id: partnerId }, { to_partner_id: null, from_partner_id: partnerId }],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, createdAt: true, partnerBalance: true },
  });
  const later = await tx.transaction.findMany({
    where: {
      createdById: ownerId,
      from_partner_id: partnerId,
      AND: [{ to_partner_id: { not: null } }, { NOT: { to_partner_id: partnerId } }],
      ...(anchor
        ? { OR: [{ createdAt: { gt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { gt: anchor.id } }] }
        : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { type: true, amount: true, from_partner_id: true, to_partner_id: true },
  });
  let balance = anchor?.partnerBalance ?? 0;
  for (const row of later) balance += ledgerEffect(row).partners.get(partnerId) ?? 0;
  return balance;
}

/** Throws unless every given link points at a record of this owner. */
async function assertLinksOwned(tx: Tx, ownerId: number, links: {
  loanId: number | null; contributionId: number | null; auctionId: number | null; balanceContributionId: number | null;
}): Promise<void> {
  if (links.loanId !== null) {
    const loan = await tx.loan.findUnique({ where: { id: links.loanId }, select: { createdById: true } });
    if (!loan || loan.createdById !== ownerId) throw new LedgerError('INVALID', `Loan #${links.loanId} not found.`);
  }
  for (const [key, id] of [['contributionId', links.contributionId], ['balanceContributionId', links.balanceContributionId]] as const) {
    if (id === null) continue;
    const c = await tx.contribution.findUnique({ where: { id }, select: { createdById: true, chitFund: { select: { createdById: true } } } });
    if (!c || (c.createdById ?? c.chitFund.createdById) !== ownerId) throw new LedgerError('INVALID', `Contribution #${id} not found (${key}).`);
  }
  if (links.auctionId !== null) {
    const a = await tx.auction.findUnique({ where: { id: links.auctionId }, select: { chitFund: { select: { createdById: true } } } });
    if (!a || a.chitFund.createdById !== ownerId) throw new LedgerError('INVALID', `Auction #${links.auctionId} not found.`);
  }
}

/**
 * Append one ledger entry with its running balances.
 *
 * Takes the partner-balance lock, then: totalBalance = the latest row's totalBalance (entry order)
 * + the entry's effect on the total; partnerBalance = the running balance of the row's stored
 * partner (to_partner_id, else from_partner_id) + the entry's effect on that partner (0 when the
 * row has no partner). createdAt is set to now, and strictly after the owner's latest entry, so
 * the new row is last in entry order even if clocks or transaction start times disagree. The
 * result equals what app/api/recalculate-balances would store for it.
 */
export async function appendEntry(tx: Tx, ownerId: number, data: AppendEntryInput): Promise<Transaction> {
  await assertAuditContext(tx);
  if (!isId(ownerId)) throw new LedgerError('INVALID', 'Owner id is required.');
  if (!LEDGER_TYPES.has(data.type)) throw new LedgerError('UNSUPPORTED_TYPE', `Entry type "${data.type}" is not supported by the ledger helpers.`);
  if (typeof data.amount !== 'number' || !Number.isFinite(data.amount)) throw new LedgerError('INVALID', 'Amount must be a finite number.');
  if (data.amount === 0 && !data.reversesId) throw new LedgerError('INVALID', 'Amount must not be zero.');
  if (!(data.date instanceof Date) || Number.isNaN(data.date.getTime())) throw new LedgerError('INVALID', 'Date is required.');
  const enteredBy = requireText(data.enteredBy, 'enteredBy');
  const fromPartnerId = optionalId(data.fromPartnerId, 'fromPartnerId');
  const toPartnerId = optionalId(data.toPartnerId, 'toPartnerId');
  const links = {
    loanId: optionalId(data.loanId, 'loanId'),
    contributionId: optionalId(data.contributionId, 'contributionId'),
    auctionId: optionalId(data.auctionId, 'auctionId'),
    balanceContributionId: optionalId(data.balanceContributionId, 'balanceContributionId'),
  };
  const amount = data.amount === 0 ? 0 : data.amount; // never store -0

  await lockPartnerBalances(tx, ownerId);
  await setAuditReasonIfUnset(tx, data.reason);

  // Partners must belong to this owner; their names are snapshotted on the row.
  const partnerIds = [fromPartnerId, toPartnerId].filter((id): id is number => id !== null);
  const partners = partnerIds.length
    ? await tx.partner.findMany({ where: { id: { in: partnerIds } }, select: { id: true, name: true, createdById: true } })
    : [];
  for (const id of partnerIds) {
    const p = partners.find((x) => x.id === id);
    if (!p || p.createdById !== ownerId) throw new LedgerError('INVALID', `Partner #${id} not found.`);
  }
  await assertLinksOwned(tx, ownerId, links);
  const nameOf = (id: number | null) => (id === null ? null : partners.find((p) => p.id === id)!.name);

  const row = { type: data.type, amount, from_partner_id: fromPartnerId, to_partner_id: toPartnerId };
  const effect = ledgerEffect(row);
  const latest = await tx.transaction.findFirst({
    where: { createdById: ownerId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { totalBalance: true, createdAt: true },
  });
  const totalBalance = (latest?.totalBalance ?? 0) + effect.total;
  const stored = storedPartnerId(row);
  const partnerBalance = stored === null
    ? 0
    : (await currentPartnerBalance(tx, ownerId, stored)) + (effect.partners.get(stored) ?? 0);

  const now = Date.now();
  const createdAt = new Date(latest && latest.createdAt.getTime() >= now ? latest.createdAt.getTime() + 1 : now);

  return tx.transaction.create({
    data: {
      type: data.type,
      amount,
      date: data.date,
      note: data.note ?? null,
      category: data.category ?? null,
      createdById: ownerId,
      from_partner_id: fromPartnerId,
      to_partner_id: toPartnerId,
      from_partner: data.fromPartnerName !== undefined ? data.fromPartnerName : nameOf(fromPartnerId),
      to_partner: data.toPartnerName !== undefined ? data.toPartnerName : nameOf(toPartnerId),
      action_performer: data.actionPerformer?.trim() || enteredBy,
      entered_by: enteredBy,
      partnerBalance,
      totalBalance,
      createdAt,
      entryKind: data.entryKind ?? null,
      reversesId: data.reversesId ?? null,
      loanId: links.loanId,
      contributionId: links.contributionId,
      auctionId: links.auctionId,
      balanceContributionId: links.balanceContributionId,
    },
  });
}

/**
 * Post the reversal of entry `entryId`: same type, partner ids and names, category and links,
 * amount = −original, date = the original's (or opts.date), reversesId = the original,
 * entryKind 'REVERSAL', note "Reversal of #<id>: <reason>". The pair nets to zero in every
 * per-type sum and in every running balance. Refuses (LedgerError) an entry of another owner, an
 * entry that is itself a reversal, and an entry already reversed (also enforced by the unique
 * Transaction.reversesId). The business record linked to the original is not touched.
 */
export async function reverseEntry(
  tx: Tx,
  ownerId: number,
  entryId: number,
  reason: string,
  opts: ReverseEntryOptions = {}
): Promise<Transaction> {
  await assertAuditContext(tx);
  const why = requireText(reason, 'A reason');
  if (!isId(entryId)) throw new LedgerError('INVALID', 'Entry id is required.');
  if (opts.date !== undefined && (!(opts.date instanceof Date) || Number.isNaN(opts.date.getTime()))) {
    throw new LedgerError('INVALID', 'Reversal date is invalid.');
  }
  // Lock first: the "already reversed" check and the insert must not race another reversal.
  await lockPartnerBalances(tx, ownerId);

  const original = await tx.transaction.findUnique({
    where: { id: entryId },
    include: { reversedBy: { select: { id: true } } },
  });
  if (!original) throw new LedgerError('NOT_FOUND', `Entry #${entryId} not found.`, entryId);
  if (original.createdById !== ownerId) throw new LedgerError('WRONG_OWNER', `Entry #${entryId} not found.`, entryId);
  if (original.reversesId !== null || original.entryKind === ENTRY_KINDS.REVERSAL) {
    throw new LedgerError('IS_REVERSAL', `Entry #${entryId} is itself a reversal and cannot be reversed.`, entryId);
  }
  if (original.reversedBy) {
    throw new LedgerError('ALREADY_REVERSED', `Entry #${entryId} is already reversed by #${original.reversedBy.id}.`, entryId);
  }

  // A legacy row may have an empty entered_by: the reversal is then entered by the actor.
  const enteredBy = await enteredByOrActor(tx, opts.enteredBy, original.entered_by, original.action_performer);
  const actionPerformer = (opts.enteredBy ?? '').trim() || (original.action_performer ?? '').trim() || enteredBy;

  return appendEntry(tx, ownerId, {
    type: original.type,
    amount: original.amount === 0 ? 0 : -original.amount,
    date: opts.date ?? original.date,
    fromPartnerId: original.from_partner_id,
    toPartnerId: original.to_partner_id,
    fromPartnerName: original.from_partner,
    toPartnerName: original.to_partner,
    enteredBy,
    actionPerformer,
    note: `Reversal of #${original.id}: ${why}`,
    category: original.category,
    entryKind: ENTRY_KINDS.REVERSAL,
    reversesId: original.id,
    loanId: original.loanId,
    contributionId: original.contributionId,
    auctionId: original.auctionId,
    balanceContributionId: original.balanceContributionId,
    reason: why,
  });
}

/**
 * Reverse several entries (e.g. both rows of a partner transfer, or every entry of a record) in
 * entry order (createdAt, id). Duplicate ids are reversed once. Any refusal throws, and the
 * caller's transaction rolls back the reversals already posted.
 */
export async function reverseEntries(
  tx: Tx,
  ownerId: number,
  ids: number[],
  reason: string,
  opts: ReverseEntryOptions = {}
): Promise<Transaction[]> {
  await assertAuditContext(tx);
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  await lockPartnerBalances(tx, ownerId);
  const rows = await tx.transaction.findMany({
    where: { id: { in: unique } },
    select: { id: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const missing = unique.find((id) => !rows.some((r) => r.id === id));
  if (missing !== undefined) throw new LedgerError('NOT_FOUND', `Entry #${missing} not found.`, missing);
  const out: Transaction[] = [];
  for (const row of rows) out.push(await reverseEntry(tx, ownerId, row.id, reason, opts));
  return out;
}

/**
 * Append a correcting entry for a difference: amount = delta (signed), entryKind 'ADJUSTMENT'
 * (default) or 'TOPUP', linked to the record, note "<note>: <reason>". A zero delta posts nothing
 * and returns null. Example: a loan typed as 30,000 instead of 40,000 -> type LOAN_DISBURSEMENT,
 * delta +10,000, fromPartnerId = the disbursing partner, date = the disbursement date.
 */
export async function postAdjustment(tx: Tx, ownerId: number, input: PostAdjustmentInput): Promise<Transaction | null> {
  await assertAuditContext(tx);
  if (typeof input.delta !== 'number' || !Number.isFinite(input.delta)) throw new LedgerError('INVALID', 'Delta must be a finite number.');
  if (input.delta === 0) return null;
  const reason = requireText(input.reason, 'A reason');
  const kind = input.entryKind ?? ENTRY_KINDS.ADJUSTMENT;
  if (kind !== ENTRY_KINDS.ADJUSTMENT && kind !== ENTRY_KINDS.TOPUP) {
    throw new LedgerError('INVALID', `entryKind must be ADJUSTMENT or TOPUP, not ${String(kind)}.`);
  }
  if (!input.fromPartnerId && !input.toPartnerId) throw new LedgerError('INVALID', 'An adjustment needs a partner.');
  const note = (input.note ?? '').trim();

  return appendEntry(tx, ownerId, {
    type: input.type,
    amount: input.delta,
    date: input.date,
    fromPartnerId: input.fromPartnerId ?? null,
    toPartnerId: input.toPartnerId ?? null,
    enteredBy: input.enteredBy,
    actionPerformer: input.actionPerformer,
    note: note ? `${note}: ${reason}` : reason,
    category: input.category ?? null,
    entryKind: kind,
    loanId: input.loanId ?? null,
    contributionId: input.contributionId ?? null,
    auctionId: input.auctionId ?? null,
    balanceContributionId: input.balanceContributionId ?? null,
    reason,
  });
}
