import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { archiveBuildingHandler, unarchiveBuildingHandler } from './archival.controller.js';
import { deleteBuildingHandler } from './deletion.controller.js';
import {
  createBuildingHandler,
  createFloorHandler,
  getBuildingHandler,
  listBuildingsHandler,
  listFloorsHandler,
  updateBuildingHandler,
} from './buildings.controller.js';

// Mounted at /api/v1/buildings (app.ts). Owner-only, guarded on the whole router like
// /tenants. Floors are created and listed through their building (/buildings/:id/floors);
// a single floor is changed at /floors/:id (floors.routes.ts).
export const buildingsRouter = Router();

buildingsRouter.use(requireAuth, requireRole('OWNER'));

buildingsRouter.get('/', listBuildingsHandler);
buildingsRouter.post('/', createBuildingHandler);
buildingsRouter.get('/:id', getBuildingHandler);
buildingsRouter.patch('/:id', updateBuildingHandler);
buildingsRouter.get('/:id/floors', listFloorsHandler);
buildingsRouter.post('/:id/floors', createFloorHandler);
buildingsRouter.post('/:id/archive', archiveBuildingHandler); // cascades (archival.service.ts)
buildingsRouter.post('/:id/unarchive', unarchiveBuildingHandler);
buildingsRouter.delete('/:id', deleteBuildingHandler); // cascades through empty children
