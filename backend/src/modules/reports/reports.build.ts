import type { OutgoingPaymentMethod, PaymentMethod } from '../../../generated/prisma/enums.js';
import { monthLabel } from '../../lib/dates.js';
import {
  byBuilding,
  byCategory,
  readMonths,
  type MonthMoney,
  type Snapshot,
} from '../analytics/analytics.service.js';
import {
  readCash,
  readExpenses,
  readIncome,
  type CashEntry,
  type ExpenseEntry,
  type IncomeEntry,
  type MoneyEntry,
} from '../analytics/money.js';
import {
  percentLet,
  readOccupancy,
  sumDays,
  type FlatDays,
  type FlatOccupancy,
} from '../analytics/occupancy.js';
import type { Period } from '../analytics/period.js';
import {
  date,
  moneyColumn,
  number,
  percent,
  table,
  text,
  type Column,
  type ReportTable,
} from './reportDocument.js';
import { readTenantRows, type TenantRow } from './reports.tenants.js';

// What each report lists (SPEC "Reports"). The rows are the same entries the analytics add up,
// read by the same functions, so a report's total is the figure on the screen.

export interface ReportContent {
  notes: string[];
  tables: ReportTable[];
}

const METHOD: Record<PaymentMethod | OutgoingPaymentMethod, string> = {
  RAZORPAY: 'Online',
  CASH: 'Cash',
  UPI: 'UPI',
  UPI_DIRECT: 'UPI',
  BANK_TRANSFER: 'Bank transfer',
  CHEQUE: 'Cheque',
  CARD: 'Card',
  CREDIT: 'Credit',
  DEPOSIT_ADJUSTMENT: 'Deposit',
};

const methodName = (method: PaymentMethod | OutgoingPaymentMethod | null) =>
  text(method === null ? null : METHOD[method]);

