import { computeLoanDuePeriods, getLoanDueDate, summarizePeriods } from './duesTracker';
import { topUpTermsQuery } from './loanTerms';
import { appendEntry, lockPartnerBalances } from './ledger';
import { PublicError } from './apiError';
import { resolveEnteredBy, reverseRecordEntries, toPublicLedgerError } from './ledger/deletes';
import { NON_RECOVERABLE, RecoveryError, money, requiredReason, recoveryAllocation, roundMoney } from './loanRecovery';
import type { AuditContext } from './audit/context';
import { setAuditContext } from './audit/withAudit';

export const RECOVERY_ACTIONS = ['mark', 'collect', 'settle', 'restore', 'reverse'] as const;

/** Audit action name for a recovery request body: 'loan.recovery.<action>', or 'loan.recovery' for an invalid action. */
export function recoveryAuditAction(action: unknown): string {
  return (RECOVERY_ACTIONS as readonly unknown[]).includes(action) ? `loan.recovery.${action}` : 'loan.recovery';
}

// Running balances in this app follow entry order, including backdated receipts. Receipts and their
// reversals are appended by lib/ledger, so no running balance ever needs a replay here.

export function collectionPreview(loan: any, asOf = new Date()) {
  const end = new Date(asOf);
  end.setDate(end.getDate() + 30);
  const accounts = computeLoanDuePeriods({ ...loan, status: 'Active' }, { start: new Date(0), end }, asOf);
  const dueAtMark = computeLoanDuePeriods({ ...loan, status: 'Active' }, { start: new Date(0), end: asOf }, asOf);
  return { ...summarizePeriods(accounts), duesAtMark: summarizePeriods(dueAtMark).totalOutstanding, periods: accounts };
}

/**
 * All state, audit, repayment and cash changes commit together. db is also injectable for integration tests.
 * context.audit (from auditContext in the route) attributes the transaction's row changes in the audit log;
 * it is required, because cash entries are written through lib/ledger, which refuses to run without it.
 */
