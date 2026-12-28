import { Router } from 'express';
import { limitOwnerUploads } from '../../middleware/limitPerUser.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  archiveDocumentHandler,
  createDocumentHandler,
  getDocumentLinkHandler,
  listDocumentsHandler,
  signUploadHandler,
  updateDocumentHandler,
} from './documents.controller.js';

// Mounted at /api/v1/documents (app.ts). The Owner's; tenants use /me/documents.
export const documentsRouter = Router();

documentsRouter.use(requireAuth, requireRole('OWNER'));

documentsRouter.get('/', listDocumentsHandler);
documentsRouter.post('/', limitOwnerUploads, createDocumentHandler);
documentsRouter.post('/upload-signature', signUploadHandler);
documentsRouter.get('/:id/url', getDocumentLinkHandler);
documentsRouter.patch('/:id', updateDocumentHandler);
documentsRouter.post('/:id/archive', archiveDocumentHandler);
