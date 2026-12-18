import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  deductHandler,
  getDepositHandler,
  listDepositsHandler,
  refundHandler,
  reverseRefundHandler,
  settleHandler,
} from './deposits.controller.js';

// Mounted at /api/v1/deposits (app.ts). Owner-only, guarded on the whole router. Undoing a
// deduction is POST /payments/:id/reverse, like any other payment. The tenant portal's
// /me/deposits comes with the other /me money pages in Phase 5.
export const depositsRouter = Router();

depositsRouter.use(requireAuth, requireRole('OWNER'));

depositsRouter.get('/', listDepositsHandler);
depositsRouter.get('/:id', getDepositHandler);
depositsRouter.post('/:id/deductions', deductHandler);
depositsRouter.post('/:id/refunds', refundHandler); // piece 27c
depositsRouter.post('/:id/refunds/:refundId/reverse', reverseRefundHandler);
depositsRouter.post('/:id/settle', settleHandler);
