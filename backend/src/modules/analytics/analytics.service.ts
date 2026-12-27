import { Prisma } from '../../../generated/prisma/client.js';
import type { ExpenseCategory } from '../../../generated/prisma/enums.js';
import { validationFailed } from '../../lib/AppError.js';
import { analyticsVersion, cached } from '../../lib/analyticsCache.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import {
  addMonths,
  firstDayOfMonth,
  lastDayOfMonth,
  toDateOnly,
  toMonthString,
  todayIn,
} from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import type { RangeQuery, SummaryQuery, TrendQuery } from './analytics.schemas.js';
import {
  readBilled,
  readCash,
  readExpenses,
  readHeldChange,
  readIncome,
  sumPaise,
  type CashEntry,
  type IncomeEntry,
} from './money.js';
import {
  percentLet,
  readOccupancy,
  sumDays,
  type FlatDays,
  type FlatOccupancy,
} from './occupancy.js';
import { isWithin, monthOf, type Period } from './period.js';

// GET /analytics/… (group H): the Owner's figures. Amounts in paise, days in the Owner's calendar.

// Everything a figure is read with: one snapshot of the database, one "today", one time zone.
export interface Snapshot {
  db: Prisma.TransactionClient;
  today: Date;
  timezone: string;
}

// REPEATABLE READ: all the queries of one answer see the database at one moment. Otherwise a
// payment recorded between two of them would be in the cash and not in the income.
export function inSnapshot<T>(
  { today, timezone }: Omit<Snapshot, 'db'>,
  read: (snapshot: Snapshot) => Promise<T>,
): Promise<T> {
  return prisma.$transaction((db) => read({ db, today, timezone }), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

export async function ownerClock(): Promise<Omit<Snapshot, 'db'>> {
  const { timezone } = await readBillingSettings(prisma);
  return { timezone, today: todayIn(timezone, new Date()) };
}

// One answer, from the cache or read now. The order matters: the version first, then everything
// else. If a write commits after this line, it replaces the version, and what we store below
// lands under the old one, where nobody looks.
//
// Today is part of the key: at midnight the figures change (overdue, days let, "this month")
// although nothing is written. The Owner's time zone needn't be: changing it is a write.
async function answer<T>(
  name: string,
  query: object,
  read: (snapshot: Snapshot) => Promise<T>,
): Promise<T> {
  const version = await analyticsVersion();
  const clock = await ownerClock();
  const key = `${toDateOnly(clock.today)}:${name}:${JSON.stringify(query)}`;
  return cached(version, key, () => inSnapshot(clock, read));
}

export function periodFor({ from, to }: RangeQuery, today: Date): Period {
  return from === undefined || to === undefined
    ? { from: firstDayOfMonth(today), to: today }
    : { from, to };
}

const labelsOf = ({ from, to }: Period) => ({ from: toDateOnly(from), to: toDateOnly(to) });

// ── Summary of a month ──

export interface CashSummary {
  receivedPaise: number; // payments, less those reversed this month
  rentAndChargesPaise: number; // the three parts of it
  depositsPaise: number;
  creditPaise: number;
  refundedPaise: number; // paid back to tenants, as a positive number
}

export interface IncomeSummary {
  totalPaise: number;
  rentPaise: number;
  chargesPaise: number;
  creditNotesPaise: number; // 0 or negative: only the part that became lease credit
}

export interface AnalyticsSummary {
  month: string; // "2026-12"
  billedPaise: number;
  creditNotesPaise: number; // every credit note issued this month, whole
  cash: CashSummary;
  income: IncomeSummary;
  expensesPaise: number;
  netPaise: number; // income − expenses
  // How much more the Owner holds for tenants than when the month began:
  // cash.received − cash.refunded = income.total + held.credit + held.deposits.
  heldChange: { creditPaise: number; depositsPaise: number };
  occupancy: FlatDays & { percent: number | null }; // so far, for the current month
  // As of now, whichever month was asked for: what a past month was owed then isn't stored.
  outstanding: { rentAndChargesPaise: number; depositsPaise: number; overduePaise: number };
}

export function cashSummary(entries: readonly CashEntry[]): CashSummary {
  const received = entries.filter(({ kind }) => kind === 'RECEIVED');
  const total = (field: 'rentAndChargesPaise' | 'depositsPaise' | 'creditPaise') =>
    received.reduce((sum, entry) => sum + entry[field], 0);
  const refunded = sumPaise(entries.filter(({ kind }) => kind === 'REFUNDED'));
  return {
    receivedPaise: sumPaise(received),
    rentAndChargesPaise: total('rentAndChargesPaise'),
    depositsPaise: total('depositsPaise'),
    creditPaise: total('creditPaise'),
    refundedPaise: refunded === 0 ? 0 : -refunded, // −0 isn't 0 in JavaScript
  };
}

export function incomeSummary(entries: readonly IncomeEntry[]): IncomeSummary {
  const of = (kind: IncomeEntry['kind']) => sumPaise(entries.filter((e) => e.kind === kind));
  return {
    totalPaise: sumPaise(entries),
    rentPaise: of('RENT'),
    chargesPaise: of('CHARGE'),
    creditNotesPaise: of('CREDIT_NOTE'),
  };
}

async function readOutstanding({ db, today }: Snapshot): Promise<AnalyticsSummary['outstanding']> {
  const unpaid = await db.invoice.findMany({
    where: { status: { in: [...UNPAID_INVOICE_STATUSES] } },
    select: { type: true, totalPaise: true, paidPaise: true, dueDate: true },
  });
  const owed = unpaid.map((row) => ({ ...row, amountPaise: row.totalPaise - row.paidPaise }));
  return {
    rentAndChargesPaise: sumPaise(owed.filter(({ type }) => type !== 'DEPOSIT')),
    depositsPaise: sumPaise(owed.filter(({ type }) => type === 'DEPOSIT')),
    overduePaise: sumPaise(owed.filter(({ dueDate }) => dueDate < today)),
  };
}

async function readSummary(snapshot: Snapshot, month: Date): Promise<AnalyticsSummary> {
  const { db, timezone } = snapshot;
  const period = monthOf(month);
  // One after the other: a transaction is one connection, which runs one query at a time.
  const income = incomeSummary(await readIncome(db, period, timezone));
  const expensesPaise = sumPaise(await readExpenses(db, period));
  const notes = await db.creditTransaction.aggregate({
    where: { type: 'CREDIT_NOTE', occurredOn: { gte: period.from, lte: period.to } },
    _sum: { amountPaise: true },
  });
  const days = sumDays(await readOccupancy(db, period, snapshot));
  return {
    month: toMonthString(month),
    billedPaise: sumPaise(await readBilled(db, period)),
    creditNotesPaise: notes._sum.amountPaise ?? 0,
    cash: cashSummary(await readCash(db, period, timezone)),
    income,
    expensesPaise,
    netPaise: income.totalPaise - expensesPaise,
    heldChange: await readHeldChange(db, period),
    occupancy: { ...days, percent: percentLet(days) },
    outstanding: await readOutstanding(snapshot),
  };
}

export async function getSummary({ month }: SummaryQuery): Promise<AnalyticsSummary> {
  return answer('summary', { month }, async (snapshot) => {
    const thisMonth = firstDayOfMonth(snapshot.today);
    if (month !== undefined && month > thisMonth) {
      throw validationFailed([{ path: ['month'], message: "That month hasn't started yet." }]);
    }
    return readSummary(snapshot, month ?? thisMonth);
  });
}

// ── Month by month ──

export interface TrendMonth {
  month: string;
  billedPaise: number;
  receivedPaise: number;
  refundedPaise: number;
  incomePaise: number;
  expensesPaise: number;
}

export interface MonthMoney {
  month: Date;
  billedPaise: number;
  cash: CashSummary;
  income: IncomeSummary;
  expensesPaise: number;
}

// Each calendar month the period touches, with only its days inside the period. Read once for
// the whole period and then sorted into months, rather than five queries per month.
export async function readMonths(
  { db, timezone }: Snapshot,
  period: Period,
): Promise<MonthMoney[]> {
  const billed = await readBilled(db, period);
  const cash = await readCash(db, period, timezone);
  const income = await readIncome(db, period, timezone);
  const expenses = await readExpenses(db, period);
  const months: MonthMoney[] = [];
  for (let month = firstDayOfMonth(period.from); month <= period.to; month = addMonths(month, 1)) {
    const within = <E extends { day: Date }>(entries: E[]): E[] =>
      entries.filter(({ day }) => isWithin(day, monthOf(month)));
    months.push({
      month,
      billedPaise: sumPaise(within(billed)),
      cash: cashSummary(within(cash)),
      income: incomeSummary(within(income)),
      expensesPaise: sumPaise(within(expenses)),
    });
  }
  return months;
}

export async function getTrend({ months }: TrendQuery): Promise<{ months: TrendMonth[] }> {
  return answer('trend', { months }, async (snapshot) => {
    const thisMonth = firstDayOfMonth(snapshot.today);
    const period = { from: addMonths(thisMonth, 1 - months), to: lastDayOfMonth(thisMonth) };
    const rows = await readMonths(snapshot, period);
    return {
      months: rows.map(({ month, billedPaise, cash, income, expensesPaise }) => ({
        month: toMonthString(month),
        billedPaise,
        receivedPaise: cash.receivedPaise,
        refundedPaise: cash.refundedPaise,
        incomePaise: income.totalPaise,
        expensesPaise,
      })),
    };
  });
}

// ── Occupancy ──

export interface BuildingOccupancy extends FlatDays {
  building: { id: string; name: string };
  flats: number; // those that could be let for at least a day
  percent: number | null;
}

export interface OccupancyView {
  from: string;
  to: string; // days after today aren't counted
  total: FlatDays & { percent: number | null };
  buildings: BuildingOccupancy[];
}

export function byBuilding(flats: readonly FlatOccupancy[]): BuildingOccupancy[] {
  const buildings = new Map(flats.map(({ building }) => [building.id, building]));
  return [...buildings.values()].map((building) => {
    const own = flats.filter((flat) => flat.building.id === building.id);
    const days = sumDays(own);
    return { building, flats: own.length, ...days, percent: percentLet(days) };
  });
}

export async function getOccupancy(query: RangeQuery): Promise<OccupancyView> {
  return answer('occupancy', query, async (snapshot) => {
    const period = periodFor(query, snapshot.today);
    const flats = await readOccupancy(snapshot.db, period, snapshot);
    const days = sumDays(flats);
    return {
      ...labelsOf(period),
      total: { ...days, percent: percentLet(days) },
      buildings: byBuilding(flats),
    };
  });
}

// ── Expenses by category ──

export interface CategoryTotal {
  category: ExpenseCategory;
  amountPaise: number;
  count: number;
}

// The largest first. A category with nothing spent isn't listed.
export function byCategory(
  expenses: readonly { category: ExpenseCategory; amountPaise: number }[],
): CategoryTotal[] {
  const totals = new Map<ExpenseCategory, CategoryTotal>();
  for (const { category, amountPaise } of expenses) {
    const total = totals.get(category) ?? { category, amountPaise: 0, count: 0 };
    total.amountPaise += amountPaise;
    total.count += 1;
    totals.set(category, total);
  }
  return [...totals.values()].sort((a, b) => b.amountPaise - a.amountPaise);
}

export interface ExpensesBreakdown {
  from: string;
  to: string;
  totalPaise: number;
  categories: CategoryTotal[];
}

export async function getExpensesBreakdown(query: RangeQuery): Promise<ExpensesBreakdown> {
  return answer('expenses', query, async (snapshot) => {
    const period = periodFor(query, snapshot.today);
    const expenses = await readExpenses(snapshot.db, period);
    return {
      ...labelsOf(period),
      totalPaise: sumPaise(expenses),
      categories: byCategory(expenses),
    };
  });
}