// "OTHER" → "Other", "PROPERTY_TAX" → "Property tax"
function words(value: string): string {
  const lower = value.replaceAll('_', ' ').toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

const entryColumns: Column<MoneyEntry>[] = [
  { header: 'Date', width: 13, cell: ({ day }) => date(day) },
  { header: 'What', width: 20, cell: ({ what }) => text(what) },
  { header: 'Number', width: 20, cell: ({ document }) => text(document) },
  { header: 'Invoice', width: 18, cell: ({ invoice }) => text(invoice) },
  { header: 'Building', width: 22, cell: ({ building }) => text(building) },
  { header: 'Flat', width: 9, cell: ({ flat }) => text(flat) },
  { header: 'Tenant', width: 24, cell: ({ person }) => text(person) },
];

const monthColumn: Column<MonthMoney> = {
  header: 'Month',
  width: 18,
  cell: ({ month }) => text(monthLabel(month)),
};

async function monthlyCollections(snapshot: Snapshot, period: Period): Promise<ReportContent> {
  const cash = await readCash(snapshot.db, period, snapshot.timezone);
  return {
    notes: [
      'Money received from tenants, deposits included, and money paid back to them. A payment that was undone is taken off on the day it was undone.',
    ],
    tables: [
      table('By month', await readMonths(snapshot, period), [
        monthColumn,
        moneyColumn('Rent and charges billed', 18, (row) => row.billedPaise),
        moneyColumn('Received', 16, (row) => row.cash.receivedPaise),
        moneyColumn('For rent and charges', 18, (row) => row.cash.rentAndChargesPaise),
        moneyColumn('For deposits', 16, (row) => row.cash.depositsPaise),
        moneyColumn('Kept as credit', 16, (row) => row.cash.creditPaise),
        moneyColumn('Paid back', 16, (row) => row.cash.refundedPaise),
      ]),
      table<CashEntry>(
        'Payments',
        cash.filter(({ kind }) => kind === 'RECEIVED'),
        [
          ...entryColumns,
          { header: 'Paid by', width: 14, cell: ({ method }) => methodName(method) },
          moneyColumn('Amount', 16, (row) => row.amountPaise),
        ],
      ),
      table<CashEntry>(
        'Paid back',
        cash.filter(({ kind }) => kind === 'REFUNDED'),
        [
          ...entryColumns.filter(({ header }) => header !== 'Invoice'),
          { header: 'Paid by', width: 14, cell: ({ method }) => methodName(method) },
          moneyColumn('Amount', 16, (row) => -row.amountPaise),
        ],
      ),
    ],
  };
}

async function income(snapshot: Snapshot, period: Period): Promise<ReportContent> {
  return {
    notes: [
      'Rent and charges on the day they were paid, by a payment, by credit or from the deposit. Deposits are not income.',
      'A credit note lowers income only by the part that became credit. That part is income again when the credit pays another invoice.',
      'A payment that was undone is taken off on the day it was undone.',
    ],
    tables: [
      table('By month', await readMonths(snapshot, period), [
        monthColumn,
        moneyColumn('Rent', 18, (row) => row.income.rentPaise),
        moneyColumn('Charges', 18, (row) => row.income.chargesPaise),
        moneyColumn('Credit notes', 18, (row) => row.income.creditNotesPaise),
        moneyColumn('Income', 18, (row) => row.income.totalPaise),
      ]),
      table<IncomeEntry>('Income', await readIncome(snapshot.db, period, snapshot.timezone), [
        ...entryColumns,
        {
          header: 'For',
          width: 12,
          cell: ({ kind }) => text(kind === 'CREDIT_NOTE' ? null : words(kind)),
        },
        moneyColumn('Amount', 16, (row) => row.amountPaise),
      ]),
    ],
  };
}

async function expenses({ db }: Snapshot, period: Period): Promise<ReportContent> {
  const rows = await readExpenses(db, period);
  return {
    notes: ['Voided expenses are left out.'],
    tables: [
      table('By category', byCategory(rows), [
        { header: 'Category', width: 30, cell: ({ category }) => text(words(category)) },
        { header: 'Entries', width: 12, right: true, cell: ({ count }) => number(count) },
        moneyColumn('Amount', 18, (row) => row.amountPaise),
      ]),
      table<ExpenseEntry>('Expenses', rows, [
        { header: 'Date', width: 13, cell: ({ day }) => date(day) },
        { header: 'Category', width: 18, cell: ({ category }) => text(words(category)) },
        { header: 'Description', width: 40, cell: ({ description }) => text(description) },
        { header: 'Paid to', width: 24, cell: ({ payee }) => text(payee) },
        { header: 'Building', width: 22, cell: ({ building }) => text(building) },
        { header: 'Flat', width: 9, cell: ({ flat }) => text(flat) },
        { header: 'Paid by', width: 14, cell: ({ method }) => methodName(method) },
        moneyColumn('Amount', 16, (row) => row.amountPaise),
      ]),
    ],
  };
}

function dayColumns<R extends FlatDays>(): Column<R>[] {
  return [
    {
      header: 'Days let',
      width: 14,
      right: true,
      cell: ({ daysLet }) => number(daysLet),
      total: (rows) => number(sumDays(rows).daysLet),
    },
    {
      header: 'Days available',
      width: 16,
      right: true,
      cell: ({ daysAvailable }) => number(daysAvailable),
      total: (rows) => number(sumDays(rows).daysAvailable),
    },
    {
      header: 'Occupancy',
      width: 14,
      right: true,
      cell: (row) => percent(percentLet(row)),
      total: (rows) => percent(percentLet(sumDays(rows))),
    },
  ];
}

async function occupancy(snapshot: Snapshot, period: Period): Promise<ReportContent> {
  const flats = await readOccupancy(snapshot.db, period, snapshot);
  return {
    notes: ['Days let out of the days each flat could be let, up to today.'],
    tables: [
      table('By building', byBuilding(flats), [
        { header: 'Building', width: 34, cell: ({ building }) => text(building.name) },
        { header: 'Flats', width: 10, right: true, cell: (row) => number(row.flats) },
        ...dayColumns<ReturnType<typeof byBuilding>[number]>(),
      ]),
      table<FlatOccupancy>('Flats', flats, [
        { header: 'Building', width: 34, cell: ({ building }) => text(building.name) },
        { header: 'Flat', width: 10, cell: ({ flat }) => text(flat.number) },
        ...dayColumns<FlatOccupancy>(),
      ]),
    ],
  };
}

async function tenants({ db }: Snapshot): Promise<ReportContent> {
  return {
    notes: [
      'Everyone who is not archived, with the flat they rent now. The rent and what is owed belong to the whole lease, so they stand beside its primary tenant only.',
    ],
    tables: [
      table<TenantRow>('Tenants', await readTenantRows(db), [
        { header: 'Name', width: 24, cell: ({ name }) => text(name) },
        { header: 'Email', width: 30, cell: ({ email }) => text(email) },
        { header: 'Phone', width: 17, cell: ({ phone }) => text(phone) },
        { header: 'Building', width: 22, cell: ({ lease }) => text(lease?.building ?? null) },
        { header: 'Flat', width: 9, cell: ({ lease }) => text(lease?.flat ?? null) },
        {
          header: 'Role',
          width: 12,
          cell: ({ lease }) =>
            text(lease === null ? null : lease.isPrimary ? 'Primary' : 'Co-tenant'),
        },
        { header: 'From', width: 13, cell: ({ lease }) => date(lease?.startDate ?? null) },
        { header: 'Agreed until', width: 13, cell: ({ lease }) => date(lease?.endDate ?? null) },
        {
          header: 'Moving out',
          width: 13,
          cell: ({ lease }) => date(lease?.moveOutDate ?? null),
        },
        moneyColumn('Monthly rent', 16, ({ lease }) => lease?.monthlyRentPaise ?? null),
        moneyColumn('Owed now', 16, ({ lease }) => lease?.owedPaise ?? null),
      ]),
    ],
  };
}

export const REPORTS = {
  'monthly-collections': { title: 'Monthly collections', build: monthlyCollections },
  income: { title: 'Income', build: income },
  expenses: { title: 'Expenses', build: expenses },
  occupancy: { title: 'Occupancy', build: occupancy },
  tenants: { title: 'Tenant list', build: tenants },
} as const;
