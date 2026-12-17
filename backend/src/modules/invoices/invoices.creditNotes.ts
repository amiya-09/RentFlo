import { AppError, notFound, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { allocateNumber } from '../../lib/counter.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { applyLeaseCredit, type AppliedCredit } from '../credit/credit.apply.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { creditedSoFar } from './invoices.corrections.js';
import type { CreateCreditNoteBody } from './invoices.schemas.js';
import { getInvoice } from './invoices.service.js';
import type { InvoiceDetail } from './invoices.views.js';

// Credit notes (piece 24; ARCHITECTURE §2.7, §5 "Invoices"). An issued invoice never
// changes, so lowering one is a new document: a numbered CREDIT_NOTE row that adds credit
// to the lease. That credit pays this invoice first, then the lease's oldest unpaid ones.

export interface CreditNoteResult {
  creditNote: {
    id: string;
    number: string;
    invoiceId: string;
    amountPaise: number;
    reason: string;
    occurredOn: string; // YYYY-MM-DD
  };
  invoice: InvoiceDetail;
  credit: AppliedCredit; // where the credit went, and what's left on the lease
}

// No archived-member check, unlike a charge: a credit note only lowers what the lease owes,
// so "an archived tenant owes nothing" (leases.members.ts) can't be broken by one.
export async function issueCreditNote(
  invoiceId: string,
  body: CreateCreditNoteBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<CreditNoteResult> {
  const { creditNote, credit } = await prisma.$transaction(async (tx) => {
    // Unlocked: only to learn which lease to lock. An invoice never moves to another lease.
    const target = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: { leaseId: true },
    });
    if (!target) {
      throw notFound('Invoice');
    }
    const { leaseId } = target;
    await lockLeaseForUpdate(tx, leaseId);

    // Read again under the lock: another credit note or a void may have just committed.
    const invoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { number: true, type: true, status: true, totalPaise: true },
    });
    const credited = await creditedSoFar(tx, invoiceId);
    if (invoice.type === 'DEPOSIT') {
      throw new AppError(
        409,
        `${invoice.number} is a deposit invoice. Credit notes are for rent and charges.`,
        'DEPOSIT_INVOICE',
      );
    }
    if (invoice.status === 'VOID') {
      throw new AppError(
        409,
        `${invoice.number} is VOID, so it owes nothing to credit.`,
        'INVALID_STATUS',
      );
    }
    const creditable = invoice.totalPaise - credited;
    if (body.amountPaise > creditable) {
      const message =
        creditable === 0
          ? `${invoice.number} has already been credited in full (${formatRupees(invoice.totalPaise)}).`
          : `At most ${formatRupees(creditable)} can be credited on ${invoice.number} (total ${formatRupees(invoice.totalPaise)}, already credited ${formatRupees(credited)}).`;
      throw validationFailed([{ path: ['amountPaise'], message }]);
    }

    const settings = await readBillingSettings(tx);
    const today = todayIn(settings.timezone, new Date()); // after the lock (§1 "Today")
    // The LAST lock (counter.ts). Below it, only rows of the lease we hold.
    const number = await allocateNumber(tx, 'CREDIT_NOTE', today.getUTCFullYear());
    const row = await tx.creditTransaction.create({
      data: {
        leaseId,
        type: 'CREDIT_NOTE',
        number,
        invoiceId,
        amountPaise: body.amountPaise,
        reason: body.reason,
        occurredOn: today,
      },
      select: { id: true },
    });
    await tx.lease.update({
      where: { id: leaseId },
      data: { creditBalancePaise: { increment: body.amountPaise } },
    });
    const applied = await applyLeaseCredit(tx, leaseId, { today, first: invoiceId });

    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      ip,
      action: 'CREDIT_NOTE_ISSUED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      reason: body.reason,
      after: {
        creditNoteId: row.id,
        number,
        leaseId,
        amountPaise: body.amountPaise,
        // The APPLIED ledger rows this caused (SPEC rule 8).
        creditApplied: applied.applied,
      },
    });
    return {
      creditNote: {
        id: row.id,
        number,
        invoiceId,
        amountPaise: body.amountPaise,
        reason: body.reason,
        occurredOn: toDateOnly(today),
      },
      credit: applied,
    };
  });
  return { creditNote, invoice: await getInvoice(invoiceId), credit };
}
