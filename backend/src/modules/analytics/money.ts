import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  ExpenseCategory,
  OutgoingPaymentMethod,
  PaymentMethod,
} from '../../../generated/prisma/enums.js';
import { todayIn } from '../../lib/dates.js';
import { INTERNAL_METHODS } from '../payments/payments.rules.js';
import { isWithin, momentsOf, type Period } from './period.js';

// The Owner's money, two ways (SPEC "Reports", ARCHITECTURE §5 "Analytics and reports"):
//
//   CASH    what reached or left the Owner's hands: payments received, and refunds paid out.
//   INCOME  what the Owner earned: rent and charges once they're paid, whatever paid them.
//
// They differ, and both are right. A deposit is cash but not income: it's still the tenant's.
// Damages paid from the deposit are income, but no cash moves that day. Money beyond what was
// owed is cash at once, and income only when it pays something.
//
// Each function returns one entry per event, with its day and a signed amount. The analytics add
// them up and the reports list them, so a report's total is the screen's figure.

export interface MoneyEntry {
  day: Date;
  amountPaise: number; // negative: it lowers the total
  what: string; // "Payment", "Payment reversed", "Credit note", "Refund"…
  document: string | null; // the receipt, credit note or refund number
  invoice: string | null; // its number
  method: PaymentMethod | OutgoingPaymentMethod | null;
  person: string | null; // who paid or was paid; for income, the lease's primary tenant
  building: string;
  flat: string;
}

export interface CashEntry extends MoneyEntry {
  kind: 'RECEIVED' | 'REFUNDED';
  // What the money is for; the three add up to amountPaise. All 0 on a refund.
  rentAndChargesPaise: number;
  depositsPaise: number;
  creditPaise: number; // more than was owed, kept as the lease's credit
}

export interface IncomeEntry extends MoneyEntry {
  kind: 'RENT' | 'CHARGE' | 'CREDIT_NOTE';
}

const leaseSelect = {
  flat: { select: { number: true, floor: { select: { building: { select: { name: true } } } } } },
  tenants: {
    where: { role: 'PRIMARY' },
    select: { tenant: { select: { user: { select: { name: true } } } } },
  },
} satisfies Prisma.LeaseSelect;

type LeaseRow = Prisma.LeaseGetPayload<{ select: typeof leaseSelect }>;

function placeOf({ flat }: LeaseRow): { building: string; flat: string } {
  return { building: flat.floor.building.name, flat: flat.number };
}

const primaryOf = (lease: LeaseRow): string | null => lease.tenants[0]?.tenant.user.name ?? null;

const paymentSelect = {
  id: true,
  method: true,
  status: true,
  amountPaise: true,
  appliedPaise: true,
  receiptNumber: true,
  paidOn: true,
  reversedAt: true,
  paidBy: { select: { user: { select: { name: true } } } },
  invoice: { select: { number: true, type: true, lease: { select: leaseSelect } } },
} satisfies Prisma.PaymentSelect;

type PaymentRow = Prisma.PaymentGetPayload<{ select: typeof paymentSelect }>;

// Payments that arrived in the period, and those reversed in it. A reversal counts on the day it
// was made, not on the payment's: last month's figures were right when the Owner read them, and
// may be in the accountant's books by now. So a payment of November reversed in December stays in
// November, and lowers December.
//
// `sign` is 1 for the payment and −1 for its reversal; one made and undone in the period is both.
async function paymentMoves(
  db: Prisma.TransactionClient,
  period: Period,
  timezone: string,
  where: Prisma.PaymentWhereInput,
): Promise<{ payment: PaymentRow; day: Date; sign: 1 | -1 }[]> {
  const payments = await db.payment.findMany({
    where: {
      AND: [
        where,
        {
          OR: [
            {
              status: { in: ['SUCCEEDED', 'REVERSED'] },
              paidOn: { gte: period.from, lte: period.to },
            },
            { status: 'REVERSED', reversedAt: momentsOf(period, timezone) },
          ],
        },
      ],
    },
    orderBy: { id: 'asc' },
    select: paymentSelect,
  });
  return payments.flatMap((payment) => {
    const moves: { payment: PaymentRow; day: Date; sign: 1 | -1 }[] = [];
    if (payment.paidOn !== null && isWithin(payment.paidOn, period)) {
      moves.push({ payment, day: payment.paidOn, sign: 1 });
    }
    if (payment.status === 'REVERSED' && payment.reversedAt !== null) {
      const day = todayIn(timezone, payment.reversedAt);
      if (isWithin(day, period)) {
        moves.push({ payment, day, sign: -1 });
      }
    }
    return moves;
  });
}

const byDay = (a: MoneyEntry, b: MoneyEntry): number => a.day.getTime() - b.day.getTime();

// ── Cash ──

// Both ledgers' ways of paying money out, and of taking a refund back when it never arrived.
const REFUND_TYPES = ['REFUND', 'REFUND_REVERSAL'] as const;

const refundSelect = {
  type: true,
  amountPaise: true,
  number: true,
  refundMethod: true,
  occurredOn: true,
  payee: { select: { user: { select: { name: true } } } },
} as const;

