import { Router } from 'express';
import { limitGatewayChecks, limitPdfs } from '../../middleware/limitPerUser.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { refundCaptureProblemHandler } from '../refunds/razorpayRefunds.controller.js';
import {
  checkPaymentHandler,
  getReceiptHandler,
  listPaymentsHandler,
  resolveCaptureProblemHandler,
  reversePaymentHandler,
} from './payments.controller.js';

// Mounted at /api/v1/payments (app.ts). Owner-only, guarded on the whole router. Recording a
// payment is POST /invoices/:id/payments, on the invoices router. The tenant portal's are on the
// /me router.
export const paymentsRouter = Router();

paymentsRouter.use(requireAuth, requireRole('OWNER'));

paymentsRouter.get('/', listPaymentsHandler);
paymentsRouter.get('/:id/receipt', limitPdfs, getReceiptHandler);
paymentsRouter.post('/:id/check', limitGatewayChecks, checkPaymentHandler);
paymentsRouter.post('/:id/reverse', reversePaymentHandler);
paymentsRouter.post('/:id/resolve-capture-problem', resolveCaptureProblemHandler);
paymentsRouter.post('/:id/refund-capture-problem', refundCaptureProblemHandler); // piece 38c
