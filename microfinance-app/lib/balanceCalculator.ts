const prisma = require('./prisma').default;

/** Prisma client or interactive-transaction client; lets callers read balances inside their transaction. */
type DbClient = { transaction: { findFirst: Function; findMany: Function } };

export interface BalanceCalculation {
  partnerBalance: number;
  totalBalance: number;
}

/**
 * Calculate the balance impact of a transaction for a specific partner
 * @param transaction Transaction details
 * @param affectedPartnerId The partner ID whose balance we're calculating
 * @param currentPartnerBalance Current balance for the affected partner
 * @param currentTotalBalance Current total balance across all partners
 * @returns Updated balance values
 */
export function calculateTransactionBalance(
  transaction: {
    type: string;
    amount: number;
    from_partner_id?: number | null;
    to_partner_id?: number | null;
  },
  affectedPartnerId: number | null,
  currentPartnerBalance: number = 0,
  currentTotalBalance: number = 0
): BalanceCalculation {
  let partnerBalanceChange = 0;
  let totalBalanceChange = 0;

  switch (transaction.type) {
    case 'collection':
      // Money collected (inflow) - increases both partner and total balance
      // Only affects the collecting partner (to_partner_id)
      if (affectedPartnerId === transaction.to_partner_id) {
        partnerBalanceChange = transaction.amount;
      }
      totalBalanceChange = transaction.amount;
      break;

    case 'expense':
      // Money spent (outflow) - decreases both partner and total balance
      // Only affects the spending partner (from_partner_id)
      if (affectedPartnerId === transaction.from_partner_id) {
        partnerBalanceChange = -transaction.amount;
      }
      totalBalanceChange = -transaction.amount;
      break;

    case 'transfer':
    case 'PARTNER_TO_PARTNER':
      // Partner-to-partner transfer - affects individual partner balances but not total
      if (affectedPartnerId === transaction.to_partner_id) {
        partnerBalanceChange = transaction.amount; // Receiving partner gets positive
      } else if (affectedPartnerId === transaction.from_partner_id) {
        partnerBalanceChange = -transaction.amount; // Sending partner gets negative
      }
      totalBalanceChange = 0; // Total balance remains unchanged for transfers
      break;

    case 'balance_adjustment':
      // Manual balance adjustment
      // Only affects the target partner (to_partner_id)
      if (affectedPartnerId === transaction.to_partner_id) {
        partnerBalanceChange = transaction.amount;
      }
      totalBalanceChange = transaction.amount;
      break;

    case 'LOAN_DISBURSEMENT':
    case 'loan_given':
      // Loan disbursement - money going out
      // Affects the disbursing partner (from_partner_id)
      if (affectedPartnerId === transaction.from_partner_id) {
        partnerBalanceChange = -transaction.amount;
      }
      totalBalanceChange = -transaction.amount;
      break;

    case 'LOAN_REPAYMENT':
    case 'loan_repaid':
      // Loan repayment - money coming in
      // Affects the collecting partner (to_partner_id)
      if (affectedPartnerId === transaction.to_partner_id) {
        partnerBalanceChange = transaction.amount;
      }
      totalBalanceChange = transaction.amount;
      break;

    case 'CHIT_CONTRIBUTION':
      // Chit fund contribution - money coming in
      // Affects the collecting partner (to_partner_id)
      if (affectedPartnerId === transaction.to_partner_id) {
        partnerBalanceChange = transaction.amount;
      }
      totalBalanceChange = transaction.amount;
      break;

    case 'AUCTION_PAYOUT':
      // Auction payout - money going out
      // Affects the disbursing partner (from_partner_id)
      if (affectedPartnerId === transaction.from_partner_id) {
        partnerBalanceChange = -transaction.amount;
      }
      totalBalanceChange = -transaction.amount;
      break;

    case 'RECORD_AMOUNT':
      // Record amount - can be either credit (to_partner) or debit (from_partner)
      if (affectedPartnerId === transaction.to_partner_id) {
        // Money coming in to to_partner (credit)
        partnerBalanceChange = transaction.amount;
        totalBalanceChange = transaction.amount;
      } else if (affectedPartnerId === transaction.from_partner_id) {
        // Money going out from from_partner (debit)
        partnerBalanceChange = -transaction.amount;
        totalBalanceChange = -transaction.amount;
      }
      break;

    case 'DOCUMENT_CHARGE':
      // Document charge - income from loan processing fees
      // Affects the collecting partner (to_partner_id)
      if (affectedPartnerId === transaction.to_partner_id) {
        partnerBalanceChange = transaction.amount;
      }
      totalBalanceChange = transaction.amount;
      break;

    default:
      // For unknown transaction types, treat as neutral
      partnerBalanceChange = 0;
      totalBalanceChange = 0;
      break;
  }

  return {
    partnerBalance: currentPartnerBalance + partnerBalanceChange,
    totalBalance: currentTotalBalance + totalBalanceChange
  };
}

