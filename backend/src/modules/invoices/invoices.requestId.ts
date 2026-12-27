import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, validationFailed } from '../../lib/AppError.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import type { CreateChargeBody, CreateCreditNoteBody } from './invoices.schemas.js';

// The request id of a charge and of a credit note (group H), as payments and refunds have had
// one from the start: the form makes it when it opens and sends it with every try, so a double
// click or a retry after a lost answer gets the first result back instead of a second invoice.
// Optional: without one, nothing protects against a double.
//
// PRECONDITION for both finders: the caller holds the Lease FOR UPDATE, so two tries at the same
// moment queue, and the second one finds what the first one made.

function requestIdUsed(): AppError {
  return validationFailed([
    {
      path: ['requestId'],
      message: 'This request was already used for something else. Reload the form and try again.',
    },
  ]);
}

// The charge this id already raised, or null. The same id with another lease or other lines is
// refused: answering with the first charge would look as if the new one had been raised.
export async function findChargeReplay(
  tx: Prisma.TransactionClient,
  body: CreateChargeBody,
): Promise<string | null> {
  if (body.requestId === undefined) {
    return null;
  }
  const stored = await tx.invoice.findUnique({
    where: { requestId: body.requestId },
    select: {
      id: true,
      leaseId: true,
      lines: {
        orderBy: { sortOrder: 'asc' },
        select: { kind: true, description: true, amountPaise: true },
      },
    },
  });
  if (stored === null) {
    return null;
  }
  const same =
    stored.leaseId === body.leaseId &&
    stored.lines.length === body.lines.length &&
    stored.lines.every((line, index) => {
      const sent = body.lines[index];
      return (
        sent !== undefined &&
        sent.kind === line.kind &&
        sent.description === line.description &&
        sent.amountPaise === line.amountPaise
      );
    });
  if (!same) {
    throw requestIdUsed();
  }
  return stored.id;
}

export interface StoredCreditNote {
  id: string;
  number: string;
  occurredOn: Date;
}

// The credit note this id already made, or null. The credit ledger's ids are shared with
// refunds, so an id already used for one of those is refused too.
export async function findCreditNoteReplay(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  body: CreateCreditNoteBody,
): Promise<StoredCreditNote | null> {
  if (body.requestId === undefined) {
    return null;
  }
  const stored = await tx.creditTransaction.findUnique({
    where: { requestId: body.requestId },
    select: {
      id: true,
      type: true,
      number: true,
      invoiceId: true,
      amountPaise: true,
      reason: true,
      occurredOn: true,
    },
  });
  if (stored === null) {
    return null;
  }
  const { number } = stored;
  const same =
    stored.type === 'CREDIT_NOTE' &&
    stored.invoiceId === invoiceId &&
    stored.amountPaise === body.amountPaise &&
    stored.reason === body.reason;
  if (!same || number === null) {
    throw requestIdUsed();
  }
  return { id: stored.id, number, occurredOn: stored.occurredOn };
}

// The same id sent for two different leases at the same moment: neither could see the other (two
// Lease locks), so the unique index decided. Call it outside the transaction, because a failed
// statement aborts it.
export function invoiceRequestIdError(err: unknown): unknown {
  const index = uniqueViolationIndex(err);
  return index === 'Invoice_requestId_key' || index === 'CreditTransaction_requestId_key'
    ? requestIdUsed()
    : err;
}
