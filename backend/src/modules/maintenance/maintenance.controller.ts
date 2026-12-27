import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import {
  createMyRequestBodySchema,
  createRequestBodySchema,
  listMyRequestsQuerySchema,
  listRequestsQuerySchema,
  noteBodySchema,
  reasonBodySchema,
  startBodySchema,
  updateRequestBodySchema,
  withdrawBodySchema,
} from './maintenance.schemas.js';
import {
  closeRequest,
  commentAsOwner,
  createRequest,
  getRequest,
  listRequests,
  rejectRequest,
  resolveRequest,
  startRequest,
  updateRequest,
} from './maintenance.service.js';
import {
  commentOnMyRequest,
  confirmMyRequest,
  createMyRequest,
  getMyRequest,
  listMyRequests,
  reopenMyRequest,
  withdrawMyRequest,
  type Me,
} from './myMaintenance.service.js';

// Every write answers with the whole request, so the page needs no second call. 201 for a new
// request, 200 with `created: false` when the same form was sent before.

const idOf = (req: Request) => parseIdParam(req.params, 'Request');

// A POST without a body has none at all; every body here is an object, sometimes an empty one.
const bodyOf = (req: Request): unknown => req.body ?? {};

// ── The Owner ──

export async function listRequestsHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listRequests(listRequestsQuerySchema.parse(req.query)));
}

export async function createRequestHandler(req: Request, res: Response): Promise<void> {
  const result = await createRequest(createRequestBodySchema.parse(bodyOf(req)), getAuth(req));
  res.status(result.created ? 201 : 200).json(result);
}

export async function getRequestHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ request: await getRequest(idOf(req)) });
}

export async function updateRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const body = updateRequestBodySchema.parse(bodyOf(req));
  res.status(200).json({ request: await updateRequest(id, body) });
}

export async function startRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const body = startBodySchema.parse(bodyOf(req));
  res.status(200).json({ request: await startRequest(id, body, getAuth(req)) });
}

export async function resolveRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const { note } = noteBodySchema.parse(bodyOf(req));
  res.status(200).json({ request: await resolveRequest(id, note, getAuth(req)) });
}

export async function rejectRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const { reason } = reasonBodySchema.parse(bodyOf(req));
  res.status(200).json({ request: await rejectRequest(id, reason, getAuth(req)) });
}

export async function closeRequestHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ request: await closeRequest(idOf(req), getAuth(req)) });
}

export async function commentHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const { note } = noteBodySchema.parse(bodyOf(req));
  res.status(201).json({ request: await commentAsOwner(id, note, getAuth(req)) });
}

// ── The tenants (/me) ──

function meOf(req: Request): Me {
  return { tenantId: getTenantId(req), userId: getAuth(req).userId };
}

export async function listMyRequestsHandler(req: Request, res: Response): Promise<void> {
  const query = listMyRequestsQuerySchema.parse(req.query);
  res.status(200).json(await listMyRequests(meOf(req), query));
}

export async function createMyRequestHandler(req: Request, res: Response): Promise<void> {
  const result = await createMyRequest(meOf(req), createMyRequestBodySchema.parse(bodyOf(req)));
  res.status(result.created ? 201 : 200).json(result);
}

export async function getMyRequestHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ request: await getMyRequest(meOf(req), idOf(req)) });
}

export async function withdrawMyRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const { reason } = withdrawBodySchema.parse(bodyOf(req));
  res.status(200).json({ request: await withdrawMyRequest(meOf(req), id, reason) });
}

export async function confirmMyRequestHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ request: await confirmMyRequest(meOf(req), idOf(req)) });
}

export async function reopenMyRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const { reason } = reasonBodySchema.parse(bodyOf(req));
  res.status(200).json({ request: await reopenMyRequest(meOf(req), id, reason) });
}

export async function commentOnMyRequestHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const { note } = noteBodySchema.parse(bodyOf(req));
  res.status(201).json({ request: await commentOnMyRequest(meOf(req), id, note) });
}