/**
 * Get the current balance for a specific partner
 */
export async function getCurrentPartnerBalance(
  partnerId: number | null,
  userId: number,
  beforeDate?: Date,
  db: DbClient = prisma
): Promise<number> {
  if (!partnerId) return 0;

  const whereClause: any = {
    createdById: userId,
    OR: [
      { from_partner_id: partnerId },
      { to_partner_id: partnerId }
    ]
  };

  if (beforeDate) {
    whereClause.date = { lt: beforeDate };
  }

  // Get the most recent transaction that affected this partner
  // We need to look at the transaction that stored this partner's balance
  const lastTransaction = await db.transaction.findFirst({
    where: {
      ...whereClause,
      OR: [
        // For PARTNER_TO_PARTNER transactions, find where this partner is the primary affected party
        { 
          AND: [
            { from_partner_id: partnerId },
            { to_partner_id: null }, // Debit transaction for this partner
            { partnerBalance: { not: null } }
          ]
        },
        { 
          AND: [
            { to_partner_id: partnerId },
            { from_partner_id: null }, // Credit transaction for this partner
            { partnerBalance: { not: null } }
          ]
        },
        // For other transaction types, find where this partner was involved and balance was stored
        { 
          AND: [
            { 
              OR: [
                { from_partner_id: partnerId },
                { to_partner_id: partnerId }
              ]
            },
            { partnerBalance: { not: null } },
            { type: { not: 'PARTNER_TO_PARTNER' } } // Exclude PARTNER_TO_PARTNER since we handle them above
          ]
        }
      ]
    },
    orderBy: [
      { createdAt: 'desc' }
    ],
    select: { 
      partnerBalance: true, 
      type: true, 
      amount: true, 
      from_partner_id: true, 
      to_partner_id: true 
    }
  });

  // If we found a transaction with stored balance, return it
  if (lastTransaction?.partnerBalance !== null && lastTransaction?.partnerBalance !== undefined) {
    return lastTransaction.partnerBalance;
  }

  // Fallback: calculate balance from scratch by going through all transactions
  console.log(`No stored balance found for partner ${partnerId}, calculating from scratch`);
  
  // Get all transactions involving this partner, ordered chronologically
  const allTransactions = await db.transaction.findMany({
    where: {
      createdById: userId,
      OR: [
        { from_partner_id: partnerId },
        { to_partner_id: partnerId }
      ],
      ...(beforeDate ? { date: { lt: beforeDate } } : {})
    },
    orderBy: [
      { date: 'asc' },
      { createdAt: 'asc' }
    ],
    select: {
      type: true,
      amount: true,
      from_partner_id: true,
      to_partner_id: true
    }
  });

  let balance = 0;
  for (const transaction of allTransactions) {
    const balanceChange = calculateTransactionBalance(
      {
        type: transaction.type,
        amount: transaction.amount,
        from_partner_id: transaction.from_partner_id,
        to_partner_id: transaction.to_partner_id
      },
      partnerId,
      balance,
      0 // We don't need total balance for this calculation
    );
    balance = balanceChange.partnerBalance;
  }

  return balance;
}

