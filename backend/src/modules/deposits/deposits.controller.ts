import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { refundBodySchema, reverseRefundBodySchema } from '../refunds/refunds.schemas.js';
import { deductFromDeposit } from './deposits.deduct.js';
import { refundFromDeposit, reverseDepositRefund } from './deposits.refund.js';
import { deductBodySchema, listDepositsQuerySchema } from './deposits.schemas.js';
import { getDeposit, listDeposits } from './deposits.service.js';
import { settleDeposit } from './deposits.settle.js';
import { getMyDeposit } from './myDeposits.service.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// GET /deposits. 200 { items, nextCursor }, oldest first.
export async function listDepositsHandler(req: Request, res: Response): Promise<void> {
  const query = listDepositsQuerySchema.parse(req.query);
  res.status(200).json(await listDeposits(query));
}

// GET /deposits/:id. 200 { deposit }: the settlement screen.
export async function getDepositHandler(req: Request, res: Response): Promise<void> {
  const depositId = parseIdParam(req.params, 'Deposit');
  res.status(200).json({ deposit: await getDeposit(depositId) });
}

// POST /deposits/:id/deductions. 201 { deposit, payment, created: true } when it's made now;
// 200 { …, created: false } when this requestId already made it.
export async function deductHandler(req: Request, res: Response): Promise<void> {
  const depositId = parseIdParam(req.params, 'Deposit');
  const body = deductBodySchema.parse(req.body);
  const result = await deductFromDeposit(depositId, body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// POST /deposits/:id/settle. No body. 200 { deposit, warnings }.
export async function settleHandler(req: Request, res: Response): Promise<void> {
  const depositId = parseIdParam(req.params, 'Deposit');
  res.status(200).json(await settleDeposit(depositId, getAuth(req), clientIp(req)));
}

// POST /deposits/:id/refunds. 201 { deposit, refundId, created: true } when it's made now;
// 200 { …, created: false } when this requestId already made it.
export async function refundHandler(req: Request, res: Response): Promise<void> {
  const depositId = parseIdParam(req.params, 'Deposit');
  const body = refundBodySchema.parse(req.body);
  const result = await refundFromDeposit(depositId, body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// POST /deposits/:id/refunds/:refundId/reverse. 200 { deposit }.
export async function reverseRefundHandler(req: Request, res: Response): Promise<void> {
  const depositId = parseIdParam(req.params, 'Deposit');
  const refundId = parseIdParam({ id: req.params.refundId }, 'Refund');
  const body = reverseRefundBodySchema.parse(req.body);
  res
    .status(200)
    .json(await reverseDepositRefund(depositId, refundId, body, getAuth(req), clientIp(req)));
}

// ── Tenant portal (/me) ──

// GET /me/leases/:id/deposit. 200 { deposit }, null when the lease has none.
export async function getMyDepositHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json({ deposit: await getMyDeposit(getTenantId(req), leaseId) });
}
