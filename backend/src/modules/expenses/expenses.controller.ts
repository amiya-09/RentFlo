import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import {
  createExpenseBodySchema,
  listExpensesQuerySchema,
  updateExpenseBodySchema,
  voidExpenseBodySchema,
} from './expenses.schemas.js';
import {
  createExpense,
  getExpense,
  listExpenses,
  updateExpense,
  voidExpense,
} from './expenses.service.js';

export async function listExpensesHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listExpenses(listExpensesQuerySchema.parse(req.query)));
}

// 201 { expense, created: true }, or 200 with false when this form was sent before.
export async function createExpenseHandler(req: Request, res: Response): Promise<void> {
  const body = createExpenseBodySchema.parse(req.body);
  const result = await createExpense(body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

export async function getExpenseHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ expense: await getExpense(parseIdParam(req.params, 'Expense')) });
}

export async function updateExpenseHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Expense');
  const body = updateExpenseBodySchema.parse(req.body);
  res.status(200).json({ expense: await updateExpense(id, body, getAuth(req), clientIp(req)) });
}

export async function voidExpenseHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Expense');
  const { reason } = voidExpenseBodySchema.parse(req.body);
  res.status(200).json({ expense: await voidExpense(id, reason, getAuth(req), clientIp(req)) });
}
