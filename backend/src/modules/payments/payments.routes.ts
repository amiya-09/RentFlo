import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { listPaymentsHandler } from './payments.controller.js';

// Mounted at /api/v1/payments (app.ts). Owner-only, guarded on the whole router. Recording a
// payment is POST /invoices/:id/payments, on the invoices router. The tenant portal's
// /me/payments comes in Phase 5.
export const paymentsRouter = Router();

paymentsRouter.use(requireAuth, requireRole('OWNER'));

paymentsRouter.get('/', listPaymentsHandler);
