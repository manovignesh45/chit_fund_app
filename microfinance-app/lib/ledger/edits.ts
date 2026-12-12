/**
 * Editing a money record under the append-only ledger rule (plan:
 * ~/.claude/plans/ledger-corrections-plan.md, section 3.3 and Phase 3). A posted entry is never
 * changed:
 *   - an amount edit posts an ADJUSTMENT entry for the difference between the new amount and what
 *     the record's live entries hold (postAdjustment), on the original entry's date and partner;
 *   - a date edit reverses the record's original entries (and their adjustments) and appends them
 *     again on the new date (reverseEntry + appendEntry), so per-type sums do not change;
 *   - a loan top-up is a TOPUP entry (LOAN_DISBURSEMENT) on its own date from the paying partner,
 *     plus a LoanTopUp row (see app/api/loans/consolidated topUpLoan and lib/loanTopUp.ts).
 *
 * Run inside the caller's audited transaction (withAudit), with the reason in the audit context.
 * Every entry posted here carries the record link (loanId / contributionId / auctionId).
 */
import type { Prisma, Transaction } from '@prisma/client';
import { PublicError } from '../apiError';
import { DOCUMENT_CHARGE_LINK_WINDOW_MS, matchDocumentChargesToLoans } from '../documentChargeMatch';
import { businessDay } from '../loanTerms';
import { TRANSACTION_TYPES_CONFIG } from '../../config/config';
import {
  ENTRY_KINDS,
  LEDGER_TYPES,
  appendEntry,
  enteredByOrActor,
  lockPartnerBalances,
  postAdjustment,
  reverseEntry,
  type EntryKind,
  type Tx,
} from './index';
import { LIVE_ENTRY } from './deletes';

const MONEY_EPSILON = 0.005;
export const sameMoney = (a: number, b: number): boolean => Math.abs(a - b) < MONEY_EPSILON;
/** The UTC calendar day of a date: "2026-12-12" (how the forms send and show dates). */
export const utcDay = (d: Date | string): string => new Date(d).toISOString().slice(0, 10);
const roundMoney = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface RecordLedger {
  /** The record's original entry (its 1:1 transactionId), live. */
  original: Transaction;
  /** Every live entry of the record (original, adjustments, top-ups, balance payments...), entry order. */
  live: Transaction[];
}

/**
 * Load a record's live entries under the partner-balance lock and check they can be corrected:
 * the original entry exists, is live and has `originalType`, and no live entry has an old entry
 * type. Otherwise a 409 PublicError, before anything is written.
 */
