import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { deductFromDeposit } from './deposits.deduct.js';
import { deductBodySchema, listDepositsQuerySchema } from './deposits.schemas.js';
import { getDeposit, listDeposits } from './deposits.service.js';
import { settleDeposit } from './deposits.settle.js';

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
