import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { getSettingsHandler, updateSettingsHandler } from './settings.controller.js';

// Mounted at /api/v1/settings (app.ts). Owner-only, guarded on the whole router.
export const settingsRouter = Router();

settingsRouter.use(requireAuth, requireRole('OWNER'));

settingsRouter.get('/', getSettingsHandler);
settingsRouter.patch('/', updateSettingsHandler);
