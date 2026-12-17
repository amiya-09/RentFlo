import type { InvoiceStatus, InvoiceType } from '../../generated/prisma/enums.js';
import { fromDateOnly } from '../lib/dates.js';
import { prisma } from '../lib/prisma.js';

// Invoices inserted directly, for statuses and dates the API can't produce yet (payments
// come in piece 25, void in 24). They follow the database rules: Invoice_money (paid between
// 0 and total), one positive line adding up to the total, a voidedAt on a VOID one.

export function invoiceNumber(n: number, year = 2026): string {
  return `INV-${year}-${String(n).padStart(6, '0')}`;
}

export interface InvoiceFixture {
  type?: InvoiceType;
  status?: InvoiceStatus;
  totalPaise?: number;
  paidPaise?: number;
  issueDate?: string; // YYYY-MM-DD
  dueDate?: string;
  periodStart?: string; // a RENT invoice's billed days (YYYY-MM-DD)
  periodEnd?: string;
}

// Returns the invoice id. `n` is its number (INV-2026-00000n).
export async function addInvoice(
  leaseId: string,
  n: number,
  fixture: InvoiceFixture = {},
): Promise<string> {
  const status = fixture.status ?? 'ISSUED';
  const totalPaise = fixture.totalPaise ?? 1_000_000;
  const paidPaise =
    fixture.paidPaise ??
    (status === 'PAID' ? totalPaise : status === 'PARTIALLY_PAID' ? totalPaise / 2 : 0);
  const invoice = await prisma.invoice.create({
    data: {
      number: invoiceNumber(n),
      leaseId,
      type: fixture.type ?? 'CHARGE',
      status,
      totalPaise,
      paidPaise,
      issueDate: fromDateOnly(fixture.issueDate ?? '2026-12-01'),
      dueDate: fromDateOnly(fixture.dueDate ?? '2026-12-05'),
      periodStart: fixture.periodStart === undefined ? null : fromDateOnly(fixture.periodStart),
      periodEnd: fixture.periodEnd === undefined ? null : fromDateOnly(fixture.periodEnd),
      voidedAt: status === 'VOID' ? new Date() : null,
      voidReason: status === 'VOID' ? 'Raised by mistake' : null,
      lines: { create: [{ kind: 'OTHER', description: `Charge ${n}`, amountPaise: totalPaise }] },
    },
  });
  return invoice.id;
}
