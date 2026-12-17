import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { createChargeBodySchema, listInvoicesQuerySchema } from './invoices.schemas.js';
import { createChargeInvoice, getInvoice, listInvoices } from './invoices.service.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// 201 { invoice }: the full detail, so the form can go straight to the invoice page.
export async function createChargeInvoiceHandler(req: Request, res: Response): Promise<void> {
  const body = createChargeBodySchema.parse(req.body);
  res.status(201).json(await createChargeInvoice(body, getAuth(req), clientIp(req)));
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
