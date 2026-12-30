import { NextRequest, NextResponse } from 'next/server';
import prisma from '../../../../lib/prisma';
import { getCurrentUserId, isPrimaryAdmin, forgetSession } from '../../../../lib/auth';
import { ensurePartnerLoginUserInTx } from '../../../../lib/partnerLogins';
import { auditContext } from '../../../../lib/audit/context';
import { requireDeleteReason } from '../../../../lib/audit/reason';
import { withAudit } from '../../../../lib/audit/withAudit';
import { lockPartnerBalances } from '../../../../lib/ledger/lock';
import { PublicError } from '../../../../lib/apiError';

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const userId = await getCurrentUserId(req);
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const partner = await prisma.partner.findFirst({
      where: {
        id: parseInt(params.id),
        createdById: userId,
      },
    });

    if (!partner) {
      return NextResponse.json({ error: 'Partner not found' }, { status: 404 });
    }

    return NextResponse.json({ partner });
  } catch (error: any) {
    console.error('Error fetching partner:', error);
    return NextResponse.json(
      { error: 'Failed to fetch partner' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const userId = await getCurrentUserId(req);
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // Partner logins share the primary admin's data; only the primary admin manages partners.
    if (!(await isPrimaryAdmin(req))) {
      return NextResponse.json({ error: 'Only the primary admin can manage partners' }, { status: 403 });
    }

    const data = await req.json();
    const { name, isActive } = data;

    const ctx = await auditContext(req, 'partner.update');
    const result = await withAudit(ctx, async (tx) => {
      const partner = await tx.partner.updateMany({
        where: {
          id: parseInt(params.id),
          createdById: userId,
        },
        data: {
          ...(name && { name }),
          ...(typeof isActive === 'boolean' && { isActive }),
        },
      });

      if (!partner.count) return null;

      const updatedPartner = await tx.partner.findFirst({
        where: {
          id: parseInt(params.id),
          createdById: userId,
        },
      });

      // A re-activated partner without a login gets one (random password until the admin sets
      // one). Failure must not undo the update: it runs under a savepoint.
      if (isActive === true && updatedPartner) {
        await ensurePartnerLoginUserInTx(updatedPartner.id, tx);
      }
      return { partner: updatedPartner };
    });

    if (!result) {
      return NextResponse.json({ error: 'Partner not found' }, { status: 404 });
    }

    // A deactivated partner is signed out at once (lib/auth refuses the login's tokens).
    if (typeof isActive === 'boolean') {
      const logins = await prisma.user.findMany({ where: { partnerId: parseInt(params.id) }, select: { id: true } });
      for (const login of logins) forgetSession(login.id);
    }

    return NextResponse.json(result);
  } catch (error: any) {
    console.error('Error updating partner:', error);
    return NextResponse.json(
      { error: 'Failed to update partner' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const userId = await getCurrentUserId(req);
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // Partner logins share the primary admin's data; only the primary admin manages partners.
    if (!(await isPrimaryAdmin(req))) {
      return NextResponse.json({ error: 'Only the primary admin can manage partners' }, { status: 403 });
    }

    const partnerId = parseInt(params.id);

    // Check if partner exists and belongs to the user
    const partner = await prisma.partner.findFirst({
      where: {
        id: partnerId,
        createdById: userId,
      },
    });

    if (!partner) {
      return NextResponse.json({ error: 'Partner not found' }, { status: 404 });
    }

    // Delete the partner (its login, if any, is unlinked by the FK: partnerId set null). A partner
    // with ledger entries is never deleted: the ledger is append-only, and deleting the partner
    // would strip its id from every entry (the foreign keys' SET NULL, which the ledger guard
    // refuses anyway). Entries are matched by partner id (loan, contribution and auction entries
    // carry no name) and by name (older rows may carry only the name). Counted under the
    // partner-balance lock, so no entry for this partner can be appended in between.
    const ctx = await auditContext(req, 'partner.delete');
    const missingReason = requireDeleteReason(ctx);
    if (missingReason) return missingReason;
    await withAudit(ctx, async (tx) => {
      await lockPartnerBalances(tx, userId);
      const entryCount = await tx.transaction.count({
        where: {
          createdById: userId,
          OR: [
            { from_partner_id: partnerId },
            { to_partner_id: partnerId },
            { from_partner: partner.name },
            { to_partner: partner.name },
          ],
        },
      });
      if (entryCount > 0) {
        throw new PublicError(
          `Cannot delete ${partner.name}: ${entryCount} ledger ${entryCount === 1 ? 'entry belongs' : 'entries belong'} to this partner, ` +
            'and ledger entries are kept for good. Mark the partner inactive instead.',
          409
        );
      }
      await tx.partner.delete({ where: { id: partnerId } });
    });

    return NextResponse.json({ message: 'Partner deleted successfully' });
  } catch (error: any) {
    if (error instanceof PublicError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error deleting partner:', error);
    return NextResponse.json(
      { error: 'Failed to delete partner' },
      { status: 500 }
    );
  }
}
