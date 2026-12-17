import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { monthLabel } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import type { Warning } from '../../lib/warnings.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { readVoidState, writeVoid } from './invoices.corrections.js';
import type { VoidInvoiceBody } from './invoices.schemas.js';
import { getInvoice } from './invoices.service.js';
import type { InvoiceDetail } from './invoices.views.js';

// Voiding (piece 24; ARCHITECTURE §3.2): cancels an invoice nothing has touched yet. It
// keeps its number and its row (financial records are never deleted). Final: there's no
// un-void. Once anything has happened on an invoice, it's lowered by a credit note instead.

type VoidState = Awaited<ReturnType<typeof readVoidState>>;

// Every reason this invoice can't be voided, or an empty list.
//
// The credit note rule stops an invoice being lowered twice. A credit note's credit can end
// up on another invoice (when a pending payment had reserved this one), so this one may look
// untouched, with nothing paid or pending, after that payment fails.
function voidBlockers({ paidPaise, payments, creditNotes }: VoidState): string[] {
  const reasons: string[] = [];
  if (paidPaise > 0) {
    reasons.push(`${formatRupees(paidPaise)} has been paid on it`);
  }
  if (payments.length > 0) {
    const pending = payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
    reasons.push(`a payment of ${formatRupees(pending)} is pending on it`);
  }
  if (creditNotes.length > 0) {
    reasons.push(`it has been credited by ${creditNotes.map((note) => note.number).join(', ')}`);
  }
  return reasons;
}

export async function voidInvoice(
  invoiceId: string,
  body: VoidInvoiceBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ invoice: InvoiceDetail; warnings: Warning[] }> {
  const voided = await prisma.$transaction(async (tx) => {
    // Unlocked: only to learn which lease to lock. An invoice never moves to another lease.
    const target = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: { leaseId: true },
    });
    if (!target) {
      throw notFound('Invoice');
    }
    // The Lease first, never the invoice row on its own: an issue on this lease may be
    // paying this invoice from credit while it holds the Counter, and would wait for us
    // with the whole system queued behind it (race R-ctr).
    await lockLeaseForUpdate(tx, target.leaseId);

    const invoice = await readVoidState(tx, invoiceId);
    if (invoice.type === 'DEPOSIT') {
      throw new AppError(
        409,
        `${invoice.number} is a deposit invoice, which can't be voided.`,
        'DEPOSIT_INVOICE',
      );
    }
    if (invoice.status === 'VOID') {
      throw new AppError(409, `${invoice.number} is already VOID.`, 'INVALID_STATUS');
    }
    const blockers = voidBlockers(invoice);
    if (blockers.length > 0) {
      const credited = invoice.creditNotes.reduce((sum, note) => sum + note.amountPaise, 0);
      const advice =
        credited === invoice.totalPaise
          ? 'It has already been credited in full.'
          : 'To lower it, issue a credit note instead.';
      throw new AppError(
        409,
        `${invoice.number} can't be voided: ${blockers.join('; ')}. ${advice}`,
        'VOID_BLOCKED',
      );
    }

    await writeVoid(tx, invoiceId, invoice.totalPaise, body.reason);
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      ip,
      action: 'INVOICE_VOIDED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      reason: body.reason,
      before: { status: invoice.status },
      after: { status: 'VOID' },
    });
    return invoice;
  });

  // D10: the unique index keeps one RENT invoice per month in any status, so voiding it
  // waives the month for good.
  const warnings: Warning[] =
    voided.type === 'RENT' && voided.periodStart !== null
      ? [
          {
            code: 'RENT_MONTH_WAIVED',
            message: `Voiding ${voided.number} waives the rent for ${monthLabel(voided.periodStart)}: it can't be billed again. A wrong amount needs a credit note, not a void. If rent is still owed for the month, raise a charge.`,
          },
        ]
      : [];
  return { invoice: await getInvoice(invoiceId), warnings };
}
