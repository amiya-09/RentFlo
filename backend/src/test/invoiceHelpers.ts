import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { InvoiceStatus, InvoiceType } from '../../generated/prisma/enums.js';
import { fromDateOnly } from '../lib/dates.js';
import { prisma } from '../lib/prisma.js';
import { depositStatusFor } from '../modules/payments/payments.rules.js';

// Invoices inserted directly, so a test can start from any status and date. They follow the
// database rules: Invoice_money (paid between 0 and total), one positive line adding up to
// the total, a voidedAt on a VOID one, a closedAt on a CLOSED one, a CASH payment behind
// whatever is paid (paidPaise = Σ appliedPaise), and for a DEPOSIT invoice, the lease's
// Deposit with that money collected.

export function invoiceNumber(n: number, year = 2026): string {
  return `INV-${year}-${String(n).padStart(6, '0')}`;
}

export interface InvoiceFixture {
  type?: InvoiceType;
  status?: InvoiceStatus;
  totalPaise?: number;
  paidPaise?: number;
  issueDate?: string; // YYYY-MM-DD
  dueDate?: string;
  periodStart?: string; // a RENT invoice's billed days (YYYY-MM-DD)
  periodEnd?: string;
}

// Returns the invoice id. `n` is its number (INV-2026-00000n).
export async function addInvoice(
  leaseId: string,
  n: number,
  fixture: InvoiceFixture = {},
): Promise<string> {
  const status = fixture.status ?? 'ISSUED';
  const totalPaise = fixture.totalPaise ?? 1_000_000;
  const paidPaise =
    fixture.paidPaise ??
    (status === 'PAID' ? totalPaise : status === 'PARTIALLY_PAID' ? totalPaise / 2 : 0);
  const invoice = await prisma.invoice.create({
    data: {
      number: invoiceNumber(n),
      leaseId,
      type: fixture.type ?? 'CHARGE',
      status,
      totalPaise,
      paidPaise,
      issueDate: fromDateOnly(fixture.issueDate ?? '2026-12-01'),
      dueDate: fromDateOnly(fixture.dueDate ?? '2026-12-05'),
      periodStart: fixture.periodStart === undefined ? null : fromDateOnly(fixture.periodStart),
      periodEnd: fixture.periodEnd === undefined ? null : fromDateOnly(fixture.periodEnd),
      voidedAt: status === 'VOID' ? new Date() : null,
      voidReason: status === 'VOID' ? 'Raised by mistake' : null,
      closedAt: status === 'CLOSED' ? new Date() : null,
      payments:
        paidPaise === 0
          ? {}
          : {
              create: [
                {
                  method: 'CASH',
                  status: 'SUCCEEDED',
                  amountPaise: paidPaise,
                  appliedPaise: paidPaise,
                  paidOn: fromDateOnly(fixture.issueDate ?? '2026-12-01'),
                },
              ],
            },
      lines: { create: [{ kind: 'OTHER', description: `Charge ${n}`, amountPaise: totalPaise }] },
    },
  });
  if (invoice.type === 'DEPOSIT') {
    await addDepositFor(leaseId, invoice.id, paidPaise);
  }
  return invoice.id;
}

async function addDepositFor(leaseId: string, invoiceId: string, paidPaise: number) {
  const { depositPaise } = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
  const payment = await prisma.payment.findFirst({ where: { invoiceId } });
  await prisma.deposit.create({
    data: {
      leaseId,
      invoiceId,
      balancePaise: paidPaise,
      status: depositStatusFor(paidPaise, depositPaise),
      transactions:
        payment === null
          ? {}
          : {
              create: [
                {
                  type: 'COLLECTION',
                  amountPaise: paidPaise,
                  paymentId: payment.id,
                  occurredOn: fromDateOnly('2026-12-01'),
                },
              ],
            },
    },
  });
}

// A Razorpay order in progress: its amount is reserved on the invoice (§2.7). The payer is the
// lease's primary tenant unless the test names another.
export async function addPendingPayment(
  invoiceId: string,
  amountPaise: number,
  payerTenantId?: string,
): Promise<string> {
  const payment = await prisma.payment.create({
    data: {
      invoiceId,
      method: 'RAZORPAY', // PENDING by default
      amountPaise,
      appliedPaise: 0,
      razorpayOrderId: `order_test_${randomUUID()}`,
      paidByTenantId: payerTenantId ?? (await primaryTenantOf(invoiceId)),
    },
  });
  return payment.id;
}

