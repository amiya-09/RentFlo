import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import type { Warning } from '../../lib/warnings.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { lockLeaseChain, readLeaseChain } from '../leases/leases.chain.js';
import { readSettlement, readUnpaid } from './deposits.reads.js';
import { getDeposit } from './deposits.service.js';
import { assertInSettlement } from './deposits.status.js';
import type { DepositDetail } from './deposits.views.js';

// POST /deposits/:id/settle (piece 27b; ARCHITECTURE §3.4): IN_SETTLEMENT → SETTLED, which is
// final. A separate action rather than automatic at ₹0, because the balance can touch ₹0
// while the Owner still has a correction to make.
//
// Waiting credit is applied first (it pays what the lease owes, and anything left joins the
// deposit), then the deposit must hold nothing. Invoices still owed don't block it: the deposit
// is used up and the tenants owe the rest, which the response warns about.
//
// Locks: the chain's Leases FOR UPDATE, oldest first (piece 28c), then money rows.

export interface SettleResult {
  deposit: DepositDetail;
  warnings: Warning[];
}

function notEmpty(balancePaise: number, sweptPaise: number): AppError {
  const message =
    sweptPaise === balancePaise
      ? `${formatRupees(sweptPaise)} of credit is waiting on this lease, more than its unpaid invoices need. Refund it before settling.`
      : `${formatRupees(balancePaise)} is still held${
          sweptPaise > 0
            ? ` (${formatRupees(sweptPaise)} of it credit that was waiting on the lease)`
            : ''
        }. Deduct what the tenants owe from it and refund the rest before settling.`;
  return new AppError(409, message, 'DEPOSIT_NOT_EMPTY');
}

async function settleInTransaction(
  tx: Prisma.TransactionClient,
  depositId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<Warning[]> {
  // Unlocked: only to learn which leases to lock. The warning below names what the whole chain
  // still owes, so no payment or charge on an older lease may change it meanwhile.
  const target = await tx.deposit.findUnique({
    where: { id: depositId },
    select: { leaseId: true },
  });
  if (!target) {
    throw notFound('Deposit');
  }
  const { leaseId } = target;
  const chain = await readLeaseChain(tx, leaseId);
  await lockLeaseChain(
    tx,
    chain.map((lease) => lease.id),
  );

  const deposit = await readSettlement(tx, depositId);
  assertInSettlement(deposit.status, "it can't be settled again");
  // A refund through Razorpay may still fail, and its money would then come back into this
  // deposit. SETTLED is final and holds ₹0, so settling waits for Razorpay (piece 38c). Under
  // the lock: finishing a refund takes this lease's lock too.
  const unfinished = await tx.razorpayRefund.findMany({
    where: { state: { in: ['REQUESTED', 'PENDING'] }, depositRefund: { depositId } },
    select: { amountPaise: true, depositRefund: { select: { number: true } } },
    orderBy: { requestedAt: 'asc' },
  });
  if (unfinished.length > 0) {
    const names = unfinished.map(
      (refund) => `${refund.depositRefund!.number} (${formatRupees(refund.amountPaise)})`,
    );
    const verb = names.length === 1 ? "isn't" : "aren't";
    throw new AppError(
      409,
      `${names.join(', ')} through Razorpay ${verb} finished yet. Check, or wait: Razorpay takes up to 5 working days.`,
      'REFUND_IN_PROGRESS',
    );
  }
  const settings = await readBillingSettings(tx);
  const now = new Date();
  const today = todayIn(settings.timezone, now); // after the lock (§1 "Today")

  // Credit a reversal left waiting. If some is left over it's swept in, the balance isn't 0,
  // and the refusal below rolls the sweep back with everything else.
  const credit = await applyLeaseCredit(tx, leaseId, { today });
  const balancePaise = deposit.balancePaise + credit.sweptPaise;
  if (balancePaise > 0) {
    throw notEmpty(balancePaise, credit.sweptPaise);
  }

  // Only while it's still IN_SETTLEMENT and empty, checked by the UPDATE itself. The Lease
  // lock already guarantees both; this is the guard in the database, as in reversePayment.
  const { count } = await tx.deposit.updateMany({
    where: { id: depositId, status: 'IN_SETTLEMENT', balancePaise: 0 },
    data: { status: 'SETTLED', settledAt: now },
  });
  if (count === 0) {
    throw new AppError(409, 'This deposit changed meanwhile. Reload it.', 'INVALID_STATUS');
  }

  const unpaid = await readUnpaid(tx, chain);
  const owedPaise = unpaid.reduce((sum, invoice) => sum + invoice.duePaise, 0);
  const warnings: Warning[] = [];
  if (owedPaise > 0) {
    warnings.push({
      code: 'UNPAID_INVOICES',
      message: `The tenants still owe ${formatRupees(owedPaise)} on ${unpaid
        .map((invoice) => invoice.number)
        .join(', ')}. They can't be archived until it's paid.`,
    });
  }

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'DEPOSIT_SETTLED',
    entityType: 'DEPOSIT',
    entityId: depositId,
    before: { status: 'IN_SETTLEMENT' },
    after: {
      status: 'SETTLED',
      settledAt: now.toISOString(),
      leaseId,
      unpaidPaise: owedPaise,
      // The ledger rows this caused (SPEC rule 8): the APPLIED rows of the waiting credit.
      creditApplied: credit.applied,
    },
  });
  return warnings;
}

export async function settleDeposit(
  depositId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<SettleResult> {
  const warnings = await prisma.$transaction((tx) =>
    settleInTransaction(tx, depositId, claims, ip),
  );
  return { deposit: await getDeposit(depositId), warnings };
}
