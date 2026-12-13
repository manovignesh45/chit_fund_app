'use client';

/**
 * The two ways to change a loan's amount (ledger plan, Phase 3; the ledger is append-only):
 *   - Add top-up (decision D3): more money given later, on its own date, paid by the active partner.
 *     The new monthly interest (monthly loans) is pre-filled at the same rate and the installment
 *     is worked out again for the periods still unpaid (lib/loanTopUp.ts); both stay editable.
 *   - Correct amount: the amount was typed wrong. The difference is posted as a correction on the
 *     disbursement date; a reason is required.
 * Both send the request themselves and call `onDone` with the updated loan figures.
 */
import * as React from 'react';
import { Loader2 } from 'lucide-react';

import { usePartner } from '@/app/contexts/PartnerContext';
import { loanWrites, type LoanRecord } from '@/lib/query/loans';
import {
  correctedInstallment,
  loanKind,
  planTopUp,
  round2,
  unpaidPeriods,
  type TopUpPlan,
} from '@/lib/loanTopUp';
import { toast } from '@/lib/toast';
import { formatMoney } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { CONFIRM_REASON_MAX, CONFIRM_REASON_MIN } from '@/components/kit/confirm-dialog';
import { DateInput } from '@/components/kit/date-input';
import { DateText } from '@/components/kit/date-text';
import { DescriptionList } from '@/components/kit/description-list';
import { errorMessage } from '@/components/kit/error-state';
import { FormField } from '@/components/kit/form-field';
import { Money } from '@/components/kit/money';
import { ResponsiveDialog } from '@/components/kit/responsive-dialog';
import { cn } from '@/lib/utils';

export interface LoanMoneyResult {
  amount: number;
  interestRate: number;
  installmentAmount: number;
}

interface DialogProps {
  loan: LoanRecord;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone?: (result: LoanMoneyResult) => void | Promise<void>;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

/** "+₹5,000" / "−₹7,000" (a real minus sign). */
const signedMoney = (n: number) => formatMoney(n, { decimals: Number.isInteger(n) ? 0 : 2, signed: true }).replace(/^-/, '\u2212');
const todayIso = () => new Date().toLocaleDateString('en-CA');
const toNumber = (value: string): number => (value.trim() === '' ? NaN : Number(value));
const periodWord = (loan: LoanRecord, n: number) => (loanKind(loan) === 'weekly' ? (n === 1 ? 'week' : 'weeks') : n === 1 ? 'month' : 'months');

function ReasonField({ id, value, onChange, disabled, label, placeholder }: { id: string; value: string; onChange: (v: string) => void; disabled?: boolean; label: string; placeholder: string }) {
  const length = value.trim().length;
  return (
    <FormField
      label={label}
      id={id}
      required
      nativeRequired={false}
      className="md:col-span-2"
      description={
        length < CONFIRM_REASON_MIN
          ? `At least ${CONFIRM_REASON_MIN} characters (${CONFIRM_REASON_MIN - length} more needed). Saved in the audit log.`
          : `${value.length}/${CONFIRM_REASON_MAX} characters. Saved in the audit log.`
      }
    >
      <Textarea rows={2} value={value} onChange={(e) => onChange(e.target.value)} maxLength={CONFIRM_REASON_MAX} placeholder={placeholder} disabled={disabled} />
    </FormField>
  );
}

function Failure({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
      {message}
    </p>
  );
}

function Footer({ formId, pending, label, disabled, onCancel }: { formId: string; pending: boolean; label: string; disabled?: boolean; onCancel: () => void }) {
  return (
    <>
      <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
        Cancel
      </Button>
      <Button type="submit" form={formId} disabled={pending || disabled} aria-busy={pending || undefined} className={cn(pending && 'cursor-wait')}>
        {pending ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
        {label}
      </Button>
    </>
  );
}

/** Before → after for the preview: "₹3,900 → ₹5,450". */
function Change({ from, to, decimals = 0 }: { from: number; to: number | null; decimals?: number }) {
  if (to === null || Math.abs(from - to) < 0.005) return <Money value={from} decimals={decimals} tone="plain" />;
  return (
    <span className="whitespace-nowrap">
      <Money value={from} decimals={decimals} tone="plain" className="text-muted-foreground" /> → <Money value={to} decimals={decimals} tone="plain" className="font-semibold" />
    </span>
  );
}

// ------------------------------------------------------------------------------ Add top-up

export function LoanTopUpDialog({ loan, open, onOpenChange, onDone, returnFocusRef }: DialogProps) {
  const { selectedPartner } = usePartner();
  const partnerName = selectedPartner?.name ?? '';
  const kind = loanKind(loan);
  const formId = `loan-topup-${loan.id}`;

  const [amount, setAmount] = React.useState('');
  const [date, setDate] = React.useState(todayIso);
  const [interest, setInterest] = React.useState<string | null>(null);
  const [installment, setInstallment] = React.useState<string | null>(null);
  const [note, setNote] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const [failure, setFailure] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setAmount('');
    setDate(todayIso());
    setInterest(null);
    setInstallment(null);
    setNote('');
    setFailure(null);
  }, [open]);

