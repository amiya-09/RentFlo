import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  archiveAnnouncementHandler,
  createAnnouncementHandler,
  listAnnouncementsHandler,
  publishAnnouncementHandler,
  updateAnnouncementHandler,
} from './announcements.controller.js';

// Mounted at /api/v1/announcements (app.ts). The Owner's; tenants read GET /me/announcements.
export const announcementsRouter = Router();

announcementsRouter.use(requireAuth, requireRole('OWNER'));

announcementsRouter.get('/', listAnnouncementsHandler);
announcementsRouter.post('/', createAnnouncementHandler);
announcementsRouter.patch('/:id', updateAnnouncementHandler);
announcementsRouter.post('/:id/publish', publishAnnouncementHandler);
announcementsRouter.post('/:id/archive', archiveAnnouncementHandler);
