import type { Prisma } from '../../../generated/prisma/client.js';
import { recordAudit } from '../../lib/audit.js';
import { allocateNumber } from '../../lib/counter.js';
import { applyLeaseCredit, type AppliedCredit } from '../credit/credit.apply.js';
import type { Actor } from './invoices.issue.js';

// The one way a credit note comes into existence, as issueInvoice is for invoices: the Owner's
// own (issueCreditNote, piece 24) and the unused days at move-out (endLease, piece 26).
//
// PRECONDITION: the caller holds the Lease FOR UPDATE (ARCHITECTURE §1, money rows), has
// checked the amount against what's left to credit under that lock, and read "today" after it.

export interface NewCreditNote {
  leaseId: string;
  invoiceId: string;
  amountPaise: number;
  reason: string;
  today: Date; // the Owner's today
  actor: Actor;
  requestId?: string | undefined; // the form's, when it sent one; none on the app's own notes
}

export async function writeCreditNote(
  tx: Prisma.TransactionClient,
  { leaseId, invoiceId, amountPaise, reason, today, actor, requestId }: NewCreditNote,
): Promise<{ id: string; number: string; credit: AppliedCredit }> {
  // Taken after every other lock (counter.ts). Below it, only rows of the lease we hold.
  const number = await allocateNumber(tx, 'CREDIT_NOTE', today.getUTCFullYear());
  const row = await tx.creditTransaction.create({
    data: {
      leaseId,
      type: 'CREDIT_NOTE',
      number,
      requestId: requestId ?? null,
      invoiceId,
      amountPaise,
      reason,
      occurredOn: today,
    },
    select: { id: true },
  });
  await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { increment: amountPaise } },
  });
  // This invoice first, then the lease's oldest unpaid ones.
  const { sweep, ...credit } = await applyLeaseCredit(tx, leaseId, { today, first: invoiceId });

  await recordAudit(tx, {
    ...actor,
    action: 'CREDIT_NOTE_ISSUED',
    entityType: 'INVOICE',
    entityId: invoiceId,
    reason,
    after: {
      creditNoteId: row.id,
      number,
      leaseId,
      amountPaise,
      // The ledger rows this caused (SPEC rule 8): APPLIED, and both of a sweep.
      creditApplied: credit.applied,
      creditSweep: sweep,
    },
  });
  return { id: row.id, number, credit };
}
