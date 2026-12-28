import { Router } from 'express';
import { limitPdfs } from '../../middleware/limitPerUser.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { recordPaymentHandler } from '../payments/payments.controller.js';
import {
  createChargeInvoiceHandler,
  createCreditNoteHandler,
  generateRentInvoiceHandler,
  getInvoiceHandler,
  getInvoicePdfHandler,
  listInvoicesHandler,
  remindInvoiceHandler,
  voidInvoiceHandler,
} from './invoices.controller.js';

// Mounted at /api/v1/invoices (app.ts). Owner-only, guarded on the whole router. The tenant
// portal's /me/invoices comes in Phase 5.
export const invoicesRouter = Router();

invoicesRouter.use(requireAuth, requireRole('OWNER'));

invoicesRouter.get('/', listInvoicesHandler);
invoicesRouter.post('/', createChargeInvoiceHandler); // CHARGE only
// RENT for one month (piece 21). A POST, so it can't clash with GET /:id; listed first anyway.
invoicesRouter.post('/generate', generateRentInvoiceHandler);
invoicesRouter.get('/:id', getInvoiceHandler);
invoicesRouter.get('/:id/pdf', limitPdfs, getInvoicePdfHandler);
invoicesRouter.post('/:id/credit-notes', createCreditNoteHandler);
invoicesRouter.post('/:id/void', voidInvoiceHandler);
invoicesRouter.post('/:id/remind', remindInvoiceHandler);
invoicesRouter.post('/:id/payments', recordPaymentHandler); // money received offline (piece 25)
