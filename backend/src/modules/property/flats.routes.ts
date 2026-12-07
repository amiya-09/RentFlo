import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { getFlatHandler, listFlatsHandler, updateFlatHandler } from './flats.controller.js';

// Mounted at /api/v1/flats (app.ts). Owner-only. A flat is created through its floor
// (POST /floors/:id/flats); archive, unarchive and delete come in piece 10.
export const flatsRouter = Router();

flatsRouter.use(requireAuth, requireRole('OWNER'));

flatsRouter.get('/', listFlatsHandler);
flatsRouter.get('/:id', getFlatHandler);
flatsRouter.patch('/:id', updateFlatHandler);
