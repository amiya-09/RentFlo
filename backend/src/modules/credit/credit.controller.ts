import type { Request, Response } from 'express';
import { pageQuerySchema } from '../../lib/pagination.js';
import { parseIdParam } from '../../lib/validation.js';
import { getLeaseCredit } from './credit.service.js';

// 200 { balancePaise, items, nextCursor }, newest first.
export async function getLeaseCreditHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease'); // malformed or unknown → 404
  const query = pageQuerySchema.parse(req.query);
  res.status(200).json(await getLeaseCredit(leaseId, query));
}
