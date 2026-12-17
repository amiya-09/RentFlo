import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { issueCreditNote } from './invoices.creditNotes.js';
import {
  createChargeBodySchema,
  createCreditNoteBodySchema,
  generateRentBodySchema,
  listInvoicesQuerySchema,
  voidInvoiceBodySchema,
} from './invoices.schemas.js';
import {
  createChargeInvoice,
  generateRentInvoice,
  getInvoice,
  listInvoices,
} from './invoices.service.js';
import { voidInvoice } from './invoices.void.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// 201 { invoice }: the full detail, so the form can go straight to the invoice page.
export async function createChargeInvoiceHandler(req: Request, res: Response): Promise<void> {
  const body = createChargeBodySchema.parse(req.body);
  res.status(201).json(await createChargeInvoice(body, getAuth(req), clientIp(req)));
}

// 201 { invoice, created: true, warnings } when the month's rent invoice is issued now;
// 200 { invoice, created: false, warnings } when it already existed (idempotent).
export async function generateRentInvoiceHandler(req: Request, res: Response): Promise<void> {
  const body = generateRentBodySchema.parse(req.body);
  const result = await generateRentInvoice(body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// 201 { creditNote, invoice, credit }: the new credit note, the invoice as it is now, and
// where the credit went.
export async function createCreditNoteHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = createCreditNoteBodySchema.parse(req.body);
  res.status(201).json(await issueCreditNote(invoiceId, body, getAuth(req), clientIp(req)));
}

// 200 { invoice, warnings }. Voiding a RENT invoice waives its month (RENT_MONTH_WAIVED):
// a wrong amount needs a credit note, not a void.
export async function voidInvoiceHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = voidInvoiceBodySchema.parse(req.body);
  res.status(200).json(await voidInvoice(invoiceId, body, getAuth(req), clientIp(req)));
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
