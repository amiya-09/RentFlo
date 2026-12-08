import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { archiveFlatHandler, unarchiveFlatHandler } from './archival.controller.js';
import { getFlatHandler, listFlatsHandler, updateFlatHandler } from './flats.controller.js';

// Mounted at /api/v1/flats (app.ts). Owner-only. A flat is created through its floor
// (POST /floors/:id/flats); hard delete comes in piece 10b.
export const flatsRouter = Router();

flatsRouter.use(requireAuth, requireRole('OWNER'));

flatsRouter.get('/', listFlatsHandler);
flatsRouter.get('/:id', getFlatHandler);
flatsRouter.patch('/:id', updateFlatHandler);
flatsRouter.post('/:id/archive', archiveFlatHandler);
flatsRouter.post('/:id/unarchive', unarchiveFlatHandler);
