import type { Prisma } from '../../../generated/prisma/client.js';
import type { InvoiceType } from '../../../generated/prisma/enums.js';
import { toMonthString } from '../../lib/dates.js';
import { writeCreditNote } from '../invoices/invoices.creditNotes.write.js';
import { issueInvoice } from '../invoices/invoices.issue.js';
import { ensureRentInvoice, type RentContext } from '../invoices/invoices.rent.js';
import { readUnpaidDepositInvoice, type MoveOutRead } from './leases.end.reads.js';
import type { MoveOutPlan, PlannedInvoice } from './leases.moveOut.js';

// Carrying out a move-out plan (leases.moveOut.ts): shared by `end` (piece 26b) and renewal
// activation (piece 28b), which ends the lease being renewed on the day before the renewal
// starts. The rent is settled to that day the same way in both.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE, and has already set it ENDED with
// moveOutDate = lastDay (ARCHITECTURE §1, money rows).

export const INVOICE_TYPE = { RENT: 'RENT', EXTRA_DAYS: 'CHARGE' } as const satisfies Record<
  PlannedInvoice['kind'],
  InvoiceType
>;

export interface MoveOutDocuments {
  creditNotes: {
    id: string;
    number: string;
    invoiceId: string;
    amountPaise: number;
    reason: string;
  }[];
  invoices: { id: string; type: InvoiceType; month: string; amountPaise: number }[];
}

// What a move-out will write, for a preview (end's and renewal activation's).
export interface MoveOutPreview {
  creditNotes: {
    invoiceId: string;
    number: string; // of the invoice being credited
    month: string; // YYYY-MM
    amountPaise: number;
    alreadyCreditedPaise: number;
    reason: string;
  }[];
  newInvoices: { type: InvoiceType; month: string; description: string; amountPaise: number }[];
  // The deposit invoice that stops being collected, unless credit pays it first.
  depositInvoiceToClose: { id: string; number: string; unpaidPaise: number } | null;
}

export function previewMoveOut(
  plan: MoveOutPlan,
  unpaidDepositInvoice: {
    id: string;
    number: string;
    totalPaise: number;
    paidPaise: number;
  } | null,
): MoveOutPreview {
  const unpaid = unpaidDepositInvoice;
  return {
    creditNotes: plan.credits.map((credit) => ({ ...credit, month: toMonthString(credit.month) })),
    newInvoices: plan.invoices.map((invoice) => ({
      type: INVOICE_TYPE[invoice.kind],
      month: toMonthString(invoice.month),
      description: invoice.description,
      amountPaise: invoice.amountPaise,
    })),
    depositInvoiceToClose:
      unpaid === null
        ? null
        : {
            id: unpaid.id,
            number: unpaid.number,
            unpaidPaise: unpaid.totalPaise - unpaid.paidPaise,
          },
  };
}

async function issuePlanned(
  tx: Prisma.TransactionClient,
  lease: MoveOutRead,
  lastDay: Date,
  planned: PlannedInvoice,
  ctx: RentContext,
): Promise<string> {
  switch (planned.kind) {
    case 'RENT': {
      const result = await ensureRentInvoice(
        tx,
        { ...lease, moveOutDate: lastDay },
        planned.month,
        ctx,
      );
      if (result.outcome !== 'CREATED') {
        // The plan was made under the Lease lock from the same rows, so this is a bug.
        throw new Error(`Final rent was ${result.outcome}, not CREATED`);
      }
      return result.invoiceId;
    }
    case 'EXTRA_DAYS': {
      const invoice = await issueInvoice(tx, {
        type: 'CHARGE',
        leaseId: lease.id,
        lines: [
          { kind: 'OTHER', description: planned.description, amountPaise: planned.amountPaise },
        ],
        ...ctx,
      });
      return invoice.id;
    }
    default: {
      const unreachable: never = planned.kind;
      throw new Error(`Unhandled invoice kind ${String(unreachable)}`);
    }
  }
}

// Every credit note before any invoice: each kind has its own Counter row, held to the commit,
// and two rows are always taken in key order (CREDIT_NOTE, INVOICE; ARCHITECTURE §1).
export async function writeMoveOut(
  tx: Prisma.TransactionClient,
  lease: MoveOutRead,
  lastDay: Date,
  plan: MoveOutPlan,
  ctx: RentContext,
): Promise<MoveOutDocuments> {
  const creditNotes: MoveOutDocuments['creditNotes'] = [];
  for (const { invoiceId, amountPaise, reason } of plan.credits) {
    const note = await writeCreditNote(tx, {
      leaseId: lease.id,
      invoiceId,
      amountPaise,
      reason,
      today: ctx.issueDate,
      actor: ctx.actor,
    });
    creditNotes.push({ id: note.id, number: note.number, invoiceId, amountPaise, reason });
  }
  const invoices: MoveOutDocuments['invoices'] = [];
  for (const planned of plan.invoices) {
    invoices.push({
      id: await issuePlanned(tx, lease, lastDay, planned, ctx),
      type: INVOICE_TYPE[planned.kind],
      month: toMonthString(planned.month),
      amountPaise: planned.amountPaise,
    });
  }
  return { creditNotes, invoices };
}

// A `type`, not an `interface`, because it goes in the audit row's JSON (credit.apply.ts).
export type ClosedInvoice = { id: string; number: string; unpaidPaise: number };

// The deposit stops being collected. What was paid stays on the invoice (and in the deposit);
// the rest isn't owed any more. Not VOID, which can't have money on it.
export async function closeDepositInvoice(
  tx: Prisma.TransactionClient,
  leaseId: string,
  now: Date,
): Promise<ClosedInvoice | null> {
  const invoice = await readUnpaidDepositInvoice(tx, leaseId);
  if (invoice === null) {
    return null;
  }
  await tx.invoice.update({
    where: { id: invoice.id },
    data: { status: 'CLOSED', closedAt: now },
  });
  return {
    id: invoice.id,
    number: invoice.number,
    unpaidPaise: invoice.totalPaise - invoice.paidPaise,
  };
}
