import { Router } from 'express';
import { limitPdfs } from '../../middleware/limitPerUser.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  getLeaseCreditHandler,
  refundCreditHandler,
  reverseCreditRefundHandler,
} from '../credit/credit.controller.js';
import {
  activateLeaseHandler,
  activatePreviewHandler,
  cancelLeaseHandler,
  changeMoveOutDateHandler,
  changeDepositHandler,
  createLeaseHandler,
  backOutHandler,
  backOutPreviewHandler,
  endLeaseHandler,
  endPreviewHandler,
  getAgreementHandler,
  getLeaseHandler,
  listLeasesHandler,
  recordNoticeHandler,
  renewLeaseHandler,
  replaceLeaseTenantsHandler,
  updateLeaseHandler,
  withdrawNoticeHandler,
} from './leases.controller.js';

// Mounted at /api/v1/leases (app.ts). Owner-only, guarded on the whole router. The tenant
// portal's own views come later at /me/leases (piece 17).
export const leasesRouter = Router();

leasesRouter.use(requireAuth, requireRole('OWNER'));

leasesRouter.get('/', listLeasesHandler);
leasesRouter.post('/', createLeaseHandler);
leasesRouter.get('/:id', getLeaseHandler);
leasesRouter.get('/:id/agreement', limitPdfs, getAgreementHandler); // the PDF
leasesRouter.get('/:id/credit', getLeaseCreditHandler); // balance and statement (piece 24)
leasesRouter.post('/:id/credit/refunds', refundCreditHandler); // piece 27c
leasesRouter.post('/:id/credit/refunds/:refundId/reverse', reverseCreditRefundHandler);
leasesRouter.patch('/:id', updateLeaseHandler);
leasesRouter.put('/:id/tenants', replaceLeaseTenantsHandler);
leasesRouter.get('/:id/activate-preview', activatePreviewHandler); // piece 28b
leasesRouter.post('/:id/activate', activateLeaseHandler);
leasesRouter.post('/:id/cancel', cancelLeaseHandler);
leasesRouter.post('/:id/notice', recordNoticeHandler);
leasesRouter.post('/:id/move-out-date', changeMoveOutDateHandler);
leasesRouter.post('/:id/withdraw-notice', withdrawNoticeHandler);
leasesRouter.get('/:id/end-preview', endPreviewHandler);
leasesRouter.post('/:id/end', endLeaseHandler);
leasesRouter.get('/:id/back-out-preview', backOutPreviewHandler);
leasesRouter.post('/:id/back-out', backOutHandler);
leasesRouter.post('/:id/deposit-amount', changeDepositHandler); // piece 28e
leasesRouter.post('/:id/renew', renewLeaseHandler);
