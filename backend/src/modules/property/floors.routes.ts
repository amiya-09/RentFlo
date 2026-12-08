import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { archiveFloorHandler, unarchiveFloorHandler } from './archival.controller.js';
import { createFlatHandler, updateFloorHandler } from './floors.controller.js';

// Mounted at /api/v1/floors (app.ts). Owner-only. Flats are created through their floor
// (/floors/:id/flats), like floors through their building; a single flat is read and
// changed at /flats/:id (flats.routes.ts). Hard delete comes in piece 10b.
export const floorsRouter = Router();

floorsRouter.use(requireAuth, requireRole('OWNER'));

floorsRouter.patch('/:id', updateFloorHandler);
floorsRouter.post('/:id/flats', createFlatHandler);
floorsRouter.post('/:id/archive', archiveFloorHandler); // cascades to its flats
floorsRouter.post('/:id/unarchive', unarchiveFloorHandler);
