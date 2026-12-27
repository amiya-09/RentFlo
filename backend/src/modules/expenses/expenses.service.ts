import type { Prisma } from '../../../generated/prisma/client.js';
import type { ExpenseCategory, OutgoingPaymentMethod } from '../../../generated/prisma/enums.js';
import { AppError, notFound, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { toDateOnly } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { ownerToday } from '../../lib/today.js';
import { resolvePlace } from './expenses.place.js';
import type {
  CreateExpenseBody,
  ListExpensesQuery,
  UpdateExpenseBody,
} from './expenses.schemas.js';

// What the Owner spends (SPEC rule 7, ARCHITECTURE §5 "Expenses"). Owner-only. An expense is
// never deleted: a wrong one is voided with a reason and stays out of every total.

const expenseSelect = {
  id: true,
  category: true,
  amountPaise: true,
  incurredOn: true,
  description: true,
  payee: true,
  paymentMethod: true,
  voidedAt: true,
  voidReason: true,
  createdAt: true,
  updatedAt: true,
  building: { select: { id: true, name: true } },
  flat: { select: { id: true, number: true } },
  maintenanceRequest: { select: { id: true, number: true, title: true } },
} satisfies Prisma.ExpenseSelect;

type ExpenseRow = Prisma.ExpenseGetPayload<{ select: typeof expenseSelect }>;

export interface ExpenseView {
  id: string;
  category: ExpenseCategory;
  amountPaise: number;
  incurredOn: string; // YYYY-MM-DD
  description: string;
  payee: string | null;
  paymentMethod: OutgoingPaymentMethod;
  building: { id: string; name: string } | null; // all three null: the whole business
  flat: { id: string; number: string } | null;
  maintenanceRequest: { id: string; number: number; title: string } | null;
  voidedAt: Date | null;
  voidReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  allowedActions: ('EDIT' | 'VOID')[];
}

function toExpenseView(row: ExpenseRow): ExpenseView {
  const { building, flat, maintenanceRequest: request } = row;
  return {
    id: row.id,
    category: row.category,
    amountPaise: row.amountPaise,
    incurredOn: toDateOnly(row.incurredOn),
    description: row.description,
    payee: row.payee,
    paymentMethod: row.paymentMethod,
    building: building === null ? null : { id: building.id, name: building.name },
    flat: flat === null ? null : { id: flat.id, number: flat.number },
    maintenanceRequest:
      request === null ? null : { id: request.id, number: request.number, title: request.title },
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    allowedActions: row.voidedAt === null ? ['EDIT', 'VOID'] : [],
  };
}

export function expenseWhere(
  query: Omit<ListExpensesQuery, 'limit' | 'cursor'>,
): Prisma.ExpenseWhereInput {
  const { from, to, includeVoided, ...exact } = query; // Prisma ignores the undefined ones
  return {
    ...exact,
    incurredOn: { gte: from, lte: to },
    ...(includeVoided ? {} : { voidedAt: null }),
  };
}

// Newest entry first.
export async function listExpenses({
  limit,
  cursor,
  ...filters
}: ListExpensesQuery): Promise<Page<ExpenseView>> {
  const rows = await prisma.expense.findMany({
    where: { AND: [expenseWhere(filters), pageWhere(cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: expenseSelect,
  });
  const page = toPage(rows, limit);
  return { items: page.items.map(toExpenseView), nextCursor: page.nextCursor };
}

export async function getExpense(id: string): Promise<ExpenseView> {
  const row = await prisma.expense.findUnique({ where: { id }, select: expenseSelect });
  if (row === null) {
    throw notFound('Expense');
  }
  return toExpenseView(row);
}

// The columns an edit can change, as the audit log keeps them (SPEC rule 8).
const editable = {
  category: true,
  amountPaise: true,
  incurredOn: true,
  description: true,
  payee: true,
  paymentMethod: true,
  buildingId: true,
  flatId: true,
  maintenanceRequestId: true,
} satisfies Prisma.ExpenseSelect;

type Editable = Prisma.ExpenseGetPayload<{ select: typeof editable }>;

function forAudit(expense: Editable) {
  return { ...expense, incurredOn: toDateOnly(expense.incurredOn) };
}

async function refuseFutureDay(tx: Prisma.TransactionClient, incurredOn: Date): Promise<void> {
  const today = await ownerToday(tx);
  if (incurredOn > today) {
    throw validationFailed([
      {
        path: ['incurredOn'],
        message: `The date can't be after today (${toDateOnly(today)}).`,
      },
    ]);
  }
}

// The expense this requestId already recorded, or null. The same id with another amount, day or
// text is a different expense, and is refused rather than answered with the first one.
async function findRecorded(body: CreateExpenseBody): Promise<string | null> {
  const stored = await prisma.expense.findUnique({ where: { requestId: body.requestId } });
  if (stored === null) {
    return null;
  }
  if (
    stored.amountPaise !== body.amountPaise ||
    stored.category !== body.category ||
    stored.description !== body.description ||
    stored.incurredOn.getTime() !== body.incurredOn.getTime()
  ) {
    throw validationFailed([
      {
        path: ['requestId'],
        message:
          'This form was already used to record a different expense. Reload it and try again.',
      },
    ]);
  }
  return stored.id;
}

export async function createExpense(
  body: CreateExpenseBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ expense: ExpenseView; created: boolean }> {
  const { requestId, buildingId, flatId, maintenanceRequestId, ...details } = body;
  const before = await findRecorded(body);
  if (before !== null) {
    return { expense: await getExpense(before), created: false };
  }
  try {
    const id = await prisma.$transaction(async (tx) => {
      const place = await resolvePlace(tx, {
        buildingId: buildingId ?? null,
        flatId: flatId ?? null,
        maintenanceRequestId: maintenanceRequestId ?? null,
      });
      await refuseFutureDay(tx, details.incurredOn);
      const expense = await tx.expense.create({
        data: { requestId, ...details, ...place },
        select: { id: true, ...editable },
      });
      const { id: entityId, ...after } = expense;
      await recordAudit(tx, {
        actorType: claims.role,
        actorUserId: claims.userId,
        ip,
        action: 'EXPENSE_CREATED',
        entityType: 'EXPENSE',
        entityId,
        after: forAudit(after),
      });
      return entityId;
    });
    return { expense: await getExpense(id), created: true };
  } catch (err) {
    // Two tries at the same moment: the unique index let one of them through.
    if (uniqueViolationIndex(err) === 'Expense_requestId_key') {
      const id = await findRecorded(body);
      if (id !== null) {
        return { expense: await getExpense(id), created: false };
      }
    }
    throw err;
  }
}

// Locks the expense and refuses a voided one. FOR NO KEY UPDATE, not FOR UPDATE: a building being
// deleted checks its foreign keys against this row while holding the Building, and an edit may be
// waiting for that Building (resolvePlace).
async function lockLiveExpense(tx: Prisma.TransactionClient, id: string): Promise<Editable> {
  await tx.$queryRaw`SELECT id FROM "Expense" WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  const row = await tx.expense.findUnique({
    where: { id },
    select: { ...editable, voidedAt: true },
  });
  if (row === null) {
    throw notFound('Expense');
  }
  const { voidedAt, ...expense } = row;
  if (voidedAt !== null) {
    throw new AppError(409, "This expense is void, so it can't be changed.", 'INVALID_STATUS');
  }
  return expense;
}

export async function updateExpense(
  id: string,
  body: UpdateExpenseBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<ExpenseView> {
  await prisma.$transaction(async (tx) => {
    const before = await lockLiveExpense(tx, id);
    // Only when it's being changed: an older expense must not be refused for its own day or place.
    if (body.incurredOn !== undefined) {
      await refuseFutureDay(tx, body.incurredOn);
    }
    const moves =
      body.buildingId !== undefined ||
      body.flatId !== undefined ||
      body.maintenanceRequestId !== undefined;
    const place = moves ? await resolvePlace(tx, placeAfter(before, body)) : {};
    const after = await tx.expense.update({
      where: { id },
      data: { ...body, ...place },
      select: editable,
    });
    // SPEC rule 7: every edit is audited, with only what changed. Nothing changed, no row.
    const old = forAudit(before);
    const now = forAudit(after);
    const changed = (Object.keys(editable) as (keyof typeof editable)[]).filter(
      (key) => old[key] !== now[key],
    );
    if (changed.length > 0) {
      const only = (from: typeof old) =>
        Object.fromEntries(changed.map((key) => [key, from[key]] as const));
      await recordAudit(tx, {
        actorType: claims.role,
        actorUserId: claims.userId,
        ip,
        action: 'EXPENSE_UPDATED',
        entityType: 'EXPENSE',
        entityId: id,
        before: only(old),
        after: only(now),
      });
    }
  });
  return getExpense(id);
}

// What the expense would be for after this edit, before anything missing is filled in. A new flat
// or request brings its own building, unless the form names one too.
function placeAfter(before: Editable, body: UpdateExpenseBody) {
  const flatId = body.flatId === undefined ? before.flatId : body.flatId;
  const maintenanceRequestId =
    body.maintenanceRequestId === undefined
      ? before.maintenanceRequestId
      : body.maintenanceRequestId;
  // `??` would treat a building cleared with null like one left out, so undefined is checked.
  const brings = (body.flatId ?? body.maintenanceRequestId ?? null) !== null;
  const buildingId =
    body.buildingId !== undefined ? body.buildingId : brings ? null : before.buildingId;
  if (body.buildingId === null && (flatId !== null || maintenanceRequestId !== null)) {
    throw validationFailed([
      { path: ['buildingId'], message: 'Clear the flat and the maintenance request too.' },
    ]);
  }
  return { buildingId, flatId, maintenanceRequestId };
}

export async function voidExpense(
  id: string,
  reason: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<ExpenseView> {
  await prisma.$transaction(async (tx) => {
    const { amountPaise } = await lockLiveExpense(tx, id);
    await tx.expense.update({ where: { id }, data: { voidedAt: new Date(), voidReason: reason } });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      ip,
      action: 'EXPENSE_VOIDED',
      entityType: 'EXPENSE',
      entityId: id,
      before: { amountPaise },
      reason,
    });
  });
  return getExpense(id);
}
