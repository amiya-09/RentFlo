import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { refundBodySchema, reverseRefundBodySchema } from '../refunds/refunds.schemas.js';
import { refundCredit, reverseCreditRefund } from './credit.refund.js';
import { getLeaseCredit } from './credit.service.js';
import { getMyCredit } from './myCredit.service.js';

// 200 { balancePaise, items, nextCursor }, newest first.
export async function getLeaseCreditHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease'); // malformed or unknown → 404
  const query = pageQuerySchema.parse(req.query);
  res.status(200).json(await getLeaseCredit(leaseId, query));
}

// POST /leases/:id/credit/refunds. 201 { lease, refundId, credit, created: true } when it's
// made now; 200 { …, created: false } when this requestId already made it.
export async function refundCreditHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = refundBodySchema.parse(req.body);
  const result = await refundCredit(leaseId, body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// POST /leases/:id/credit/refunds/:refundId/reverse. 200 { lease, credit }.
export async function reverseCreditRefundHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const refundId = parseIdParam({ id: req.params.refundId }, 'Refund');
  const body = reverseRefundBodySchema.parse(req.body);
  res
    .status(200)
    .json(await reverseCreditRefund(leaseId, refundId, body, getAuth(req), clientIp(req)));
}

// ── Tenant portal (/me) ──

// GET /me/leases/:id/credit. 200 { balancePaise, items, nextCursor }, newest first.
export async function getMyCreditHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const query = pageQuerySchema.parse(req.query);
  res.status(200).json(await getMyCredit(getTenantId(req), leaseId, query));
}
