import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { sendPdf } from '../../lib/sendPdf.js';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { issueCreditNote } from './invoices.creditNotes.js';
import {
  createChargeBodySchema,
  createCreditNoteBodySchema,
  generateRentBodySchema,
  listInvoicesQuerySchema,
  listMyInvoicesQuerySchema,
  voidInvoiceBodySchema,
} from './invoices.schemas.js';
import { getInvoicePdf, getMyInvoicePdf } from './invoices.pdf.js';
import { remindInvoice } from './invoices.remind.js';
import {
  createChargeInvoice,
  generateRentInvoice,
  getInvoice,
  listInvoices,
} from './invoices.service.js';
import { voidInvoice } from './invoices.void.js';
import { getMyInvoice, listMyInvoices } from './myInvoices.service.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// 201 { invoice }: the full detail, so the form can go straight to the invoice page. 200 with the
// same body when this requestId already raised it.
export async function createChargeInvoiceHandler(req: Request, res: Response): Promise<void> {
  const body = createChargeBodySchema.parse(req.body);
  const { invoice, created } = await createChargeInvoice(body, getAuth(req), clientIp(req));
  res.status(created ? 201 : 200).json({ invoice });
}

// 201 { invoice, created: true, warnings } when the month's rent invoice is issued now;
// 200 { invoice, created: false, warnings } when it already existed (idempotent).
export async function generateRentInvoiceHandler(req: Request, res: Response): Promise<void> {
  const body = generateRentBodySchema.parse(req.body);
  const result = await generateRentInvoice(body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// 201 { creditNote, invoice, credit }: the new credit note, the invoice as it is now, and where
// the credit went. 200 with credit: null when this requestId already made it.
export async function createCreditNoteHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = createCreditNoteBodySchema.parse(req.body);
  const { created, ...result } = await issueCreditNote(
    invoiceId,
    body,
    getAuth(req),
    clientIp(req),
  );
  res.status(created ? 201 : 200).json(result);
}

// 200 { invoice, warnings }. Voiding a RENT invoice waives its month (RENT_MONTH_WAIVED):
// a wrong amount needs a credit note, not a void.
export async function voidInvoiceHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = voidInvoiceBodySchema.parse(req.body);
  res.status(200).json(await voidInvoice(invoiceId, body, getAuth(req), clientIp(req)));
}

// 200 { reminder: { day, recipients } }. 409 if one went out today already.
export async function remindInvoiceHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  res.status(200).json(await remindInvoice(invoiceId));
}

// 200 { items, nextCursor }, newest first.
export async function listInvoicesHandler(req: Request, res: Response): Promise<void> {
  const query = listInvoicesQuerySchema.parse(req.query);
  res.status(200).json(await listInvoices(query));
}

// 200 { invoice }
export async function getInvoiceHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice'); // malformed or unknown → 404
  res.status(200).json({ invoice: await getInvoice(invoiceId) });
}

// 200 with the PDF. Drawn from what is true now, so a void or a credit note is on the next one.
export async function getInvoicePdfHandler(req: Request, res: Response): Promise<void> {
  const { number, pdf } = await getInvoicePdf(parseIdParam(req.params, 'Invoice'));
  sendPdf(res, `${number}.pdf`, pdf);
}

// ── The tenant portal (/me/invoices) ──

// 200 { items, nextCursor }, newest first: the invoices of the tenant's own leases.
export async function listMyInvoicesHandler(req: Request, res: Response): Promise<void> {
  const query = listMyInvoicesQuerySchema.parse(req.query);
  res.status(200).json(await listMyInvoices(getTenantId(req), query));
}

// 200 { invoice }. A malformed id is a 404, like any invoice the tenant can't see.
export async function getMyInvoiceHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  res.status(200).json({ invoice: await getMyInvoice(getTenantId(req), invoiceId) });
}

// GET /me/invoices/:id/pdf. The same PDF as the Owner's, for anybody on the lease.
export async function getMyInvoicePdfHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const { number, pdf } = await getMyInvoicePdf(getTenantId(req), invoiceId);
  sendPdf(res, `${number}.pdf`, pdf);
}
