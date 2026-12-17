import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { getLeaseCreditHandler } from '../credit/credit.controller.js';
import {
  activateLeaseHandler,
  cancelLeaseHandler,
  createLeaseHandler,
  endLeaseHandler,
  endPreviewHandler,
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
leasesRouter.get('/:id/credit', getLeaseCreditHandler); // balance and statement (piece 24)
leasesRouter.patch('/:id', updateLeaseHandler);
leasesRouter.put('/:id/tenants', replaceLeaseTenantsHandler);
leasesRouter.post('/:id/activate', activateLeaseHandler);
leasesRouter.post('/:id/cancel', cancelLeaseHandler);
leasesRouter.post('/:id/notice', recordNoticeHandler);
leasesRouter.post('/:id/withdraw-notice', withdrawNoticeHandler);
leasesRouter.get('/:id/end-preview', endPreviewHandler);
leasesRouter.post('/:id/end', endLeaseHandler);
leasesRouter.post('/:id/renew', renewLeaseHandler);
