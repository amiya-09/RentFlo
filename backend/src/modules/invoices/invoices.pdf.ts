import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound } from '../../lib/AppError.js';
import { readBusinessDetails } from '../../lib/businessDetails.js';
import { prisma } from '../../lib/prisma.js';
import { invoicePdfData, invoicePdfSelect } from './invoices.pdf.data.js';
import { renderInvoice } from './invoices.pdf.draw.js';
import { myInvoiceWhere } from './myInvoices.service.js';

// GET /invoices/:id/pdf and /me/invoices/:id/pdf (piece 72). Built each time and never stored: the
// lines never change, but what was paid, credited or voided does.

export interface InvoicePdf {
  number: string;
  pdf: Buffer;
}

async function invoicePdfOf(where: Prisma.InvoiceWhereInput): Promise<InvoicePdf> {
  const invoice = await prisma.invoice.findFirst({ where, select: invoicePdfSelect });
  if (!invoice) {
    throw notFound('Invoice');
  }
  const data = invoicePdfData(invoice, await readBusinessDetails('invoice'), new Date());
  return { number: invoice.number, pdf: await renderInvoice(data) };
}

export function getInvoicePdf(invoiceId: string): Promise<InvoicePdf> {
  return invoicePdfOf({ id: invoiceId });
}

// Every member of the invoice's lease, as GET /me/invoices/:id. Somebody else's is a 404.
export function getMyInvoicePdf(tenantId: string, invoiceId: string): Promise<InvoicePdf> {
  return invoicePdfOf({ AND: [{ id: invoiceId }, myInvoiceWhere(tenantId)] });
}