export async function loadRecordLedger(
  tx: Tx,
  ownerId: number,
  record: {
    originalId: number | null | undefined;
    linked: Prisma.TransactionWhereInput;
    originalType: string;
    /** Entry types the edit works on (a loan's repayments are linked too, and left out). */
    types: string[];
    label: string;
    what: string;
  }
): Promise<RecordLedger> {
  await lockPartnerBalances(tx, ownerId);
  const refuse = (detail: string) =>
    new PublicError(`Cannot change the ${record.what} of ${record.label}: ${detail} Nothing was changed. Please ask the admin to check its ledger entries.`, 409);
  if (!record.originalId) throw refuse('it has no linked ledger entry.');
  const live = await tx.transaction.findMany({
    where: { createdById: ownerId, AND: [LIVE_ENTRY, { OR: [{ id: record.originalId }, { AND: [record.linked, { type: { in: record.types } }] }] }] },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const original = live.find((e) => e.id === record.originalId);
  if (!original) throw refuse(`its ledger entry #${record.originalId} is missing or already reversed.`);
  if (original.type !== record.originalType) {
    throw refuse(`its ledger entry #${original.id} has the old entry type "${original.type}", which cannot be corrected automatically.`);
  }
  const legacy = live.filter((e) => !LEDGER_TYPES.has(e.type));
  if (legacy.length) {
    throw refuse(`its ledger ${legacy.length === 1 ? 'entry' : 'entries'} ${legacy.map((e) => `#${e.id} (${e.type})`).join(', ')} ${legacy.length === 1 ? 'has an old entry type' : 'have old entry types'}.`);
  }
  return { original, live };
}

/** Sum of the live entries of one type. */
export const sumOfType = (entries: readonly Transaction[], type: string): number =>
  roundMoney(entries.filter((e) => e.type === type).reduce((s, e) => s + e.amount, 0));

export interface MovedEntries {
  reversals: Transaction[];
  /** New entry id by the id of the entry it replaces. */
  copies: Map<number, Transaction>;
}

/**
 * Move entries to another money date without editing them: each gets its reversal (on its own
 * date, decision D1), then an identical copy is appended on `date` (same type, amount, partners,
 * note, category, entry kind and links). Entries already on that UTC day, and zero-amount entries
 * (legacy rows with no money effect, which appendEntry refuses to post), are left alone. A copy of
 * a legacy row with an empty entered_by is entered by the actor (enteredByOrActor).
 */
export async function moveEntriesToDate(
  tx: Tx,
  ownerId: number,
  entries: readonly Transaction[],
  date: Date,
  reason: string,
  enteredBy?: string
): Promise<MovedEntries> {
  const out: MovedEntries = { reversals: [], copies: new Map() };
  const day = utcDay(date);
  for (const e of entries) {
    if (utcDay(e.date) === day || e.amount === 0) continue;
    out.reversals.push(await reverseEntry(tx, ownerId, e.id, reason, { enteredBy }));
    const copyEnteredBy = await enteredByOrActor(tx, enteredBy, e.entered_by, e.action_performer);
    out.copies.set(e.id, await appendEntry(tx, ownerId, {
      type: e.type,
      amount: e.amount,
      date,
      fromPartnerId: e.from_partner_id,
      toPartnerId: e.to_partner_id,
      fromPartnerName: e.from_partner,
      toPartnerName: e.to_partner,
      enteredBy: copyEnteredBy,
      actionPerformer: e.action_performer?.trim() || copyEnteredBy,
      note: e.note,
      category: e.category,
      entryKind: (e.entryKind as EntryKind | null) ?? null,
      loanId: e.loanId,
      contributionId: e.contributionId,
      auctionId: e.auctionId,
      balanceContributionId: e.balanceContributionId,
      reason,
    }));
  }
  return out;
}

/** Original entries and their adjustments (not top-ups, balance payments or reversals). */
const isOriginalOrAdjustment = (e: Transaction) =>
  (e.entryKind === null || e.entryKind === ENTRY_KINDS.ADJUSTMENT) && e.balanceContributionId === null;

// ---------------------------------------------------------------------------------------------
// Loans

/** A loan's disbursement entry, as findUnlinkedDocumentCharge needs it. */
export interface DisbursementRef {
  date: Date;
  createdAt?: Date | null;
  from_partner_id?: number | null;
}

export interface UnlinkedDocumentCharge {
  /** The loan's charge entry, found unambiguously (its amount may differ from loan.documentCharge). */
  match: { id: number; date: Date; amount: number } | null;
  /** Candidates that cannot be told apart from another loan's (or from each other). */
  ambiguous: number[] | null;
  /**
   * No match: unlinked live DOCUMENT_CHARGE entries of that day and partner that no loan claims,
   * so one of them may be this loan's (e.g. its amount was edited and it sits outside the window).
   */
  unresolved: number[] | null;
}

const at = (d: Date | null | undefined): number | null => (d ? new Date(d).getTime() : null);

/** The disbursement link rule without the amount: same partner and date, createdAt 0..10 s after. */
const inLinkWindow = (
  entry: { to_partner_id: number | null; date: Date; createdAt: Date },
  d: DisbursementRef | null | undefined
): boolean => {
  if (!d || !d.from_partner_id || entry.to_partner_id !== d.from_partner_id) return false;
  if (at(entry.date) !== at(d.date)) return false;
  const created = at(d.createdAt);
  if (created === null) return false;
  const gap = entry.createdAt.getTime() - created;
  return gap >= 0 && gap <= DOCUMENT_CHARGE_LINK_WINDOW_MS;
};

/**
 * The loan's DOCUMENT_CHARGE entry that has no loanId link (written before the links existed and
 * not linked by the migration's backfill). Only when the loan has no linked DOCUMENT_CHARGE.
 *
 * The candidates are the owner's live unlinked DOCUMENT_CHARGE entries on the disbursement's day,
 * and the loans that compete for them are the owner's loans disbursed that day with no linked
 * charge yet. In order:
 *   1. lib/documentChargeMatch over all of them (the amount must equal the loan's documentCharge);
 *   2. the same disbursement link rule WITHOUT the amount (the record's charge may have been edited
 *      before the ledger rule, so the entry holds the old amount): the entry must be the only one in
 *      this loan's window, and in no other open loan's window (the migration backfill's rule);
 *   3. otherwise, unlinked entries of that day and partner that no loan claims (by 1 or 2) are
 *      returned as `unresolved`: the caller cannot rule out that one of them is this loan's.
 */
export async function findUnlinkedDocumentCharge(
  tx: Tx,
  ownerId: number,
  loan: { id: number; documentCharge: number; borrowerName?: string | null; disbursement: DisbursementRef | null }
): Promise<UnlinkedDocumentCharge> {
  const none: UnlinkedDocumentCharge = { match: null, ambiguous: null, unresolved: null };
  const disbursement = loan.disbursement;
  if (!disbursement) return none;
  const DOC = TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE;
  const linkedCharge = await tx.transaction.count({ where: { createdById: ownerId, loanId: loan.id, type: DOC } });
  if (linkedCharge > 0) return none;

  const dayStart = new Date(`${utcDay(disbursement.date)}T00:00:00.000Z`);
  const day = { gte: dayStart, lt: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000) };
  const entries = await tx.transaction.findMany({
    where: { type: DOC, createdById: ownerId, date: day, loanId: null, AND: [LIVE_ENTRY] },
    select: { id: true, amount: true, date: true, createdAt: true, to_partner_id: true, note: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (entries.length === 0) return none;

  const rows = await tx.loan.findMany({
    where: { createdById: ownerId, id: { not: loan.id }, transaction: { is: { date: day } }, ledgerEntries: { none: { type: DOC } } },
    select: {
      id: true,
      documentCharge: true,
      borrower: { select: { name: true } },
      transaction: { select: { date: true, createdAt: true, from_partner_id: true } },
    },
  });
  const loans: { id: number; documentCharge: number; borrowerName: string | null; disbursement: DisbursementRef | null }[] = [
    { id: loan.id, documentCharge: loan.documentCharge, borrowerName: loan.borrowerName ?? null, disbursement },
    ...rows.map((l) => ({ id: l.id, documentCharge: l.documentCharge, borrowerName: l.borrower?.name ?? null, disbursement: l.transaction })),
  ];
  if (loan.borrowerName === undefined) {
    const own = await tx.loan.findUnique({ where: { id: loan.id }, select: { borrower: { select: { name: true } } } });
    loans[0].borrowerName = own?.borrower?.name ?? null;
  }

  // 1. Amount, date, partner and createdAt (then the borrower's name), over every competing loan.
  const result = matchDocumentChargesToLoans(
    loans.map((l) => ({
      id: l.id,
      documentCharge: l.documentCharge,
      borrowerName: l.borrowerName,
      disbursement: l.disbursement
        ? { date: l.disbursement.date, createdAt: l.disbursement.createdAt ?? null, partnerId: l.disbursement.from_partner_id ?? null }
        : null,
    })),
    entries.map((e) => ({ ...e, partnerId: e.to_partner_id }))
  );
  const byAmount = result.byLoan.get(loan.id);
  if (byAmount) return { ...none, match: { id: byAmount.id, date: byAmount.date, amount: byAmount.amount } };
  const tied = result.ambiguous.get(loan.id);
  if (tied) return { ...none, ambiguous: tied };

  // 2. The link window without the amount, unique both ways, among what step 1 left open.
  const taken = new Set<number>();
  for (const e of result.byLoan.values()) taken.add(e.id);
  for (const ids of result.ambiguous.values()) ids.forEach((id) => taken.add(id));
  const free = entries.filter((e) => !taken.has(e.id));
  const open = loans.filter((l) => !result.byLoan.has(l.id) && !result.ambiguous.has(l.id));
  const windowOf = new Map(open.map((l) => [l.id, free.filter((e) => inLinkWindow(e, l.disbursement))]));
  const claimedBy = (entryId: number): number[] => open.filter((l) => windowOf.get(l.id)!.some((e) => e.id === entryId)).map((l) => l.id);
  const mine = windowOf.get(loan.id) ?? [];
  if (mine.length === 1 && claimedBy(mine[0].id).length === 1) {
    return { ...none, match: { id: mine[0].id, date: mine[0].date, amount: mine[0].amount } };
  }
  if (mine.length > 0) return { ...none, ambiguous: mine.map((e) => e.id) };

  // 3. Entries of that day and partner that no other loan claims unambiguously.
  const ownedElsewhere = new Set<number>();
  for (const l of open) {
    const w = windowOf.get(l.id)!;
    if (l.id !== loan.id && w.length === 1 && claimedBy(w[0].id).length === 1) ownedElsewhere.add(w[0].id);
  }
  const partnerId = disbursement.from_partner_id ?? null;
  const unresolved = free.filter((e) => !ownedElsewhere.has(e.id) && (partnerId === null || e.to_partner_id === partnerId));
  return unresolved.length ? { ...none, unresolved: unresolved.map((e) => e.id) } : none;
}

export interface LoanMoneyChanges {
  /** New loan amount (a correction: it applies from the disbursement date). */
  amount?: number;
  documentCharge?: number;
  disbursementDate?: Date;
}

export interface LoanLedgerResult {
  /** Every entry posted (reversals, re-posted copies, adjustments), in entry order. */
  entries: Transaction[];
  /** The loan's new 1:1 original entry when the disbursement was re-posted on a new date. */
  transactionId: number | null;
}

/**
 * Bring a loan's ledger in line with corrected money fields (updateLoan). All or nothing: any
 * refusal throws and the caller's transaction rolls back.
 *   - disbursementDate: the original disbursement, its document charge and their adjustments (never
 *     top-ups) are reversed and appended again on the new date;
 *   - amount: an ADJUSTMENT LOAN_DISBURSEMENT for (new amount − the loan's live LOAN_DISBURSEMENT
 *     entries, top-ups included), from the disbursing partner, on the disbursement date;
 *   - documentCharge: an ADJUSTMENT DOCUMENT_CHARGE for (new charge − the live DOCUMENT_CHARGE
 *     entries), to the disbursing partner, on the disbursement date.
 * The differences are taken against the ledger, not the old record value, so a record that had
 * drifted from its ledger (an amount edited before this rule) is brought back in line.
 */
export async function correctLoanLedger(
  tx: Tx,
  ownerId: number,
  loan: { id: number; transactionId: number | null; documentCharge: number; label: string },
  changes: LoanMoneyChanges,
  reason: string,
  enteredBy?: string
): Promise<LoanLedgerResult> {
  const what = [changes.amount !== undefined && 'amount', changes.documentCharge !== undefined && 'document charge', changes.disbursementDate && 'disbursement date']
    .filter(Boolean).join(' and ') || 'amount';
  const load = () => loadRecordLedger(tx, ownerId, {
    originalId: loan.transactionId,
    linked: { loanId: loan.id },
    originalType: TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT,
    types: [TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT, TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE],
    label: loan.label,
    what,
  });
  let { original, live } = await load();
  const partnerId = original.from_partner_id;
  if (!partnerId) {
    throw new PublicError(`Cannot change the ${what} of ${loan.label}: its disbursement entry #${original.id} has no partner. Nothing was changed.`, 409);
  }

  // Top-ups are part of the loan amount (original + top-ups): a corrected amount must stay above
  // them, and the disbursement cannot move after the first of them.
  const topUps = live.filter((e) => e.entryKind === ENTRY_KINDS.TOPUP && e.type === TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT);
  if (changes.amount !== undefined && topUps.length) {
    const topUpSum = sumOfType(topUps, TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT);
    if (changes.amount <= topUpSum + MONEY_EPSILON) {
      throw new PublicError(
        `The corrected loan amount must be more than the ${topUpSum.toLocaleString('en-IN')} given later as top-ups: ` +
          'the loan amount includes them. Enter the original amount plus the top-ups. Nothing was changed.',
        400
      );
    }
  }
  if (changes.disbursementDate && topUps.length) {
    const firstTopUp = topUps.reduce((a, b) => (businessDay(b.date) < businessDay(a.date) ? b : a));
    if (businessDay(changes.disbursementDate) > businessDay(firstTopUp.date)) {
      throw new PublicError(
        `The disbursement date cannot be after the loan's first top-up (${utcDay(firstTopUp.date)}). Nothing was changed.`,
        400
      );
    }
  }

  // The document charge must be found before it can be moved or adjusted. An older entry with no
  // loanId is linked to the loan first (a link is not a money column), whatever its amount (the
  // record's charge may have been edited before the ledger rule); an ambiguous one refuses, and so
  // does an unlinked charge of that day and partner that might be this loan's.
  const touchesCharge = changes.documentCharge !== undefined || changes.disbursementDate !== undefined;
  const hasLinkedCharge = live.some((e) => e.type === TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE);
  if (touchesCharge && !hasLinkedCharge) {
    const found = await findUnlinkedDocumentCharge(tx, ownerId, { id: loan.id, documentCharge: loan.documentCharge, disbursement: original });
    const list = (ids: number[]) => ids.map((i) => `#${i}`).join(', ');
    if (found.match) {
      await tx.transaction.update({ where: { id: found.match.id }, data: { loanId: loan.id } });
      ({ original, live } = await load());
    } else if (found.ambiguous) {
      throw new PublicError(
        `Cannot change the ${what} of ${loan.label}: its document charge entry cannot be told apart from another loan's ` +
          `(ledger entries ${list(found.ambiguous)}). Nothing was changed. Please ask the admin to link the right entry first.`,
        409
      );
    } else if (found.unresolved && (changes.documentCharge !== undefined || loan.documentCharge > 0)) {
      throw new PublicError(
        `Cannot change the ${what} of ${loan.label}: its document charge entry was not found for sure. Ledger ` +
          `${found.unresolved.length === 1 ? 'entry' : 'entries'} ${list(found.unresolved)} ${found.unresolved.length === 1 ? 'is a document charge' : 'are document charges'} ` +
          'of the same day and partner not linked to any loan, and one of them may be this loan\'s. Nothing was changed. ' +
          'Please ask the admin to link the right entry first.',
        409
      );
    }
    // No entry at all: the charge was never posted; the adjustment below posts it in full.
  }

  const entries: Transaction[] = [];
  let transactionId: number | null = null;
  let date = original.date;

  if (changes.disbursementDate) {
    date = changes.disbursementDate;
    const toMove = live.filter((e) =>
      isOriginalOrAdjustment(e) &&
      (e.type === TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT || e.type === TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE));
    const moved = await moveEntriesToDate(tx, ownerId, toMove, date, reason, enteredBy);
    for (const r of moved.reversals) entries.push(r, moved.copies.get(r.reversesId as number)!);
    const newOriginal = moved.copies.get(original.id);
    if (newOriginal) transactionId = newOriginal.id;
    const movedIds = new Set(moved.copies.keys());
    live = [...live.filter((e) => !movedIds.has(e.id)), ...moved.copies.values()];
  }

  if (changes.amount !== undefined) {
    const delta = roundMoney(changes.amount - sumOfType(live, TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT));
    const entry = await postAdjustment(tx, ownerId, {
      type: TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT,
      delta,
      fromPartnerId: partnerId,
      date,
      loanId: loan.id,
      note: `Amount corrected on ${loan.label}`,
      reason,
      enteredBy: await enteredByOrActor(tx, enteredBy, original.entered_by),
    });
    if (entry) entries.push(entry);
  }

  if (changes.documentCharge !== undefined) {
    const delta = roundMoney(changes.documentCharge - sumOfType(live, TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE));
    const entry = await postAdjustment(tx, ownerId, {
      type: TRANSACTION_TYPES_CONFIG.DOCUMENT_CHARGE,
      delta,
      toPartnerId: partnerId,
      date,
      loanId: loan.id,
      note: `Document charge corrected on ${loan.label}`,
      reason,
      enteredBy: await enteredByOrActor(tx, enteredBy, original.entered_by),
    });
    if (entry) entries.push(entry);
  }

  return { entries, transactionId };
}

export interface LoanTopUpInput {
  loanId: number;
  label: string;
  amount: number;
  date: Date;
  partner: { id: number; name: string };
  /** The reason / note typed in the dialog (required). */
  note: string;
  /**
   * The loan's terms just before the top-up (its current interestRate / installmentAmount) and
   * the terms it sets. Stored on the LoanTopUp row so past periods keep being priced with the
   * terms in effect on their dates (lib/loanTerms termsAt).
   */
  previousTerms: LoanTopUpTerms;
  newTerms: LoanTopUpTerms;
}

export interface LoanTopUpTerms {
  interestRate: number | null;
  installmentAmount: number | null;
}

/**
 * Record more money given on a loan, on its own date, from the paying partner: a TOPUP
 * LOAN_DISBURSEMENT entry linked to the loan, and its LoanTopUp row with the terms before and
 * after it. The caller updates the loan.
 */
export async function postLoanTopUp(tx: Tx, ownerId: number, input: LoanTopUpInput) {
  const entry = await postAdjustment(tx, ownerId, {
    type: TRANSACTION_TYPES_CONFIG.LOAN_DISBURSEMENT,
    delta: input.amount,
    fromPartnerId: input.partner.id,
    date: input.date,
    loanId: input.loanId,
    entryKind: ENTRY_KINDS.TOPUP,
    note: `Top-up for ${input.label}`,
    reason: input.note,
    enteredBy: input.partner.name,
  });
  if (!entry) throw new PublicError('Enter a top-up amount greater than zero.', 400);
  const topUp = await tx.loanTopUp.create({
    data: {
      loanId: input.loanId,
      amount: input.amount,
      date: input.date,
      partnerId: input.partner.id,
      transactionId: entry.id,
      note: input.note,
      previousInterestRate: input.previousTerms.interestRate,
      previousInstallmentAmount: input.previousTerms.installmentAmount,
      newInterestRate: input.newTerms.interestRate,
      newInstallmentAmount: input.newTerms.installmentAmount,
      createdById: ownerId,
    },
  });
  return { entry, topUp };
}

// ---------------------------------------------------------------------------------------------
// Chit funds

export interface SimpleRecordLedgerInput {
  label: string;
  originalId: number | null;
  /** Many-to-one link of the record's entries, e.g. { contributionId: 5 }. */
  linked: Prisma.TransactionWhereInput;
  type: string;
  /** Which side of the original entry holds the partner: 'to' (money in) or 'from' (money out). */
  partnerSide: 'to' | 'from';
  links: { contributionId?: number; auctionId?: number };
  amount?: number;
  date?: Date;
}

/**
 * Contribution / auction edits: a date change re-posts the original entry and its adjustments on
 * the new date (balance payments keep their own dates); an amount change posts an ADJUSTMENT of
 * `type` for (new amount − the record's live entries of that type, balance payments included),
 * on the original entry's (possibly new) date and partner.
 */
export async function correctRecordLedger(
  tx: Tx,
  ownerId: number,
  input: SimpleRecordLedgerInput,
  reason: string,
  enteredBy?: string
): Promise<LoanLedgerResult> {
  const what = [input.amount !== undefined && 'amount', input.date && 'date'].filter(Boolean).join(' and ') || 'amount';
  let { original, live } = await loadRecordLedger(tx, ownerId, {
    originalId: input.originalId,
    linked: input.linked,
    originalType: input.type,
    types: [input.type],
    label: input.label,
    what,
  });
  const partnerId = input.partnerSide === 'to' ? original.to_partner_id : original.from_partner_id;
  if (!partnerId) {
    throw new PublicError(`Cannot change the ${what} of ${input.label}: its ledger entry #${original.id} has no partner. Nothing was changed.`, 409);
  }
  const entries: Transaction[] = [];
  let transactionId: number | null = null;
  let date = original.date;
  if (input.date) {
    date = input.date;
    const toMove = live.filter((e) => isOriginalOrAdjustment(e) && e.type === input.type);
    const moved = await moveEntriesToDate(tx, ownerId, toMove, date, reason, enteredBy);
    for (const r of moved.reversals) entries.push(r, moved.copies.get(r.reversesId as number)!);
    const newOriginal = moved.copies.get(original.id);
    if (newOriginal) {
      transactionId = newOriginal.id;
      original = newOriginal;
    }
    const movedIds = new Set(moved.copies.keys());
    live = [...live.filter((e) => !movedIds.has(e.id)), ...moved.copies.values()];
  }
  if (input.amount !== undefined) {
    const delta = roundMoney(input.amount - sumOfType(live, input.type));
    const entry = await postAdjustment(tx, ownerId, {
      type: input.type,
      delta,
      ...(input.partnerSide === 'to' ? { toPartnerId: partnerId } : { fromPartnerId: partnerId }),
      date,
      ...input.links,
      note: `Amount corrected on ${input.label}`,
      reason,
      enteredBy: await enteredByOrActor(tx, enteredBy, original.entered_by),
    });
    if (entry) entries.push(entry);
  }
  return { entries, transactionId };
}
