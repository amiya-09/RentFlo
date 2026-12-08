import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { createLeaseBodySchema, listLeasesQuerySchema } from './leases.schemas.js';
import { createLease, getLease, listLeases } from './leases.service.js';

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