/**
 * Get the current total balance across all partners
 */
export async function getCurrentTotalBalance(
  userId: number,
  beforeDate?: Date,
  db: DbClient = prisma
): Promise<number> {
  const whereClause: any = {
    createdById: userId
  };

  if (beforeDate) {
    whereClause.date = { lt: beforeDate };
  }

  const lastTransaction = await db.transaction.findFirst({
    where: whereClause,
    orderBy: [
      { createdAt: 'desc' }
    ],
    select: { totalBalance: true }
  });

  return lastTransaction?.totalBalance || 0;
}

/**
 * How much one transaction moves the total (all-partner) balance.
 * Mirrors app/api/recalculate-balances, which is what the stored running totals come from.
 */
export function getTotalBalanceChange(transaction: {
  type: string;
  amount: number;
  from_partner_id?: number | null;
  to_partner_id?: number | null;
}): number {
  switch (transaction.type) {
    case 'collection':
    case 'CHIT_CONTRIBUTION':
    case 'LOAN_REPAYMENT':
    case 'loan_repaid':
    case 'DOCUMENT_CHARGE':
    case 'balance_adjustment':
      return transaction.amount;
    case 'expense':
    case 'LOAN_DISBURSEMENT':
    case 'loan_given':
    case 'AUCTION_PAYOUT':
      return -transaction.amount;
    case 'RECORD_AMOUNT':
      if (transaction.to_partner_id) return transaction.amount;
      if (transaction.from_partner_id) return -transaction.amount;
      return 0;
    default:
      // transfers between partners and unknown types leave the total unchanged
      return 0;
  }
}

/**
 * Total balance of every transaction dated before `beforeDate` — i.e. the real
 * closing balance at that moment.
 *
 * Not the same as getCurrentTotalBalance(userId, beforeDate): stored running
 * totals follow entry (createdAt) order, so a back-dated entry carries the
 * balance of everything recorded before it, including later-dated money.
 */
export async function getTotalBalanceAsOf(
  userId: number,
  beforeDate: Date,
  db: DbClient = prisma
): Promise<number> {
  const transactions = await db.transaction.findMany({
    where: { createdById: userId, date: { lt: beforeDate } },
    select: { type: true, amount: true, from_partner_id: true, to_partner_id: true },
  });
  return transactions.reduce(
    (sum: number, t: Parameters<typeof getTotalBalanceChange>[0]) => sum + getTotalBalanceChange(t),
    0
  );
}

/**
 * How one entry moves the running balances, by the same rules as app/api/recalculate-balances
 * (the reference the stored running balances come from): the change to the total, and the change
 * per partner.
 */
function replayEffects(transaction: {
  type: string;
  amount: number;
  from_partner_id: number | null;
  to_partner_id: number | null;
}): { total: number; partners: Map<number, number> } {
  const partners = new Map<number, number>();
  const { amount, from_partner_id: from, to_partner_id: to } = transaction;
  switch (transaction.type) {
    case 'collection':
    case 'CHIT_CONTRIBUTION':
    case 'LOAN_REPAYMENT':
    case 'DOCUMENT_CHARGE':
    case 'balance_adjustment':
      if (to) partners.set(to, amount);
      return { total: amount, partners };
    case 'expense':
    case 'LOAN_DISBURSEMENT':
    case 'AUCTION_PAYOUT':
      if (from) partners.set(from, -amount);
      return { total: -amount, partners };
    case 'transfer':
    case 'PARTNER_TO_PARTNER':
      if (from) partners.set(from, -amount);
      if (to) partners.set(to, amount);
      return { total: 0, partners };
    case 'RECORD_AMOUNT':
      if (to) {
        partners.set(to, amount);
        return { total: amount, partners };
      }
      if (from) {
        partners.set(from, -amount);
        return { total: -amount, partners };
      }
      return { total: 0, partners };
    default:
      return { total: 0, partners };
  }
}

