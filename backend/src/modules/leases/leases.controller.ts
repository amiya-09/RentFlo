import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import {
  createLeaseBodySchema,
  listLeasesQuerySchema,
  replaceLeaseTenantsBodySchema,
  updateLeaseBodySchema,
} from './leases.schemas.js';
import {
  cancelLease,
  createLease,
  getLease,
  listLeases,
  replaceLeaseTenants,
  updateLease,
} from './leases.service.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// 201 { lease, warnings }
export async function createLeaseHandler(req: Request, res: Response): Promise<void> {
  const body = createLeaseBodySchema.parse(req.body);
  res.status(201).json(await createLease(body, getAuth(req), clientIp(req)));
}

export async function listLeasesHandler(req: Request, res: Response): Promise<void> {
  const query = listLeasesQuerySchema.parse(req.query);
  res.status(200).json(await listLeases(query));
}

export async function getLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease'); // malformed or unknown → 404
  res.status(200).json({ lease: await getLease(leaseId) });
}

// 200 { lease, warnings }. The id is parsed first (malformed → 404), then the body.
export async function updateLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = updateLeaseBodySchema.parse(req.body);
  res.status(200).json(await updateLease(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease, warnings }
export async function replaceLeaseTenantsHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = replaceLeaseTenantsBodySchema.parse(req.body);
  res.status(200).json(await replaceLeaseTenants(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease }. No body.
export async function cancelLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json(await cancelLease(leaseId, getAuth(req), clientIp(req)));
}
