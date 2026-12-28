import { Router } from 'express';
import { limitPdfs, limitTenantUploads } from '../../middleware/limitPerUser.js';
import { requireActiveTenant } from '../../middleware/requireActiveTenant.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { listMyAnnouncementsHandler } from '../announcements/announcements.controller.js';
import { getMyCreditHandler } from '../credit/credit.controller.js';
import { getMyDepositHandler } from '../deposits/deposits.controller.js';
import {
  attachMyPhotoHandler,
  getMyDocumentLinkHandler,
  listMyDocumentsHandler,
  signMyUploadHandler,
} from '../documents/documents.controller.js';
import {
  getMyInvoiceHandler,
  getMyInvoicePdfHandler,
  listMyInvoicesHandler,
} from '../invoices/invoices.controller.js';
import {
  getMyAgreementHandler,
  getMyLeaseHandler,
  listMyLeasesHandler,
} from '../leases/leases.controller.js';
import {
  commentOnMyRequestHandler,
  confirmMyRequestHandler,
  createMyRequestHandler,
  getMyRequestHandler,
  listMyRequestsHandler,
  reopenMyRequestHandler,
  withdrawMyRequestHandler,
} from '../maintenance/maintenance.controller.js';
import {
  getMyPaymentHandler,
  getMyReceiptHandler,
  listMyPaymentsHandler,
  startCheckoutHandler,
  verifyCheckoutHandler,
} from '../payments/payments.controller.js';
import { getMyProfileHandler, updateMyProfileHandler } from '../tenants/tenants.controller.js';

// The tenant portal, mounted at /api/v1/me (app.ts). Guarded on the whole router: a valid
// token, the TENANT role (an Owner gets 403), then an active Tenant row found from the
// token's user id (disabled or archived → 401). Every handler takes the tenant id from
// there (getTenantId), never from the request. Each feature keeps its handlers in its own
// module.
export const meRouter = Router();

meRouter.use(requireAuth, requireRole('TENANT'), requireActiveTenant);

meRouter.get('/profile', getMyProfileHandler);
meRouter.patch('/profile', updateMyProfileHandler);
meRouter.get('/leases', listMyLeasesHandler);
meRouter.get('/leases/:id', getMyLeaseHandler);
meRouter.get('/leases/:id/agreement', limitPdfs, getMyAgreementHandler);
meRouter.get('/leases/:id/deposit', getMyDepositHandler);
meRouter.get('/leases/:id/credit', getMyCreditHandler);
meRouter.get('/invoices', listMyInvoicesHandler);
meRouter.get('/invoices/:id', getMyInvoiceHandler);
meRouter.get('/invoices/:id/pdf', limitPdfs, getMyInvoicePdfHandler);
meRouter.post('/invoices/:id/pay', startCheckoutHandler);
meRouter.get('/payments', listMyPaymentsHandler);
meRouter.get('/payments/:id', getMyPaymentHandler);
meRouter.get('/payments/:id/receipt', limitPdfs, getMyReceiptHandler);
meRouter.post('/payments/:id/verify', verifyCheckoutHandler);
meRouter.get('/maintenance', listMyRequestsHandler);
meRouter.post('/maintenance', createMyRequestHandler);
meRouter.get('/maintenance/:id', getMyRequestHandler);
meRouter.post('/maintenance/:id/cancel', withdrawMyRequestHandler);
meRouter.post('/maintenance/:id/confirm', confirmMyRequestHandler);
meRouter.post('/maintenance/:id/reopen', reopenMyRequestHandler);
meRouter.post('/maintenance/:id/comments', commentOnMyRequestHandler);
meRouter.post('/maintenance/:id/attachments', limitTenantUploads, attachMyPhotoHandler);
meRouter.get('/announcements', listMyAnnouncementsHandler);
meRouter.get('/documents', listMyDocumentsHandler);
meRouter.post('/documents/upload-signature', signMyUploadHandler);
meRouter.get('/documents/:id/url', getMyDocumentLinkHandler);
