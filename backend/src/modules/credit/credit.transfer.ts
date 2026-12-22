import type { Prisma } from '../../../generated/prisma/client.js';
import type { CreditTransactionType } from '../../../generated/prisma/enums.js';

// Which way each credit ledger type moves the lease's credit: +1 onto it, −1 off it. As
// DEPOSIT_SIGN does for the deposit ledger, and compared with the database's
// CreditTransaction_sign CHECK by credit.constraints.test.ts, so the two can't drift apart.
export const CREDIT_SIGN = {
  OVERPAYMENT: 1,
  CREDIT_NOTE: 1,
  TRANSFER_IN: 1, // carried over from the previous lease on renewal
  APPLIED: -1,
  REFUND: -1,
  TRANSFER_OUT: -1, // carried over to the renewal
  SETTLEMENT_TRANSFER: -1,
  REVERSAL: -1,
  APPLIED_REVERSAL: 1,
  REFUND_REVERSAL: 1,
  SETTLEMENT_RETURN: 1,
  DEPOSIT_RELEASE: 1,
  REFUND_RETURN: 1, // a Razorpay refund of a settled deposit that failed (piece 38)
} as const satisfies Record<CreditTransactionType, 1 | -1>;

// Credit moving between the leases of a renewal (piece 28b): TRANSFER_OUT on the lease being
// renewed, TRANSFER_IN on the renewal. A transfer row has no link column: the renewal chain
// (previousLeaseId) and the LEASE_ENDED and LEASE_ACTIVATED audit rows tie the halves together.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE (ARCHITECTURE §1, money rows).

// A `type`, not an `interface`, so it fits the audit row's JSON (credit.apply.ts says why).
export type CreditTransfer = {
  creditTransactionId: string;
  amountPaise: number; // signed, as stored
};

export async function transferCredit(
  tx: Prisma.TransactionClient,
  entry: {
    leaseId: string;
    type: Extract<CreditTransactionType, 'TRANSFER_OUT' | 'TRANSFER_IN'>;
    amountPaise: number; // positive; the type decides the sign
    // Shown on the credit statement, and tenants read a TRANSFER_IN's (myCredit.service.ts). So
    // it's always the app's own wording, never text the Owner typed.
    reason: string;
    occurredOn: Date;
  },
): Promise<CreditTransfer> {
  const { leaseId, type, reason, occurredOn } = entry;
  const amountPaise = CREDIT_SIGN[type] * entry.amountPaise;
  const row = await tx.creditTransaction.create({
    data: { leaseId, type, amountPaise, reason, occurredOn },
    select: { id: true },
  });
  // Relative, as everywhere: Lease_money (balance >= 0) refuses moving the same credit twice.
  await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { increment: amountPaise } },
  });
  return { creditTransactionId: row.id, amountPaise };
}

// The other half of a deposit's RELEASE (piece 28e): the deposit was lowered below what it
// holds, and the money above the new amount is the lease's credit now, to pay its next
// invoices or be refunded. `reason` is the Owner's reason for the change.
export async function writeDepositRelease(
  tx: Prisma.TransactionClient,
  entry: { leaseId: string; amountPaise: number; reason: string; occurredOn: Date },
): Promise<CreditTransfer> {
  const { leaseId, reason, occurredOn } = entry;
  const amountPaise = CREDIT_SIGN.DEPOSIT_RELEASE * entry.amountPaise;
  const row = await tx.creditTransaction.create({
    data: { leaseId, type: 'DEPOSIT_RELEASE', amountPaise, reason, occurredOn },
    select: { id: true },
  });
  await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { increment: amountPaise } },
  });
  return { creditTransactionId: row.id, amountPaise };
}
