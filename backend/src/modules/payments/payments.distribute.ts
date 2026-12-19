import type { Prisma } from '../../../generated/prisma/client.js';
import {
  applyLeaseCredit,
  type AppliedCredit,
  type CreditOutcome,
} from '../credit/credit.apply.js';
import type { CreditSweep } from '../credit/credit.sweep.js';
import { payInvoice, type DepositCollection, type InvoiceToPay } from './payments.settle.js';

// Where the money of a successful payment goes (ARCHITECTURE §2.7): its invoice takes
// `appliedPaise`, and the rest becomes lease credit, which pays the lease's other unpaid
// invoices at once. The same for money the Owner recorded (recordPayment) and, from piece 31b,
// money Razorpay captured. The caller has decided the split and written the Payment row.
//
// Its own file, not payments.settle.ts: credit.apply.ts uses payInvoice from there, so the two
// would import each other.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE and read `invoice` under it (§1, money
// rows). Only rows of that lease are written, so this is safe to run while holding the Counter.

export interface Distribution {
  deposit: DepositCollection | null; // what a DEPOSIT invoice's payment did to the deposit
  credit: AppliedCredit & { createdPaise: number }; // where the excess went
  sweep: CreditSweep | null; // the sweep's ledger ids, for the caller's audit row only
}

export async function distributePayment(
  tx: Prisma.TransactionClient,
  invoice: InvoiceToPay,
  payment: {
    id: string;
    amountPaise: number;
    appliedPaise: number;
    occurredOn: Date; // the day the money arrived, on the ledgers too
  },
  today: Date,
): Promise<Distribution> {
  const { leaseId } = invoice;
  const deposit = payment.appliedPaise === 0 ? null : await payInvoice(tx, invoice, payment);

  const createdPaise = payment.amountPaise - payment.appliedPaise;
  let outcome: CreditOutcome;
  if (createdPaise > 0) {
    await tx.creditTransaction.create({
      data: {
        leaseId,
        type: 'OVERPAYMENT',
        amountPaise: createdPaise,
        paymentId: payment.id,
        occurredOn: payment.occurredOn,
      },
    });
    await tx.lease.update({
      where: { id: leaseId },
      data: { creditBalancePaise: { increment: createdPaise } },
    });
    outcome = await applyLeaseCredit(tx, leaseId, { today });
  } else {
    // No new credit, so nothing to apply: only the balance, for the response.
    const lease = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: { creditBalancePaise: true },
    });
    outcome = {
      applied: [],
      balancePaise: lease.creditBalancePaise,
      sweptPaise: 0,
      sweep: null,
    };
  }
  const { sweep, ...credit } = outcome;
  return { deposit, credit: { createdPaise, ...credit }, sweep };
}
