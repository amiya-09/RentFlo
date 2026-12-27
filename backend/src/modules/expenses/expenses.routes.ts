import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  createExpenseHandler,
  getExpenseHandler,
  listExpensesHandler,
  updateExpenseHandler,
  voidExpenseHandler,
} from './expenses.controller.js';

// Mounted at /api/v1/expenses (app.ts). The Owner's alone: tenants never see what repairs cost.
export const expensesRouter = Router();

expensesRouter.use(requireAuth, requireRole('OWNER'));

expensesRouter.get('/', listExpensesHandler);
expensesRouter.post('/', createExpenseHandler);
expensesRouter.get('/:id', getExpenseHandler);
expensesRouter.patch('/:id', updateExpenseHandler);
expensesRouter.post('/:id/void', voidExpenseHandler);
