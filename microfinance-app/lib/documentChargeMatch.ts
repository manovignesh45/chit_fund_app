/**
 * Pair loans with their DOCUMENT_CHARGE ledger entries.
 *
 * Since the ledger links (migration 20261213_ledger_reversals), createLoan sets Transaction.loanId
 * on the entry, and the migration linked the unambiguous older ones; use that link first. This
 * matcher is for the entries that still have no link. Before the links, there was no foreign key
 * from a DOCUMENT_CHARGE transaction to its loan. createLoan
 * (app/api/loans/consolidated/route.ts) writes, in one database transaction and in this order:
 *   1. the LOAN_DISBURSEMENT (amount = loan amount, from_partner_id = the disbursing partner), then
 *   2. the DOCUMENT_CHARGE (amount = loan.documentCharge, the same `date`, to_partner_id = the same
 *      partner, note "Document charge for loan to <borrower name at creation>").
 * So the charge is the entry with the same owner, amount, date and partner whose createdAt is at or
 * just after the disbursement's (milliseconds in practice; the 2026-11-18 data fix inserted the
 * missing ones at disbursement createdAt + 1 ms). That link does not depend on the borrower's name,
 * which can be edited after the loan is created.
 *
 * Matching runs over every loan and entry passed in at once, so an entry is never given to one
 * loan when another loan is the better fit:
 *   1. Linked: same date (exact), amount, partner, and 0 ≤ entry.createdAt − disbursement.createdAt
 *      ≤ DOCUMENT_CHARGE_LINK_WINDOW_MS. Closest createdAt wins. Equally close candidates are
 *      split by the note's name only when it still names the loan's borrower exactly.
 *   2. Name fallback (the old rule, for entries that are not linked, e.g. hand-entered ones):
 *      same calendar day and amount, note equal to "Document charge for loan to <name>", then
 *      note containing the name. Closest createdAt wins.
 * Whenever the best candidates are equally plausible and nothing tells them apart, none of them
 * is matched and the loans involved are reported in `ambiguous` (never a guess).
 */

/** Generous upper bound on the gap between a loan's two inserts in createLoan (milliseconds apart in practice). */
export const DOCUMENT_CHARGE_LINK_WINDOW_MS = 10_000;

/** The note createLoan writes on a loan's DOCUMENT_CHARGE entry. */
export function documentChargeNote(borrowerName: string): string {
  return `Document charge for loan to ${borrowerName}`;
}

type When = Date | string;

export interface DocumentChargeLoan {
  id: number;
  documentCharge: number;
  /** The borrower's current name (may differ from the name in the entry's note). */
  borrowerName: string | null;
  /** The loan's LOAN_DISBURSEMENT entry; null when it has none. */
  disbursement: { date: When; createdAt?: When | null; partnerId?: number | null } | null;
}

export interface DocumentChargeEntry {
  id: number;
  amount: number;
  date: When;
  createdAt?: When | null;
  /** to_partner_id: the partner the charge was credited to. */
  partnerId?: number | null;
  note: string | null;
}

export interface DocumentChargeMatch<E extends DocumentChargeEntry> {
  byLoan: Map<number, E>;
  /** Loans whose entry could not be told apart from another loan's: loan id → candidate entry ids. */
  ambiguous: Map<number, number[]>;
  /** Entries not matched to any loan (including the candidates of ambiguous loans). */
  unmatched: E[];
}

interface Pair<L, E> {
  loan: L;
  entry: E;
  score: number;
  exactName: boolean;
}

const time = (w: When | null | undefined): number | null => {
  if (w === null || w === undefined) return null;
  const t = new Date(w).getTime();
  return Number.isFinite(t) ? t : null;
};
const dayKey = (w: When) => new Date(w).toISOString().slice(0, 10);
const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.005;