export async function changeLoanRecovery(db: any, context: {
  ownerId: number; actorId: number; linkedPartnerId: number | null; entryPartnerName: string; audit: AuditContext;
}, loanId: number, body: any) {
  const { ownerId, actorId, linkedPartnerId, entryPartnerName, audit } = context;
  const reason = requiredReason(body.reason);
  if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(body.requestId)) {
    throw new RecoveryError('A valid request ID is required');
  }
  if (!(RECOVERY_ACTIONS as readonly unknown[]).includes(body.action)) throw new RecoveryError('Invalid recovery action');
  const requestSignature = JSON.stringify([body.action, reason, body.principal, body.interest, body.unpaidInterest, body.notes, body.paidDate, body.collectorId, body.repaymentId, body.confirmRestore, body.confirmSettlement]);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.$transaction(async (tx: any) => {
        await lockPartnerBalances(tx, ownerId);
        await setAuditContext(tx, audit);
        const loan = await tx.loan.findFirst({ where: { id: loanId, createdById: ownerId }, include: { repayments: true, borrower: true, topUps: topUpTermsQuery() } });
        if (!loan) throw new RecoveryError('Loan not found', 404);
        const previous = await tx.loanRecoveryEvent.findUnique({ where: { loanId_requestId: { loanId, requestId: body.requestId } } });
        if (previous) {
          if (previous.action !== body.action || previous.details.requestSignature !== requestSignature) throw new RecoveryError('Request ID already used for another action or amount', 409);
          return { loan, event: previous };
        }
        if (body.expectedUpdatedAt && new Date(body.expectedUpdatedAt).getTime() !== new Date(loan.updatedAt).getTime()) {
          throw new RecoveryError('This loan changed. Refresh the page before trying again.', 409);
        }
        let changes: any = {};
        let details: any = {};
        let receipt: any;

        if (body.action === 'mark') {
          if (!['Active', 'Defaulted'].includes(loan.status) || loan.remainingAmount <= 0) {
            throw new RecoveryError('Only an active or defaulted loan with outstanding principal can be marked', 409);
          }
          const interest = money(body.unpaidInterest, 'Unpaid interest to track');
          const preview = collectionPreview(loan);
          if (body.notes != null && (typeof body.notes !== 'string' || body.notes.length > 4000)) throw new RecoveryError('Notes must be at most 4000 characters');
          changes = {
            status: NON_RECOVERABLE, nonRecoverableAt: new Date(), nonRecoverableReason: reason,
            nonRecoverableNotes: body.notes?.trim() || null,
            recoveryPrincipalAtMark: roundMoney(loan.remainingAmount), recoveryDuesAtMark: preview.duesAtMark,
            recoveryInterestOutstanding: interest, recoveryAmount: 0, recoveryOutcome: 'Open',
            overdueAmount: 0, missedPayments: 0, nextPaymentDate: null,
          };
          details = { previousStatus: loan.status, principal: loan.remainingAmount, unpaidInstallmentDues: preview.duesAtMark, unpaidInterest: interest, notes: changes.nonRecoverableNotes };
        } else {
          if (loan.status !== NON_RECOVERABLE) throw new RecoveryError('This loan is not marked Non-Recoverable', 409);
          if (loan.recoveryOutcome === 'Settled') throw new RecoveryError('This recovery case is already settled', 409);

          if (body.action === 'restore') {
            if (loan.remainingAmount <= 0) throw new RecoveryError('A loan without outstanding principal cannot be restored', 409);
            const preview = collectionPreview(loan);
            if (body.confirmRestore !== true) throw new RecoveryError('Confirm the collection preview before restoring');
            const futurePeriods = computeLoanDuePeriods({ ...loan, status: 'Active' }, {
              start: new Date(0), end: getLoanDueDate(loan.disbursementDate, loan.repaymentType, loan.duration),
            });
            changes = {
              status: 'Active', recoveryOutcome: 'Restored', overdueAmount: preview.overdueAmount,
              missedPayments: preview.overduePeriods,
              nextPaymentDate: futurePeriods.find((p) => p.status !== 'overdue')?.dueDate ?? null,
            };
            // The original schedule resumes. Recoveries are credited against it by computeLoanDuePeriods.
            details = { principal: loan.remainingAmount, trackedUnpaidInterest: loan.recoveryInterestOutstanding, collectionPreview: preview };
          } else {
            if (body.action === 'reverse') {
              const original = loan.repayments.find((r: any) => r.id === Number(body.repaymentId) && r.paymentType === 'RECOVERY');
              if (!original || new Date(original.createdAt) < new Date(loan.nonRecoverableAt)) throw new RecoveryError('Receipt not found in this recovery case', 404);
              const reversed = await tx.loanRecoveryEvent.findFirst({ where: { loanId, action: 'reverse', details: { path: ['reversedRepaymentId'], equals: original.id } } });
              if (reversed) throw new RecoveryError('This receipt was already reversed', 409);
              changes = {
                remainingAmount: roundMoney(loan.remainingAmount + (original.principalComponent || 0)),
                recoveryInterestOutstanding: roundMoney(loan.recoveryInterestOutstanding + (original.interestComponent || 0)),
                recoveryAmount: roundMoney(loan.recoveryAmount - original.amount), recoveryOutcome: 'Open',
              };
              details = { reversedRepaymentId: original.id, transactionId: original.transactionId,
                amountReversed: original.amount, principalReversed: original.principalComponent, interestReversed: original.interestComponent,
                originalPaidDate: new Date(original.paidDate).toISOString(), originalNotes: original.notes };
              // The receipt's cash entry is not deleted (append-only ledger): it gets a reversal,
              // dated like the receipt, then the receipt itself goes.
              const enteredBy = linkedPartnerId
                ? (await tx.partner.findFirst({ where: { id: linkedPartnerId, createdById: ownerId }, select: { name: true } }))?.name
                : await resolveEnteredBy(tx, ownerId, entryPartnerName);
              const reversals = await reverseRecordEntries(tx, ownerId, {
                ids: [original.transactionId], label: `recovery receipt #${original.id}`,
              }, reason, { enteredBy });
              if (reversals.length) details.reversalTransactionId = reversals[0].id;
              await tx.repayment.delete({ where: { id: original.id } });
            } else {
              const principal = money(body.principal, 'Principal received');
              const interest = money(body.interest, 'Interest received');
              if (principal + interest > 0) {
                const allocation = recoveryAllocation({ principal, interest }, loan);
                const paidDate = new Date(`${body.paidDate}T00:00:00+05:30`);
                const businessDay = (date: Date) => date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
                if (typeof body.paidDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.paidDate) ||
                    isNaN(paidDate.getTime()) || businessDay(paidDate) !== body.paidDate ||
                    body.paidDate < businessDay(new Date(loan.nonRecoverableAt)) || body.paidDate > businessDay(new Date())) {
                  throw new RecoveryError('Payment date must be between the date marked and today');
                }
                const collectorId = Number(body.collectorId);
                if (!Number.isInteger(collectorId) || collectorId <= 0) throw new RecoveryError('Select a collector');
                if (linkedPartnerId && linkedPartnerId !== collectorId) throw new RecoveryError('Record recovery under your linked partner', 403);
                receipt = { ...allocation, collectorId, paidDate, paymentType: 'RECOVERY' };
                changes = {
                  remainingAmount: allocation.remainingAmount, recoveryInterestOutstanding: allocation.recoveryInterestOutstanding,
                  recoveryAmount: roundMoney(loan.recoveryAmount + allocation.amount), recoveryOutcome: allocation.recoveryOutcome,
                };
              } else if (body.action === 'collect') throw new RecoveryError('Enter an amount received');

              if (body.action === 'settle') {
                if (body.confirmSettlement !== true) throw new RecoveryError('Confirm the amounts waived before settling');
                details = {
                  principalWaived: roundMoney(changes.remainingAmount ?? loan.remainingAmount),
                  interestWaived: roundMoney(changes.recoveryInterestOutstanding ?? loan.recoveryInterestOutstanding),
                };
                changes = { ...changes, remainingAmount: 0, recoveryInterestOutstanding: 0, recoveryOutcome: 'Settled' };
              }
            }

            if (receipt) {
              const collector = await tx.partner.findFirst({ where: { id: receipt.collectorId, createdById: ownerId, ...(body.action !== 'reverse' ? { isActive: true } : {}) } });
              const entryPartner = await tx.partner.findFirst({ where: { createdById: ownerId, isActive: true, ...(linkedPartnerId ? { id: linkedPartnerId } : { name: entryPartnerName }) } });
              if (!collector || !entryPartner) throw new RecoveryError('Collector and data entry partner must belong to your business');
              // The cash entry (appended by lib/ledger with its running balances, linked to the loan),
              // then the receipt pointing at it.
              const transaction = await appendEntry(tx, ownerId, {
                type: 'LOAN_REPAYMENT', amount: receipt.amount, date: receipt.paidDate,
                note: `Offline recovery · Loan #${loanId} · ${loan.borrower.name}: ${reason}`,
                toPartnerId: collector.id, fromPartnerName: null, toPartnerName: null,
                actionPerformer: collector.name, enteredBy: entryPartner.name, loanId,
              });
              const repayment = await tx.repayment.create({
                data: {
                  loanId, amount: receipt.amount, paidDate: receipt.paidDate, period: 0, paymentType: receipt.paymentType,
                  principalComponent: receipt.principal, interestComponent: receipt.interest, notes: reason,
                  collected_by_id: collector.id, entered_by_id: entryPartner.id, createdById: ownerId,
                  transactionId: transaction.id,
                },
              });
              details = { ...details, repaymentId: repayment.id, transactionId: transaction.id, amountReceived: receipt.amount, principalReceived: receipt.principal, interestReceived: receipt.interest, collector: collector.name, paidDate: receipt.paidDate.toISOString() };
            }
            changes = { ...changes, nextPaymentDate: null, overdueAmount: 0, missedPayments: 0 };
          }
        }
        const updated = await tx.loan.update({ where: { id: loanId }, data: changes });
        const event = await tx.loanRecoveryEvent.create({ data: { loanId, actorId, action: body.action, reason, details: { ...details, requestSignature }, requestId: body.requestId } });
        return { loan: updated, event };
        // READ COMMITTED (the default), on purpose: the partner-balance lock serialises the ledger
        // writers and each statement after it sees the previous holder's commit. A SERIALIZABLE
        // snapshot would be taken at the lock statement, before the wait, and the receipt's running
        // balances would be built on a stale latest row.
      }, { timeout: 15000 });
    } catch (error: any) {
      // P2002: the same requestId committed by a concurrent request; the retry returns that event.
      if ((error.code === 'P2034' || error.code === 'P2002') && attempt < 2) continue;
      // The recovery route answers RecoveryError with its message; ledger refusals become one.
      const mapped = toPublicLedgerError(error);
      if (mapped instanceof PublicError) throw new RecoveryError(mapped.message, mapped.status);
      throw mapped;
    }
  }
}