export async function readCash(
  db: Prisma.TransactionClient,
  period: Period,
  timezone: string,
): Promise<CashEntry[]> {
  // Not CREDIT or DEPOSIT_ADJUSTMENT: those move money that arrived earlier.
  const moves = await paymentMoves(db, period, timezone, {
    method: { notIn: [...INTERNAL_METHODS] },
  });
  const received = moves.map(({ payment, day, sign }): CashEntry => {
    const forDeposit = payment.invoice.type === 'DEPOSIT';
    return {
      kind: 'RECEIVED',
      day,
      what: sign === 1 ? 'Payment' : 'Payment reversed',
      document: payment.receiptNumber,
      invoice: payment.invoice.number,
      method: payment.method,
      person: payment.paidBy?.user.name ?? primaryOf(payment.invoice.lease),
      ...placeOf(payment.invoice.lease),
      amountPaise: sign * payment.amountPaise,
      rentAndChargesPaise: forDeposit ? 0 : sign * payment.appliedPaise,
      depositsPaise: forDeposit ? sign * payment.appliedPaise : 0,
      creditPaise: sign * (payment.amountPaise - payment.appliedPaise),
    };
  });

  const occurredOn = { gte: period.from, lte: period.to };
  const fromDeposits = await db.depositTransaction.findMany({
    where: { type: { in: [...REFUND_TYPES] }, occurredOn },
    orderBy: { id: 'asc' },
    select: { ...refundSelect, deposit: { select: { lease: { select: leaseSelect } } } },
  });
  // REFUND_RETURN is on this ledger though the refund was the deposit's: it failed after the
  // deposit was settled, so the money came back as credit.
  const fromCredit = await db.creditTransaction.findMany({
    where: { type: { in: [...REFUND_TYPES, 'REFUND_RETURN'] }, occurredOn },
    orderBy: { id: 'asc' },
    select: { ...refundSelect, lease: { select: leaseSelect } },
  });
  const refunded = [
    ...fromDeposits.map(({ deposit, ...row }) => ({ ...row, lease: deposit.lease })),
    ...fromCredit,
  ].map((row): CashEntry => ({
    kind: 'REFUNDED',
    day: row.occurredOn,
    what: row.type === 'REFUND' ? 'Refund' : 'Refund undone',
    document: row.number,
    invoice: null,
    method: row.refundMethod,
    person: row.payee?.user.name ?? primaryOf(row.lease),
    ...placeOf(row.lease),
    amountPaise: row.amountPaise, // the ledgers' own sign: money out is negative
    rentAndChargesPaise: 0,
    depositsPaise: 0,
    creditPaise: 0,
  }));
  return [...received, ...refunded].sort(byDay);
}

// ── Income ──

interface CreditNoteRow {
  id: string;
  number: string | null;
  amountPaise: number;
  occurredOn: Date;
  invoiceId: string | null;
  invoice: { number: string } | null;
  lease: LeaseRow;
}

