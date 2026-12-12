'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { toast } from '@/lib/toast';

import { EMPTY_LOAN_FORM, LoanForm, type LoanFormValues } from '@/app/components/loans/LoanForm';
import { LoanCorrectAmountDialog, LoanTopUpDialog, type LoanMoneyResult } from '@/app/components/loans/LoanMoneyDialogs';
import { invalidateLoans, loanWrites, useLoan, type LoanRecord } from '@/lib/query/loans';
import { useBreadcrumbLabel } from '@/components/kit/app-shell/breadcrumb-labels';
import { ErrorState, errorMessage } from '@/components/kit/error-state';
import { PageContainer, PageSkeleton } from '@/components/kit/page-container';
import { PageHeader } from '@/components/kit/page-header';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/kit/confirm-dialog';

/** Form values from the loan, as the edit page always prefilled them (dates as UTC YYYY-MM-DD). */
function valuesFromLoan(loan: LoanRecord): LoanFormValues {
  const dateForInput = (value: string | null | undefined) => (value ? new Date(value).toISOString().split('T')[0] : '');
  return {
    ...EMPTY_LOAN_FORM,
    borrowerName: loan.borrower?.name || '',
    contact: loan.borrower?.contact || '',
    loanType: loan.loanType || 'Monthly',
    amount: loan.amount?.toString() || '',
    interestRate: loan.interestRate?.toString() || '',
    documentCharge: (loan.documentCharge || 0).toString(),
    installmentAmount: (loan.installmentAmount || 0).toString(),
    duration: loan.duration?.toString() || '',
    purpose: loan.purpose || '',
    disbursementDate: dateForInput(loan.disbursementDate),
    status: loan.status || 'Active',
  };
}

/**
 * The request body the edit page has always sent, without `amount`: the amount changes only
 * through Add top-up or Correct amount (the ledger is append-only).
 */
function updateBody(id: number, v: LoanFormValues) {
  return {
    id,
    borrowerName: v.borrowerName,
    contact: v.contact,
    loanType: v.loanType,
    interestRate: v.interestRate,
    documentCharge: v.documentCharge,
    installmentAmount: v.installmentAmount,
    duration: v.duration,
    purpose: v.purpose,
    disbursementDate: new Date(v.disbursementDate).toISOString(),
    status: v.status,
    repaymentType: v.loanType,
  };
}

export default function EditLoanPage() {
  const params = useParams<{ id: string }>();
  const id = parseInt(params.id, 10) || 0;
  const router = useRouter();
  const { data: loan, error, mutate } = useLoan(id || null);
  useBreadcrumbLabel(id ? `/loans/${id}` : null, loan?.borrower?.name);

  // Prefill once: background revalidation must not overwrite what the user is typing.
  const [initialValues, setInitialValues] = React.useState<LoanFormValues | null>(null);
  React.useEffect(() => {
    if (loan && !initialValues) setInitialValues(valuesFromLoan(loan));
  }, [loan, initialValues]);

  // Money dialogs (amount) and the reason asked on save when the document charge or the
  // disbursement date changed (they post ledger corrections; decision D4).
  const [topUpOpen, setTopUpOpen] = React.useState(false);
  const [correctOpen, setCorrectOpen] = React.useState(false);
  const [syncValues, setSyncValues] = React.useState<Partial<LoanFormValues> | null>(null);
  const [reasonAsk, setReasonAsk] = React.useState<{ fields: string; resolve: (reason: string | null) => void } | null>(null);
  const reasonGiven = React.useRef(false);

  const afterMoneyChange = async (result: LoanMoneyResult) => {
    const next = { amount: String(result.amount), interestRate: String(result.interestRate), installmentAmount: String(result.installmentAmount) };
    setSyncValues(next);
    setInitialValues((prev) => (prev ? { ...prev, ...next } : prev));
    void invalidateLoans(loan?.borrowerId);
    await mutate();
  };

  const askReason = (fields: string) =>
    new Promise<string | null>((resolve) => {
      reasonGiven.current = false;
      setReasonAsk({ fields, resolve });
    });

  const submit = async (values: LoanFormValues) => {
    const before = initialValues ?? values;
    const changed = [
      (parseFloat(values.documentCharge || '0') || 0) !== (parseFloat(before.documentCharge || '0') || 0) && 'the document charge',
      values.disbursementDate !== before.disbursementDate && 'the disbursement date',
    ].filter(Boolean) as string[];
    let reason: string | undefined;
    if (changed.length) {
      const given = await askReason(changed.join(' and '));
      // Cancelled: keep the form open as it is (the form re-enables on a throw).
      if (!given) throw new Error('cancelled');
      reason = given;
    }
    try {
      await loanWrites.update(id, updateBody(id, values), reason);
      void invalidateLoans(loan?.borrowerId);
      toast.success('Loan updated');
      router.push(`/loans/${id}`);
    } catch (err) {
      toast.error('Failed to update loan', { description: `${errorMessage(err) ?? 'An unknown error occurred'}. Please try again.` });
      throw err;
    }
  };

  return (
    <PageContainer>
      <PageHeader
        title="Edit loan"
        description={loan?.borrower?.name}
        actions={
          <Button variant="ghost" asChild>
            <Link href={`/loans/${id}`}>Cancel</Link>
          </Button>
        }
      />
      {initialValues && loan ? (
        <>
          <LoanForm
            mode="edit"
            initialValues={initialValues}
            onSubmit={submit}
            cancelHref={`/loans/${id}`}
            syncValues={syncValues}
            amountActions={
              <>
                {loan.status === 'Active' && !loan.nonRecoverableAt ? (
                  <Button type="button" variant="outline" size="sm" onClick={() => setTopUpOpen(true)}>
                    Add top-up
                  </Button>
                ) : null}
                <Button type="button" variant="outline" size="sm" onClick={() => setCorrectOpen(true)}>
                  Correct amount
                </Button>
              </>
            }
          />
          <LoanTopUpDialog loan={loan} open={topUpOpen} onOpenChange={setTopUpOpen} onDone={afterMoneyChange} />
          <LoanCorrectAmountDialog loan={loan} open={correctOpen} onOpenChange={setCorrectOpen} onDone={afterMoneyChange} />
          <ConfirmDialog
            open={!!reasonAsk}
            onOpenChange={(next) => {
              if (!next && reasonAsk) {
                if (!reasonGiven.current) reasonAsk.resolve(null);
                setReasonAsk(null);
              }
            }}
            tone="default"
            title={`Why are you changing ${reasonAsk?.fields ?? 'this'}?`}
            description="This changes the loan's ledger entries: the old entries stay and a correction is posted, so the reason is kept in the audit log."
            confirmLabel="Save changes"
            requireReason
            reasonLabel="Reason for the change"
            reasonPlaceholder="For example: the charge was 800, typed 500"
            onConfirm={(reason) => {
              reasonGiven.current = true;
              reasonAsk?.resolve(reason ?? '');
            }}
          />
        </>
      ) : error ? (
        <ErrorState title="Failed to load loan data" error={error} onRetry={() => void mutate()} />
      ) : (
        <PageSkeleton rows={8} />
      )}
    </PageContainer>
  );
}