// Some fixture leases have no roster, but an online payment needs a payer (Payment_order), so
// those get a tenant who isn't on the lease.
async function primaryTenantOf(invoiceId: string): Promise<string> {
  const primary = await prisma.leaseTenant.findFirst({
    where: { role: 'PRIMARY', lease: { invoices: { some: { id: invoiceId } } } },
  });
  if (primary !== null) {
    return primary.tenantId;
  }
  const tenant = await prisma.tenant.create({
    data: {
      user: {
        create: { role: 'TENANT', name: 'Online Payer', email: `${randomUUID()}@example.com` },
      },
    },
  });
  return tenant.id;
}

// Credit on a lease, with its ledger row (as a renewal's TRANSFER_IN will write it).
export async function addCredit(leaseId: string, amountPaise: number): Promise<void> {
  await prisma.$transaction([
    prisma.creditTransaction.create({
      data: { leaseId, type: 'TRANSFER_IN', amountPaise, occurredOn: fromDateOnly('2026-12-01') },
    }),
    prisma.lease.update({
      where: { id: leaseId },
      data: { creditBalancePaise: { increment: amountPaise } },
    }),
  ]);
}

// The sums the database can't check (ARCHITECTURE §2.5), plus the rule that credit is never
// left beside an invoice it could pay. `creditWaits` skips that last rule, for its one
// exception: reversing a CREDIT payment puts the credit back on the lease without using it.
// Each refund reversal undoes exactly the refund it names, all of it, and on the same ledger.
function expectRefundsUndoneWhole(
  rows: { id: string; type: string; amountPaise: number; reversesId: string | null }[],
): void {
  for (const row of rows.filter((r) => r.type === 'REFUND_REVERSAL')) {
    const refund = rows.find((r) => r.id === row.reversesId);
    expect(refund?.type, 'a refund reversal names a refund').toBe('REFUND');
    expect(row.amountPaise, 'a refund is undone whole').toBe(-refund!.amountPaise);
  }
}

// Refunds through Razorpay (piece 38), what no CHECK can see across tables: every RAZORPAY
// refund row has its RazorpayRefund, for the same amount, and is undone exactly when Razorpay
// said it failed: by a REFUND_REVERSAL on its own ledger, or (a deposit SETTLED meanwhile) by a
// REFUND_RETURN onto the lease's credit.
interface LedgerRow {
  id: string;
  type: string;
  amountPaise: number;
  refundMethod: string | null;
  reversesId: string | null;
}

async function expectRazorpayRefundsLinked(
  creditRows: LedgerRow[],
  depositRows: LedgerRow[],
): Promise<void> {
  const rows = [...creditRows, ...depositRows];
  const refunds = rows.filter((row) => row.refundMethod === 'RAZORPAY');
  const ids = refunds.map((row) => row.id);
  const linked = await prisma.razorpayRefund.findMany({
    where: { OR: [{ creditTransactionId: { in: ids } }, { depositTransactionId: { in: ids } }] },
  });
  expect(linked.length, 'every Razorpay refund row has its RazorpayRefund').toBe(refunds.length);
  for (const razorpay of linked) {
    const row = refunds.find(
      (r) => r.id === (razorpay.creditTransactionId ?? razorpay.depositTransactionId),
    )!;
    expect(razorpay.amountPaise, 'a Razorpay refund sends what its row took').toBe(
      -row.amountPaise,
    );
    const reversed = rows.some((r) => r.type === 'REFUND_REVERSAL' && r.reversesId === row.id);
    const returned = creditRows.find((r) => r.id === razorpay.returnCreditTransactionId);
    if (returned !== undefined) {
      expect(returned.amountPaise, 'a return puts back what the refund took').toBe(
        razorpay.amountPaise,
      );
    }
    expect(
      Number(reversed) + Number(returned !== undefined),
      'a Razorpay refund is undone once, and only when it failed',
    ).toBe(razorpay.state === 'FAILED' ? 1 : 0);
  }
  const returns = creditRows.filter((row) => row.type === 'REFUND_RETURN');
  const returnIds = returns.map((row) => row.id);
  const returning = await prisma.razorpayRefund.count({
    where: { returnCreditTransactionId: { in: returnIds } },
  });
  expect(returning, 'every REFUND_RETURN undoes one failed Razorpay refund').toBe(returns.length);
}