// How much of each credit note went to its own unpaid invoice, and by which CREDIT payment.
//
// A note is credit first, and that credit pays its own invoice in the same transaction
// (invoices.creditNotes.write.ts). So the next row of the lease's ledger is the APPLIED one, if
// the invoice still owed anything. Billed ₹15,000 and unpaid, credited ₹5,000: the ledger says
// +₹5,000 and −₹5,000, but nothing was earned and nothing given back. The tenant simply owes less.
async function ownInvoiceParts(
  db: Prisma.TransactionClient,
  period: Period,
): Promise<Map<string, { paymentId: string; amountPaise: number }>> {
  const rows = await db.creditTransaction.findMany({
    where: {
      type: { in: ['CREDIT_NOTE', 'APPLIED'] },
      occurredOn: { gte: period.from, lte: period.to },
    },
    orderBy: [{ leaseId: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      leaseId: true,
      type: true,
      amountPaise: true,
      invoiceId: true,
      paymentId: true,
      occurredOn: true,
      payment: { select: { invoiceId: true } },
    },
  });
  const parts = new Map<string, { paymentId: string; amountPaise: number }>();
  rows.forEach((note, i) => {
    const next = rows[i + 1];
    if (
      note.type === 'CREDIT_NOTE' &&
      next?.type === 'APPLIED' &&
      next.leaseId === note.leaseId &&
      // The same day, so leaving the part out on both sides never moves money between months.
      next.occurredOn.getTime() === note.occurredOn.getTime() &&
      next.paymentId !== null &&
      next.payment?.invoiceId === note.invoiceId
    ) {
      // The smaller one: a note can be larger than what its invoice owed, and an APPLIED row can
      // hold credit that was already waiting.
      const amountPaise = Math.min(note.amountPaise, -next.amountPaise);
      parts.set(note.id, { paymentId: next.paymentId, amountPaise });
    }
  });
  return parts;
}

// Rent and charges as they were paid, by whatever paid them: a payment, credit, or the deposit.
// Less the credit notes, but only the part that became the lease's credit: that's money already
// earned and now owed back. It's income again when the credit pays another invoice.
export async function readIncome(
  db: Prisma.TransactionClient,
  period: Period,
  timezone: string,
): Promise<IncomeEntry[]> {
  const parts = await ownInvoiceParts(db, period);
  const lessPaid = new Map([...parts.values()].map((p) => [p.paymentId, p.amountPaise]));

  const moves = await paymentMoves(db, period, timezone, {
    appliedPaise: { gt: 0 }, // a payment that was all credit earned nothing
    invoice: { type: { in: ['RENT', 'CHARGE'] } },
  });
  const paid = moves.map(({ payment, day, sign }): IncomeEntry => {
    // The own part of a note is left out of the payment here and out of the note below. (Not of
    // its reversal: once the Owner undoes that CREDIT payment, the note really is credit.)
    const own = sign === 1 ? (lessPaid.get(payment.id) ?? 0) : 0;
    return {
      kind: payment.invoice.type === 'RENT' ? 'RENT' : 'CHARGE',
      day,
      what: sign === 1 ? PAID_BY[payment.method] : `${PAID_BY[payment.method]} reversed`,
      document: payment.receiptNumber,
      invoice: payment.invoice.number,
      method: payment.method,
      person: primaryOf(payment.invoice.lease),
      ...placeOf(payment.invoice.lease),
      amountPaise: sign * (payment.appliedPaise - own),
    };
  });

  const notes: CreditNoteRow[] = await db.creditTransaction.findMany({
    where: { type: 'CREDIT_NOTE', occurredOn: { gte: period.from, lte: period.to } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      number: true,
      amountPaise: true,
      occurredOn: true,
      invoiceId: true,
      invoice: { select: { number: true } },
      lease: { select: leaseSelect },
    },
  });
  const credited = notes.map((note): IncomeEntry => ({
    kind: 'CREDIT_NOTE',
    day: note.occurredOn,
    what: 'Credit note',
    document: note.number,
    invoice: note.invoice?.number ?? null,
    method: null,
    person: primaryOf(note.lease),
    ...placeOf(note.lease),
    amountPaise: (parts.get(note.id)?.amountPaise ?? 0) - note.amountPaise,
  }));
  return [...paid, ...credited].filter((entry) => entry.amountPaise !== 0).sort(byDay);
}

const PAID_BY: Record<PaymentMethod, string> = {
  RAZORPAY: 'Payment',
  CASH: 'Payment',
  UPI_DIRECT: 'Payment',
  BANK_TRANSFER: 'Payment',
  CREDIT: 'Paid from credit',
  DEPOSIT_ADJUSTMENT: 'Paid from deposit',
};

// ── What the Owner holds for tenants ──

// How much more (or less) credit and deposit money the Owner holds after the period than before
// it. This closes the circle, for any period:
//
//   cash received − refunds = income + change in credit held + change in deposits held
export async function readHeldChange(
  db: Prisma.TransactionClient,
  period: Period,
): Promise<{ creditPaise: number; depositsPaise: number }> {
  const query = {
    where: { occurredOn: { gte: period.from, lte: period.to } },
    _sum: { amountPaise: true },
  } as const;
  const credit = await db.creditTransaction.aggregate(query);
  const deposits = await db.depositTransaction.aggregate(query);
  return {
    creditPaise: credit._sum.amountPaise ?? 0,
    depositsPaise: deposits._sum.amountPaise ?? 0,
  };
}

// ── Expenses ──

export interface ExpenseEntry {
  day: Date;
  amountPaise: number;
  category: ExpenseCategory;
  description: string;
  payee: string | null;
  method: OutgoingPaymentMethod;
  building: string | null; // both null: the whole business
  flat: string | null;
}

export async function readExpenses(
  db: Prisma.TransactionClient,
  period: Period,
): Promise<ExpenseEntry[]> {
  const rows = await db.expense.findMany({
    where: { voidedAt: null, incurredOn: { gte: period.from, lte: period.to } },
    orderBy: [{ incurredOn: 'asc' }, { id: 'asc' }],
    select: {
      incurredOn: true,
      amountPaise: true,
      category: true,
      description: true,
      payee: true,
      paymentMethod: true,
      building: { select: { name: true } },
      flat: { select: { number: true } },
    },
  });
  return rows.map(({ incurredOn, paymentMethod, building, flat, ...row }) => ({
    ...row,
    day: incurredOn,
    method: paymentMethod,
    building: building?.name ?? null,
    flat: flat?.number ?? null,
  }));
}

// ── Billed ──

export interface Billed {
  day: Date;
  amountPaise: number;
}

// Rent and charges by the day they were issued. Not deposits (never income), and not voided ones.
export async function readBilled(db: Prisma.TransactionClient, period: Period): Promise<Billed[]> {
  const rows = await db.invoice.findMany({
    where: {
      type: { in: ['RENT', 'CHARGE'] },
      status: { not: 'VOID' },
      issueDate: { gte: period.from, lte: period.to },
    },
    select: { issueDate: true, totalPaise: true },
  });
  return rows.map(({ issueDate, totalPaise }) => ({ day: issueDate, amountPaise: totalPaise }));
}

export function sumPaise(entries: readonly { amountPaise: number }[]): number {
  return entries.reduce((sum, { amountPaise }) => sum + amountPaise, 0);
}
