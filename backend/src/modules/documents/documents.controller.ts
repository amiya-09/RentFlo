import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import type { Me } from '../maintenance/myMaintenance.service.js';
import type { FileLink } from './documents.links.js';
import {
  attachPhotoBodySchema,
  createDocumentBodySchema,
  listDocumentsQuerySchema,
  listMyDocumentsQuerySchema,
  myUploadSignatureBodySchema,
  updateDocumentBodySchema,
  uploadSignatureBodySchema,
} from './documents.schemas.js';
import {
  archiveDocument,
  createDocument,
  getDocumentLink,
  listDocuments,
  signDocumentUpload,
  updateDocument,
} from './documents.service.js';
import {
  attachMyPhoto,
  getMyDocumentLink,
  listMyDocuments,
  signMyPhotoUpload,
} from './myDocuments.service.js';

const idOf = (req: Request) => parseIdParam(req.params, 'Document');

// Signatures and links work for whoever has them, so no browser or proxy may keep a copy.
function sendPrivate(res: Response, body: object): void {
  res.status(200).set('Cache-Control', 'no-store').json(body);
}

const sendLink = (res: Response, { url, expiresAt }: FileLink) =>
  sendPrivate(res, { url, expiresAt });

// ── The Owner ──

export async function signUploadHandler(req: Request, res: Response): Promise<void> {
  const body = uploadSignatureBodySchema.parse(req.body);
  sendPrivate(res, { upload: await signDocumentUpload(body, getAuth(req).userId) });
}

export async function createDocumentHandler(req: Request, res: Response): Promise<void> {
  const body = createDocumentBodySchema.parse(req.body);
  res.status(201).json({ document: await createDocument(body, getAuth(req).userId) });
}

export async function listDocumentsHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listDocuments(listDocumentsQuerySchema.parse(req.query)));
}

export async function getDocumentLinkHandler(req: Request, res: Response): Promise<void> {
  sendLink(res, await getDocumentLink(idOf(req)));
}

export async function updateDocumentHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const body = updateDocumentBodySchema.parse(req.body);
  res.status(200).json({ document: await updateDocument(id, body) });
}

export async function archiveDocumentHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ document: await archiveDocument(idOf(req)) });
}

// ── The tenants (/me) ──

function meOf(req: Request): Me {
  return { tenantId: getTenantId(req), userId: getAuth(req).userId };
}

export async function listMyDocumentsHandler(req: Request, res: Response): Promise<void> {
  const query = listMyDocumentsQuerySchema.parse(req.query);
  res.status(200).json(await listMyDocuments(meOf(req), query));
}

export async function getMyDocumentLinkHandler(req: Request, res: Response): Promise<void> {
  sendLink(res, await getMyDocumentLink(meOf(req), idOf(req)));
}

export async function signMyUploadHandler(req: Request, res: Response): Promise<void> {
  const { maintenanceRequestId } = myUploadSignatureBodySchema.parse(req.body);
  sendPrivate(res, { upload: await signMyPhotoUpload(meOf(req), maintenanceRequestId) });
}

// Answers with the whole request, as every write on one does.
export async function attachMyPhotoHandler(req: Request, res: Response): Promise<void> {
  const requestId = parseIdParam(req.params, 'Request');
  const body = attachPhotoBodySchema.parse(req.body);
  res.status(201).json({ request: await attachMyPhoto(meOf(req), requestId, body) });
}
