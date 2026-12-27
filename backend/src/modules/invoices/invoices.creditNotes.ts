import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound, validationFailed } from '../../lib/AppError.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import type { AppliedCredit } from '../credit/credit.apply.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { creditedSoFar } from './invoices.corrections.js';
import { writeCreditNote } from './invoices.creditNotes.write.js';
import { findCreditNoteReplay, invoiceRequestIdError } from './invoices.requestId.js';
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
  created: boolean; // false: this requestId made it before, and that credit note is returned
  // Where the credit went, and what's left on the lease. null on a replay: nothing moved now.
  credit: AppliedCredit | null;
}

// An archived member is refused (piece 27c), like a charge. A lease with an archived member
// owes nothing, so the credit note would leave credit owed to an archived tenant, which SPEC
// rule 6 forbids. The Owner unarchives them first.
export async function issueCreditNote(
  invoiceId: string,
  body: CreateCreditNoteBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<CreditNoteResult> {
  const issue = async (tx: Prisma.TransactionClient) => {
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
    // Before every other check, as for a payment: a retry must get its credit note back even if
    // a new one would be refused by now.
    const replay = await findCreditNoteReplay(tx, invoiceId, body);
    if (replay !== null) {
      return { written: replay, occurredOn: replay.occurredOn, credit: null };
    }
    await assertNoArchivedMember(tx, leaseId, { action: 'issuing this credit note' });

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
    const written = await writeCreditNote(tx, {
      leaseId,
      invoiceId,
      amountPaise: body.amountPaise,
      reason: body.reason,
      today,
      actor: { actorType: claims.role, actorUserId: claims.userId, ip },
      requestId: body.requestId,
    });
    return { written, occurredOn: today, credit: written.credit };
  };
  const { written, occurredOn, credit } = await prisma.$transaction(issue).catch((err: unknown) => {
    throw invoiceRequestIdError(err);
  });
  return {
    creditNote: {
      id: written.id,
      number: written.number,
      invoiceId,
      amountPaise: body.amountPaise,
      reason: body.reason,
      occurredOn: toDateOnly(occurredOn),
    },
    invoice: await getInvoice(invoiceId),
    created: credit !== null,
    credit,
  };
}