/**
 * Entry-order full replay of the stored running balances (a repair and test tool).
 *
 * The app no longer deletes ledger entries (deletes post reversals through lib/ledger, which append
 * with correct running balances), so no app flow calls this any more; tests use it to prove that
 * stored balances equal a full replay (no drift). The name is historical.
 *
 * Replays the user's whole ledger in entry order (createdAt, then id) by the same rules as
 * app/api/recalculate-balances and rewrites only the rows whose stored partnerBalance or
 * totalBalance differ, so the result always equals a full recalculation. The previous version
 * replayed only the entries dated after the deleted one, in date order, starting from partner
 * balances that left out earlier entries of the same day, and it ignored DOCUMENT_CHARGE, so the
 * stored balances drifted (e.g. deleting one of two loans given on the same day).
 * The date and id parameters are ignored; they stay for older callers.
 */
export async function recalculateBalancesAfterDeletion(
  userId: number,
  _deletedTransactionDate?: Date,
  _deletedTransactionId?: number
): Promise<void> {
  const transactions = await prisma.transaction.findMany({
    where: { createdById: userId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, type: true, amount: true, from_partner_id: true, to_partner_id: true, partnerBalance: true, totalBalance: true },
  });

  let runningTotal = 0;
  const partnerBalances = new Map<number, number>();
  for (const transaction of transactions) {
    const effect = replayEffects(transaction);
    runningTotal += effect.total;
    for (const [partnerId, change] of effect.partners) {
      partnerBalances.set(partnerId, (partnerBalances.get(partnerId) || 0) + change);
    }
    // The stored partner balance is the one of to_partner_id, else from_partner_id.
    const primaryPartnerId = transaction.to_partner_id || transaction.from_partner_id;
    const partnerBalance = primaryPartnerId ? (partnerBalances.get(primaryPartnerId) || 0) : 0;
    if (transaction.partnerBalance === partnerBalance && transaction.totalBalance === runningTotal) continue;
    await prisma.transaction.update({
      where: { id: transaction.id },
      data: {
        partnerBalance: partnerBalance,
        totalBalance: runningTotal
      }
    });
  }
}

/**
 * Recalculate balances for all transactions of a user
 * This should be used when migrating existing data or fixing balance inconsistencies
 */
