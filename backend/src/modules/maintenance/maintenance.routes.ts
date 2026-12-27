import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  closeRequestHandler,
  commentHandler,
  createRequestHandler,
  getRequestHandler,
  listRequestsHandler,
  rejectRequestHandler,
  resolveRequestHandler,
  startRequestHandler,
  updateRequestHandler,
} from './maintenance.controller.js';

// Mounted at /api/v1/maintenance (app.ts). The Owner's; tenants use /me/maintenance.
export const maintenanceRouter = Router();

maintenanceRouter.use(requireAuth, requireRole('OWNER'));

maintenanceRouter.get('/', listRequestsHandler);
maintenanceRouter.post('/', createRequestHandler);
maintenanceRouter.get('/:id', getRequestHandler);
maintenanceRouter.patch('/:id', updateRequestHandler);
maintenanceRouter.post('/:id/start', startRequestHandler);
maintenanceRouter.post('/:id/resolve', resolveRequestHandler);
maintenanceRouter.post('/:id/cancel', rejectRequestHandler);
maintenanceRouter.post('/:id/close', closeRequestHandler);
maintenanceRouter.post('/:id/comments', commentHandler);