  const repayments = loan.repayments ?? [];
  const topUpAmount = toNumber(amount);
  const typedInterest = interest === null ? undefined : toNumber(interest);
  let plan: TopUpPlan | null = null;
  let planError: string | null = null;
  if (Number.isFinite(topUpAmount) && topUpAmount > 0) {
    try {
      plan = planTopUp({ loan, repayments, topUpAmount, interestRate: Number.isFinite(typedInterest) ? typedInterest : undefined, date: date || undefined });
    } catch (error) {
      planError = errorMessage(error) ?? null;
    }
  }
  // The periods the new installment covers: the unpaid ones due after the top-up date (an unpaid
  // period due on or before it keeps the current installment, lib/loanTerms).
  const unpaid = plan ? plan.unpaidPeriods : unpaidPeriods(loan, repayments);
  const keptPeriods = plan?.periodsBeforeTopUp ?? 0;
  const interestValue = interest ?? String(plan ? plan.suggestedInterestRate : loan.interestRate || 0);
  const installmentValue = installment ?? (plan ? String(plan.suggestedInstallment) : '');
  const newInstallment = installment !== null ? toNumber(installment) : plan?.suggestedInstallment ?? null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setFailure(null);
    if (!partnerName) return setFailure('Select the active partner first (top bar): the top-up is recorded as paid by them.');
    if (!(topUpAmount > 0)) return setFailure('Enter the top-up amount.');
    if (!date) return setFailure('Enter the date the money was given.');
    if (planError) return setFailure(planError);
    if (kind === 'monthly' && !(toNumber(interestValue) >= 0)) return setFailure('Enter the new monthly interest amount.');
    if (kind === 'monthly' && !Number.isInteger(toNumber(interestValue))) return setFailure('Enter the monthly interest in whole rupees.');
    if (!(toNumber(installmentValue) > 0)) return setFailure('Enter the new installment amount.');
    if (note.trim().length < CONFIRM_REASON_MIN) return setFailure(`Enter a reason or note (at least ${CONFIRM_REASON_MIN} characters).`);
    setPending(true);
    try {
      const result = await loanWrites.topUp(loan.id, {
        amount: round2(topUpAmount),
        date,
        ...(kind === 'monthly' ? { interestRate: round2(toNumber(interestValue)) } : {}),
        installmentAmount: round2(toNumber(installmentValue)),
        note: note.trim(),
      }, partnerName);
      toast.success('Top-up added', { description: `${loan.borrower?.name ?? `Loan #${loan.id}`} · paid by ${partnerName}` });
      onOpenChange(false);
      await onDone?.({ amount: result.loan.amount, interestRate: result.loan.interestRate, installmentAmount: result.loan.installmentAmount });
    } catch (error) {
      setFailure(errorMessage(error) ?? 'Could not add the top-up. Please try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => !pending && onOpenChange(next)}
      title="Add top-up"
      description="More money given on this loan later. Payments already made stay as they are; the installment is worked out again for the periods still unpaid."
      returnFocusRef={returnFocusRef}
      footer={<Footer formId={formId} pending={pending} label="Add top-up" disabled={unpaidPeriods(loan, repayments) <= 0} onCancel={() => onOpenChange(false)} />}
    >
      <form id={formId} onSubmit={submit} className="space-y-4 px-0.5 pb-1 md:max-h-[65vh] md:overflow-y-auto" noValidate>
        <p className="text-sm">
          <span className="text-muted-foreground">Paid by </span>
          <span className="font-medium">{partnerName || 'no partner selected'}</span>
          <span className="text-muted-foreground"> (the active partner)</span>
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <FormField label="Top-up amount (₹)" id={`${formId}-amount`} required nativeRequired={false}>
            <Input type="number" inputMode="decimal" min="1" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus disabled={pending} />
          </FormField>
          <FormField label="Date given" id={`${formId}-date`} required nativeRequired={false}>
            <DateInput value={date} name="topUpDate" onValueChange={setDate} />
          </FormField>
          {kind === 'monthly' ? (
            <FormField
              label="New monthly interest (₹)"
              id={`${formId}-interest`}
              description={plan ? `Same rate as now: ${formatMoney(loan.interestRate)} × ${formatMoney(plan.newAmount)} ÷ ${formatMoney(loan.amount)}, in whole rupees` : 'Pre-filled at the same rate once you enter the amount'}
            >
              <Input type="number" inputMode="decimal" min="0" step="1" value={interestValue} onChange={(e) => setInterest(e.target.value)} disabled={pending} />
            </FormField>
          ) : null}
          <FormField
            label={`New installment (₹)`}
            id={`${formId}-installment`}
            description={`For the ${unpaid} unpaid ${periodWord(loan, unpaid)} due after the top-up date${kind === 'reducing' ? ', first month (interest from the % on the remaining balance)' : ''}.${keptPeriods > 0 ? ` ${keptPeriods} unpaid ${periodWord(loan, keptPeriods)} due on or before it ${keptPeriods === 1 ? 'keeps' : 'keep'} the current installment.` : ''} Worked out for you; you can change it.`}
          >
            <Input type="number" inputMode="decimal" min="1" step="0.01" value={installmentValue} onChange={(e) => setInstallment(e.target.value)} disabled={pending} />
          </FormField>
          <ReasonField id={`${formId}-note`} label="Reason / note" placeholder="For example: borrower needed more for the shop" value={note} onChange={setNote} disabled={pending} />
        </div>

        <div className="rounded-lg border bg-muted/40 p-3">
          <DescriptionList
            layout="inline"
            items={[
              { label: 'Loan amount', value: <Change from={loan.amount} to={plan?.newAmount ?? null} />, numeric: true },
              { label: 'Remaining balance', value: <Change from={loan.remainingAmount} to={plan?.newRemaining ?? null} decimals={2} />, numeric: true },
              ...(kind === 'monthly'
                ? [{ label: 'Monthly interest', value: <Change from={loan.interestRate} to={plan ? toNumber(interestValue) : null} decimals={2} />, numeric: true }]
                : kind === 'reducing'
                  ? [{ label: 'Interest rate', value: `${loan.interestPercentage ?? 0}% a year`, numeric: true }]
                  : []),
              { label: 'Installment', value: <Change from={loan.installmentAmount} to={plan ? newInstallment : null} decimals={2} />, numeric: true },
              { label: 'Unpaid periods', value: `${unpaid} ${periodWord(loan, unpaid)}`, numeric: true },
            ]}
          />
        </div>
        {unpaidPeriods(loan, repayments) <= 0 ? <Failure message="Every period of this loan is already paid, so there is nothing left to spread a top-up over. Record the extra money as a new loan." /> : null}
        <Failure message={failure ?? planError} />
      </form>
    </ResponsiveDialog>
  );
}

// ------------------------------------------------------------------------------ Correct amount

export function LoanCorrectAmountDialog({ loan, open, onOpenChange, onDone, returnFocusRef }: DialogProps) {
  const formId = `loan-correct-${loan.id}`;
  const [amount, setAmount] = React.useState('');
  const [installment, setInstallment] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const [failure, setFailure] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setAmount(String(loan.amount ?? ''));
    setInstallment(null);
    setReason('');
    setFailure(null);
  }, [open, loan.amount]);

  const repayments = loan.repayments ?? [];
  const hasTopUps = (loan.topUps ?? []).length > 0;
  const newAmount = toNumber(amount);
  const valid = Number.isFinite(newAmount) && newAmount > 0;
  const delta = valid ? round2(newAmount - loan.amount) : 0;
  const suggested = valid ? correctedInstallment(loan, newAmount, repayments, hasTopUps) : null;
  const installmentValue = installment ?? (suggested !== null ? String(suggested) : '');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setFailure(null);
    if (!valid) return setFailure('Enter the correct loan amount.');
    if (delta === 0) return setFailure('The amount is the same as now.');
    if (!(toNumber(installmentValue) > 0)) return setFailure('Enter the installment amount.');
    if (reason.trim().length < CONFIRM_REASON_MIN) return setFailure(`Enter a reason (at least ${CONFIRM_REASON_MIN} characters).`);
    setPending(true);
    try {
      const result = await loanWrites.update(loan.id, { id: loan.id, amount: round2(newAmount), installmentAmount: round2(toNumber(installmentValue)) }, reason.trim());
      // The correction brings the ledger to the new amount: when the ledger had drifted from the
      // loan (an edit made before corrections were posted), what is posted differs from the change.
      const posted = round2((result?.ledgerEntries ?? []).filter((e) => e.type === 'LOAN_DISBURSEMENT' && e.entryKind === 'ADJUSTMENT').reduce((sum, e) => sum + e.amount, 0));
      toast.success('Loan amount corrected', {
        description: posted === delta
          ? `${loan.borrower?.name ?? `Loan #${loan.id}`} · ${signedMoney(delta)}`
          : `${loan.borrower?.name ?? `Loan #${loan.id}`} · the ledger now holds ${formatMoney(newAmount)} (${posted === 0 ? 'it already did; nothing posted' : `${signedMoney(posted)} posted`})`,
      });
      onOpenChange(false);
      await onDone?.({ amount: round2(newAmount), interestRate: loan.interestRate, installmentAmount: round2(toNumber(installmentValue)) });
    } catch (error) {
      setFailure(errorMessage(error) ?? 'Could not correct the amount. Please try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => !pending && onOpenChange(next)}
      title="Correct amount"
      description="Use this when the loan amount was typed wrong. The difference is recorded as a correction on the disbursement date. Money given later is a top-up instead."
      returnFocusRef={returnFocusRef}
      footer={<Footer formId={formId} pending={pending} label="Correct amount" onCancel={() => onOpenChange(false)} />}
    >
      <form id={formId} onSubmit={submit} className="space-y-4 px-0.5 pb-1 md:max-h-[65vh] md:overflow-y-auto" noValidate>
        <div className="grid gap-4 md:grid-cols-2">
          <FormField label="Correct loan amount (₹)" id={`${formId}-amount`} required nativeRequired={false} description={<>Now <Money value={loan.amount} tone="plain" /></>}>
            <Input type="number" inputMode="decimal" min="1" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus disabled={pending} />
          </FormField>
          <FormField label="Installment (₹)" id={`${formId}-installment`} description="Worked out again for the unpaid periods; you can change it.">
            <Input type="number" inputMode="decimal" min="1" step="0.01" value={installmentValue} onChange={(e) => setInstallment(e.target.value)} disabled={pending} />
          </FormField>
          <ReasonField id={`${formId}-reason`} label="Reason for the correction" placeholder="For example: typed 20,000 instead of 25,000" value={reason} onChange={setReason} disabled={pending} />
        </div>
        <div className="rounded-lg border bg-muted/40 p-3">
          <DescriptionList
            layout="inline"
            items={[
              { label: 'Correction', value: valid && delta !== 0 ? <span className="tabular-nums whitespace-nowrap font-semibold">{signedMoney(delta)}</span> : '—', numeric: true },
              { label: 'Dated', value: <DateText value={loan.disbursementDate} /> },
              { label: 'Installment', value: <Change from={loan.installmentAmount} to={valid ? toNumber(installmentValue) : null} decimals={2} />, numeric: true },
            ]}
          />
        </div>
        <Failure message={failure} />
      </form>
    </ResponsiveDialog>
  );
}
