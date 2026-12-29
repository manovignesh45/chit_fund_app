'use client';

import * as React from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/kit/error-state';
import { Money } from '@/components/kit/money';
import { useChitCommission } from '@/lib/query/dashboard';

/** All-time chit figures: commission earned and expected, collections and payouts. */
export default function ChitFundTotalsCard() {
  // The summary does not depend on the months asked for: this is the commission card's default request.
  const query = useChitCommission(6);
  const summary = query.data?.summary;
  return (
    <section className="rounded-xl border bg-card p-4 text-card-foreground shadow-sm sm:p-6">
      <h3 className="mb-4 text-base font-semibold text-foreground">Chit Fund Totals</h3>
      {!summary ? (
        query.error ? (
          <ErrorState compact title="Unable to load chit fund totals" error={query.error} onRetry={() => void query.mutate()} />
        ) : (
          <div className="space-y-3">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </div>
        )
      ) : (
        <>
          <dl className="space-y-2 text-sm">
            {(
              [
                ['Payout commission', <Money key="a" value={summary.commission} tone="plain" />],
                ['Expected remaining commission', summary.expectedRemainingCommission === null ? 'Unavailable' : <Money key="b" value={summary.expectedRemainingCommission} tone="plain" />],
                ['Member collections received', <Money key="c" value={summary.collections} tone="plain" />],
                ['Payouts completed', <Money key="d" value={summary.payouts} tone="plain" />],
                ['Collections less payouts', <Money key="e" value={summary.collectionPayoutBalance} tone="auto" />],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="font-medium text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-4 text-xs text-muted-foreground">
            Remaining commission is projected from recorded fixed schedules, assuming one payout per member not yet paid out.
            Collections less payouts is a cash movement balance, not additional profit or cash available for loans.
          </p>
        </>
      )}
    </section>
  );
}
