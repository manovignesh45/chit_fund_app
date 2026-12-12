import type { Prisma } from '@prisma/client';

/**
 * Serialise balance-changing ledger writes per data owner, so two concurrent entries cannot both
 * read the same "current balance" and store overlapping running balances.
 *
 * Transaction-scoped Postgres advisory lock (released at commit / rollback). Re-entrant within the
 * same transaction, so a helper may take it again after its caller did. Call it inside an
 * interactive transaction, before reading the balances the new entry is based on.
 */
export async function lockPartnerBalances(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, userId: number): Promise<void> {
  // Prisma binds JS integers as bigint; the two-key lock requires two int4 values.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('partner-balance'), ${userId}::integer)`;
}
