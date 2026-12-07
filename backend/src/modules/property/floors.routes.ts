import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { updateFloorHandler } from './floors.controller.js';

// Mounted at /api/v1/floors (app.ts). Owner-only. Archive, unarchive and delete come in
// piece 10; flats under a floor in piece 9.
export const floorsRouter = Router();

floorsRouter.use(requireAuth, requireRole('OWNER'));

floorsRouter.patch('/:id', updateFloorHandler);