export async function expectLedgerConsistent(
  leaseId: string,
  { creditWaits = false }: { creditWaits?: boolean } = {},
): Promise<void> {
  const lease = await prisma.lease.findUniqueOrThrow({
    where: { id: leaseId },
    include: {
      creditTransactions: true,
      invoices: { include: { payments: true } },
      deposit: { include: { transactions: true } },
    },
  });
  const ledger = lease.creditTransactions.reduce((sum, row) => sum + row.amountPaise, 0);
  expect(lease.creditBalancePaise, 'balance = Σ ledger').toBe(ledger);
  expectRefundsUndoneWhole(lease.creditTransactions);
  await expectRazorpayRefundsLinked(lease.creditTransactions, lease.deposit?.transactions ?? []);
  for (const invoice of lease.invoices) {
    const sumOf = (status: string, field: 'amountPaise' | 'appliedPaise') =>
      invoice.payments.filter((p) => p.status === status).reduce((sum, p) => sum + p[field], 0);
    expect(invoice.paidPaise, `${invoice.number} paid = Σ applied`).toBe(
      sumOf('SUCCEEDED', 'appliedPaise'),
    );
    const payable = ['ISSUED', 'PARTIALLY_PAID'].includes(invoice.status);
    const available = invoice.totalPaise - invoice.paidPaise - sumOf('PENDING', 'amountPaise');
    if (payable && available > 0 && !creditWaits) {
      expect(lease.creditBalancePaise, `credit left beside unpaid ${invoice.number}`).toBe(0);
    }
  }
  // The deposit's balance is its ledger, which holds exactly what DEPOSIT invoices were paid,
  // plus what a renewal brought, plus the credit swept in at move-out (less any returned), less
  // what a deposit change released, less what it paid on the chain's
  // invoices (each DEDUCTION matching its DEPOSIT_ADJUSTMENT payment; undone ones cancel out). While it's
  // collected it's HELD only when all of it is in; once the lease has ended it's being
  // settled, or SETTLED with nothing left.
  if (lease.deposit !== null) {
    const { balancePaise, status, transactions } = lease.deposit;
    const collected = lease.invoices
      .filter((invoice) => invoice.type === 'DEPOSIT')
      .reduce((sum, invoice) => sum + invoice.paidPaise, 0);
    expect(balancePaise, 'deposit = Σ ledger').toBe(
      transactions.reduce((sum, row) => sum + row.amountPaise, 0),
    );
    // Net of what went back because its payment was reversed (piece 27d): each CREDIT_RETURN
    // out of the deposit is matched by a SETTLEMENT_RETURN onto the lease, for one payment.
    const swept = -lease.creditTransactions
      .filter((row) => row.type === 'SETTLEMENT_TRANSFER' || row.type === 'SETTLEMENT_RETURN')
      .reduce((sum, row) => sum + row.amountPaise, 0);
    const returns = (rows: { type: string; paymentId: string | null; amountPaise: number }[]) =>
      rows
        .filter((row) => row.type === 'CREDIT_RETURN' || row.type === 'SETTLEMENT_RETURN')
        .map((row) => [row.paymentId, Math.abs(row.amountPaise)])
        .sort();
    expect(returns(transactions), 'swept credit returned in pairs').toEqual(
      returns(lease.creditTransactions),
    );
    // Each deduction is a DEPOSIT_ADJUSTMENT payment with its DEDUCTION row (and, if undone,
    // its DEDUCTION_REVERSAL) in one deposit. Usually this lease's, but a renewal's deposit pays
    // the invoices of the leases it renews too (piece 28c). So: this lease's invoices'
    // deductions wherever they came from, and this deposit's wherever they went.
    const adjustments = await prisma.payment.findMany({
      where: {
        method: 'DEPOSIT_ADJUSTMENT',
        OR: [
          { invoice: { leaseId } },
          { depositTransactions: { some: { depositId: lease.deposit.id } } },
        ],
      },
      include: { depositTransactions: { orderBy: { id: 'asc' } } },
    });
    for (const payment of adjustments) {
      const rows = payment.depositTransactions;
      expect(
        rows.map((row) => [row.type, row.amountPaise]),
        'a deduction and its undoing',
      ).toEqual(
        payment.status === 'REVERSED'
          ? [
              ['DEDUCTION', -payment.amountPaise],
              ['DEDUCTION_REVERSAL', payment.amountPaise],
            ]
          : [['DEDUCTION', -payment.amountPaise]],
      );
      expect(new Set(rows.map((row) => row.depositId)).size, 'one deposit per deduction').toBe(1);
    }
    const deducted = adjustments
      .filter(
        (payment) =>
          payment.status === 'SUCCEEDED' &&
          payment.depositTransactions[0]?.depositId === lease.deposit?.id,
      )
      .reduce((sum, payment) => sum + payment.amountPaise, 0);
    expectRefundsUndoneWhole(transactions);
    const refunded = -transactions
      .filter((row) => row.type === 'REFUND' || row.type === 'REFUND_REVERSAL')
      .reduce((sum, row) => sum + row.amountPaise, 0);
    // Brought from the lease this renews, less taken to its renewal (piece 28b).
    const transferred = transactions
      .filter((row) => row.type === 'TRANSFER_IN' || row.type === 'TRANSFER_OUT')
      .reduce((sum, row) => sum + row.amountPaise, 0);
    // Released to credit when the deposit was lowered (piece 28e): each RELEASE out of the
    // deposit is matched by a DEPOSIT_RELEASE onto the lease, for the same amount and reason.
    const releases = (rows: { type: string; reason: string | null; amountPaise: number }[]) =>
      rows
        .filter((row) => row.type === 'RELEASE' || row.type === 'DEPOSIT_RELEASE')
        .map((row) => [row.reason, Math.abs(row.amountPaise)])
        .sort();
    expect(releases(transactions), 'released to credit in pairs').toEqual(
      releases(lease.creditTransactions),
    );
    const released = -transactions
      .filter((row) => row.type === 'RELEASE')
      .reduce((sum, row) => sum + row.amountPaise, 0);
    expect(
      balancePaise,
      'deposit = paid on DEPOSIT invoices + transferred + swept credit (net) − deducted − refunded − released',
    ).toBe(collected + transferred + swept - deducted - refunded - released);
    // While it's collected, what it holds and what its open invoice still asks for add up to
    // what the lease requires: activation, a renewal's top-up and a deposit change (piece 28e)
    // each bill exactly the difference.
    if (status === 'PENDING' || status === 'HELD') {
      const stillBilled = lease.invoices
        .filter((invoice) => invoice.type === 'DEPOSIT')
        .filter((invoice) => ['ISSUED', 'PARTIALLY_PAID'].includes(invoice.status))
        .reduce((sum, invoice) => sum + invoice.totalPaise - invoice.paidPaise, 0);
      expect(balancePaise + stillBilled, 'held + still billed = required').toBe(lease.depositPaise);
    }
    if (status === 'SETTLED') {
      expect(balancePaise, 'nothing left in a settled deposit').toBe(0);
    }
    if (lease.status !== 'ENDED') {
      expect(status, 'deposit status').toBe(depositStatusFor(balancePaise, lease.depositPaise));
    } else {
      expect(['IN_SETTLEMENT', 'SETTLED'], 'deposit status once ended').toContain(status);
    }
    // Credit joins a deposit being settled. Once SETTLED (or with no deposit) it stays.
    if (status === 'IN_SETTLEMENT' && !creditWaits) {
      expect(lease.creditBalancePaise, 'credit left beside a deposit being settled').toBe(0);
    }
  }
}

// The two halves of a renewal's transfer (piece 28b): everything that left the old lease, its
// deposit and its credit, arrived on the renewal, split between the renewal's deposit and its
// credit. Both leases must also pass expectLedgerConsistent on their own.
export async function expectTransferConsistent(
  previousId: string,
  renewalId: string,
): Promise<void> {
  const moved = async (leaseId: string, type: 'TRANSFER_OUT' | 'TRANSFER_IN') => {
    const [deposit, credit] = await Promise.all([
      prisma.depositTransaction.aggregate({
        where: { type, deposit: { leaseId } },
        _sum: { amountPaise: true },
      }),
      prisma.creditTransaction.aggregate({ where: { type, leaseId }, _sum: { amountPaise: true } }),
    ]);
    return (deposit._sum.amountPaise ?? 0) + (credit._sum.amountPaise ?? 0);
  };
  const arrived = await moved(renewalId, 'TRANSFER_IN');
  const left = await moved(previousId, 'TRANSFER_OUT'); // stored negative
  expect(arrived + left, 'what left the old lease arrived').toBe(0);
}
