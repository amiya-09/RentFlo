import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  createChargeInvoiceHandler,
  getInvoiceHandler,
  listInvoicesHandler,
} from './invoices.controller.js';

// Mounted at /api/v1/invoices (app.ts). Owner-only, guarded on the whole router. The tenant
// portal's /me/invoices comes in Phase 5.
export const invoicesRouter = Router();

invoicesRouter.use(requireAuth, requireRole('OWNER'));

invoicesRouter.get('/', listInvoicesHandler);
invoicesRouter.post('/', createChargeInvoiceHandler); // CHARGE only; RENT is POST /generate (piece 21)
invoicesRouter.get('/:id', getInvoiceHandler);