export async function recalculateAllBalances(userId: number): Promise<void> {
  // Get all transactions ordered by date and creation time
  const transactions = await prisma.transaction.findMany({
    where: { createdById: userId },
    orderBy: [
      { date: 'asc' },
      { createdAt: 'asc' }
    ],
    include: {
      fromPartner: true,
      toPartner: true
    }
  });

  let totalBalance = 0;
  const partnerBalances = new Map<number, number>();

  for (const transaction of transactions) {
    // Calculate balance changes based on transaction type
    let totalBalanceChange = 0;
    const affectedPartners = new Map(); // partnerId -> balanceChange
    
    switch (transaction.type) {
      case 'collection':
      case 'CHIT_CONTRIBUTION':
      case 'LOAN_REPAYMENT':
      case 'DOCUMENT_CHARGE':
        // Money coming in - increases total and receiving partner's balance
        totalBalanceChange = transaction.amount;
        if (transaction.to_partner_id) {
          affectedPartners.set(transaction.to_partner_id, transaction.amount);
        }
        break;

      case 'expense':
      case 'LOAN_DISBURSEMENT':
      case 'AUCTION_PAYOUT':
        // Money going out - decreases total and sending partner's balance
        totalBalanceChange = -transaction.amount;
        if (transaction.from_partner_id) {
          affectedPartners.set(transaction.from_partner_id, -transaction.amount);
        }
        break;

      case 'transfer':
      case 'PARTNER_TO_PARTNER':
        // Internal transfer - no change to total, but affects both partners
        totalBalanceChange = 0;
        if (transaction.from_partner_id) {
          affectedPartners.set(transaction.from_partner_id, -transaction.amount);
        }
        if (transaction.to_partner_id) {
          affectedPartners.set(transaction.to_partner_id, transaction.amount);
        }
        break;

      case 'balance_adjustment':
        // Manual adjustment - affects total and target partner
        totalBalanceChange = transaction.amount;
        if (transaction.to_partner_id) {
          affectedPartners.set(transaction.to_partner_id, transaction.amount);
        }
        break;

      case 'RECORD_AMOUNT':
        // Record amount - can be either credit (to_partner) or debit (from_partner)
        if (transaction.to_partner_id) {
          // Money coming in to to_partner (credit)
          totalBalanceChange = transaction.amount;
          affectedPartners.set(transaction.to_partner_id, transaction.amount);
        } else if (transaction.from_partner_id) {
          // Money going out from from_partner (debit)
          totalBalanceChange = -transaction.amount;
          affectedPartners.set(transaction.from_partner_id, -transaction.amount);
        }
        break;
    }

    // Update total balance
    totalBalance += totalBalanceChange;

    // Update partner balances
    for (const [partnerId, balanceChange] of affectedPartners) {
      const currentBalance = partnerBalances.get(partnerId) || 0;
      partnerBalances.set(partnerId, currentBalance + balanceChange);
    }

    // Determine which partner balance to store in the transaction record
    const primaryPartnerId = transaction.to_partner_id || transaction.from_partner_id;
    const transactionPartnerBalance = primaryPartnerId ? (partnerBalances.get(primaryPartnerId) || 0) : 0;

    // Update the transaction record
    await prisma.transaction.update({
      where: { id: transaction.id },
      data: {
        partnerBalance: transactionPartnerBalance,
        totalBalance: totalBalance
      }
    });
  }

  console.log(`Recalculated balances for ${transactions.length} transactions for user ${userId}`);
}

/**
 * Calculate partner balance using the same logic as Partner Management page
 */
async function calculatePartnerBalanceForSummary(partnerId: number, userId: number): Promise<number> {
  try {
    // 1. Calculate the total amount of money received by the partner.
    // This includes loan repayments, chit contributions, and incoming transfers.
    const moneyIn = await prisma.transaction.aggregate({
      _sum: {
        amount: true,
      },
      where: {
        createdById: userId,
        to_partner_id: partnerId,
      },
    });

    // 2. Calculate the total amount of money sent out by the partner.
    // This includes loan disbursements, auction payouts, and outgoing transfers.
    const moneyOut = await prisma.transaction.aggregate({
      _sum: {
        amount: true,
      },
      where: {
        createdById: userId,
        from_partner_id: partnerId,
      },
    });

    const totalIn = moneyIn._sum.amount || 0;
    const totalOut = moneyOut._sum.amount || 0;

    // 3. The final balance is the difference.
    const balance = totalIn - totalOut;

    return balance;
  } catch (error) {
    console.error(`Error calculating balance for partner ${partnerId}:`, error);
    // Return 0 in case of an error to prevent breaking the UI.
    return 0;
  }
}

/**
 * Get balance summary for all partners using the same logic as Partner Management page
 */
export async function getBalanceSummary(userId: number): Promise<{
  totalBalance: number;
  partnerBalances: Array<{ partnerId: number; partnerName: string; balance: number }>;
}> {
  const partners = await prisma.partner.findMany({
    where: { createdById: userId },
    select: { id: true, name: true }
  });

  // Calculate balances for each partner using the same logic as Partner Management page
  const partnerBalances = await Promise.all(
    partners.map(async (partner) => {
      const balance = await calculatePartnerBalanceForSummary(partner.id, userId);
      return {
        partnerId: partner.id,
        partnerName: partner.name,
        balance
      };
    })
  );

  // Calculate total balance by summing all partner balances
  const totalBalance = partnerBalances.reduce((sum, partner) => sum + partner.balance, 0);

  return {
    totalBalance,
    partnerBalances
  };
}