export function matchDocumentChargesToLoans<L extends DocumentChargeLoan, E extends DocumentChargeEntry>(
  loans: L[],
  entries: E[]
): DocumentChargeMatch<E> {
  const byLoan = new Map<number, E>();
  const ambiguous = new Map<number, number[]>();
  const doneLoans = new Set<number>(); // matched or ambiguous
  const doneEntries = new Set<number>(); // matched or held as an ambiguous candidate

  const eligible = loans.filter((l) => l.documentCharge > 0 && l.disbursement);
  const exactName = (l: L, e: E) => !!l.borrowerName && e.note === documentChargeNote(l.borrowerName);

  /** Greedy by score; a tie between pairs that share a loan or an entry is ambiguous unless broken. */
  const assign = (pairs: Pair<L, E>[], nameTieBreak: boolean) => {
    let live = pairs;
    for (;;) {
      live = live.filter((p) => !doneLoans.has(p.loan.id) && !doneEntries.has(p.entry.id));
      if (live.length === 0) return;
      const best = Math.min(...live.map((p) => p.score));
      const atBest = live
        .filter((p) => p.score === best)
        .sort((a, b) => a.loan.id - b.loan.id || a.entry.id - b.entry.id);
      // The tie group: pairs at the best score connected to the first one through a shared loan or entry.
      const group = [atBest[0]];
      for (let grew = true; grew; ) {
        grew = false;
        for (const p of atBest) {
          if (group.includes(p)) continue;
          if (group.some((g) => g.loan.id === p.loan.id || g.entry.id === p.entry.id)) {
            group.push(p);
            grew = true;
          }
        }
      }
      let take = group.length === 1 ? group : [];
      if (take.length === 0 && nameTieBreak) {
        const named = group.filter((p) => p.exactName);
        const isMatching =
          new Set(named.map((p) => p.loan.id)).size === named.length &&
          new Set(named.map((p) => p.entry.id)).size === named.length;
        if (named.length > 0 && isMatching) take = named;
      }
      if (take.length > 0) {
        for (const p of take) {
          byLoan.set(p.loan.id, p.entry);
          doneLoans.add(p.loan.id);
          doneEntries.add(p.entry.id);
        }
        continue;
      }
      for (const p of group) {
        ambiguous.set(p.loan.id, [...(ambiguous.get(p.loan.id) ?? []), p.entry.id]);
        doneLoans.add(p.loan.id);
        doneEntries.add(p.entry.id);
      }
    }
  };

  // 1. Linked to the disbursement: same date, amount and partner, created at or just after it.
  const linked: Pair<L, E>[] = [];
  for (const loan of eligible) {
    const d = loan.disbursement!;
    const dDate = time(d.date);
    const dCreated = time(d.createdAt);
    if (dDate === null || dCreated === null || d.partnerId === null || d.partnerId === undefined) continue;
    for (const entry of entries) {
      const eCreated = time(entry.createdAt);
      if (eCreated === null || entry.partnerId !== d.partnerId) continue;
      if (!sameAmount(entry.amount, loan.documentCharge) || time(entry.date) !== dDate) continue;
      const gap = eCreated - dCreated;
      if (gap < 0 || gap > DOCUMENT_CHARGE_LINK_WINDOW_MS) continue;
      linked.push({ loan, entry, score: gap, exactName: exactName(loan, entry) });
    }
  }
  assign(linked, true);

  // 2. Name fallback (the rule used before the link above): exact note, then note containing the name.
  const byName = (mode: 'exact' | 'contains'): Pair<L, E>[] => {
    const pairs: Pair<L, E>[] = [];
    for (const loan of eligible) {
      if (doneLoans.has(loan.id)) continue;
      const name = (loan.borrowerName ?? '').trim();
      if (!name) continue;
      const d = loan.disbursement!;
      const day = dayKey(d.date);
      const dCreated = time(d.createdAt);
      for (const entry of entries) {
        if (doneEntries.has(entry.id)) continue;
        if (!sameAmount(entry.amount, loan.documentCharge) || dayKey(entry.date) !== day) continue;
        const ok = mode === 'exact'
          ? exactName(loan, entry)
          : (entry.note ?? '').toLowerCase().includes(name.toLowerCase());
        if (!ok) continue;
        const eCreated = time(entry.createdAt);
        const score = dCreated !== null && eCreated !== null ? Math.abs(eCreated - dCreated) : Infinity;
        pairs.push({ loan, entry, score, exactName: mode === 'exact' });
      }
    }
    return pairs;
  };
  assign(byName('exact'), false);
  assign(byName('contains'), false);

  const matched = new Set([...byLoan.values()].map((e) => e.id));
  return { byLoan, ambiguous, unmatched: entries.filter((e) => !matched.has(e.id)) };
}
