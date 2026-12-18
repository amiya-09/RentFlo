import type { Prisma } from '../../../generated/prisma/client.js';
import {
  AppError,
  atField,
  notFound,
  validationFailed,
  type ErrorDetail,
} from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { lockLeaseChain, readLeaseChain } from '../leases/leases.chain.js';
import { readPayable } from '../payments/payments.reads.js';
import { getPaymentItem } from '../payments/payments.service.js';
import { payInvoice } from '../payments/payments.settle.js';
import type { PaymentListItem } from '../payments/payments.views.js';
import { writeDeduction } from './deposits.ledger.js';
import { readSettlement } from './deposits.reads.js';
import type { DeductBody } from './deposits.schemas.js';
import { getDeposit } from './deposits.service.js';
import { assertInSettlement } from './deposits.status.js';
import type { DepositDetail } from './deposits.views.js';

// POST /deposits/:id/deductions (piece 27b; ARCHITECTURE §2.7, §3.4): while the deposit is
// being settled, it pays (part of) one unpaid invoice of the lease, or of a lease it renews
// (piece 28c: the deposit moved here from there): rent, or damages the Owner raised as a
// CHARGE. The settlement screen proposes the amounts, oldest invoice first; the
// Owner picks, because a tenant may dispute a charge.
//
// It's a payment like any other, so the invoice and its page stay right without knowing about
// deposits: a DEPOSIT_ADJUSTMENT payment (no receipt, no payer: no money arrived) plus a
// DEDUCTION row in the deposit's ledger. Undoing one is POST /payments/:id/reverse.
//
// Locks: the chain's Leases FOR UPDATE, oldest first (§1 "Two or more leases"), then money
// rows. No Tenant (nothing here points at one) and no Counter (no receipt).

export interface DeductResult {
  deposit: DepositDetail;
  payment: PaymentListItem; // the DEPOSIT_ADJUSTMENT payment
  created: boolean; // false: this requestId was used before, and that deduction is returned
}

function requestIdUsed(): AppError {
  return validationFailed([
    {
      path: ['requestId'],
      message: 'This request was already used for something else. Reload the form and try again.',
    },
  ]);
}

// The deduction this requestId already made, or null. A retry sends the same deduction again;
// the same id on anything else is a client bug, refused rather than answered with a
// deduction that isn't the one being asked for. Payment.requestId is one index for payments
// and deductions alike, so an offline payment's id counts as "something else" too.
async function findReplay(
  tx: Prisma.TransactionClient,
  chain: readonly string[],
  body: DeductBody,
): Promise<{ id: string } | null> {
  const stored = await tx.payment.findUnique({
    where: { requestId: body.requestId },
    select: {
      id: true,
      method: true,
      invoiceId: true,
      amountPaise: true,
      invoice: { select: { leaseId: true } },
    },
  });
  if (!stored) {
    return null;
  }
  const same =
    stored.method === 'DEPOSIT_ADJUSTMENT' &&
    chain.includes(stored.invoice.leaseId) &&
    stored.invoiceId === body.invoiceId &&
    stored.amountPaise === body.amountPaise;
  if (!same) {
    throw requestIdUsed();
  }
  return { id: stored.id };
}

// The invoice must be rent or a charge of a lease in the chain. Checked before anything is
// written.
async function readTarget(
  tx: Prisma.TransactionClient,
  chain: readonly string[],
  invoiceId: string,
) {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { leaseId: true, number: true, type: true },
  });
  if (invoice === null) {
    throw atField(notFound('Invoice'), ['invoiceId']);
  }
  if (!chain.includes(invoice.leaseId)) {
    throw validationFailed([
      { path: ['invoiceId'], message: `${invoice.number} is an invoice of another lease.` },
    ]);
  }
  if (invoice.type === 'DEPOSIT') {
    throw atField(
      new AppError(
        409,
        `${invoice.number} is the deposit invoice: the deposit can't pay itself.`,
        'INVALID_STATUS',
      ),
      ['invoiceId'],
    );
  }
}

async function deductInTransaction(
  tx: Prisma.TransactionClient,
  depositId: string,
  body: DeductBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ paymentId: string; created: boolean }> {
  // Unlocked: only to learn which leases to lock. A deposit never moves to another lease, and a
  // lease's chain never changes.
  const target = await tx.deposit.findUnique({
    where: { id: depositId },
    select: { leaseId: true },
  });
  if (!target) {
    throw notFound('Deposit');
  }
  const { leaseId } = target;
  const chain = (await readLeaseChain(tx, leaseId)).map((lease) => lease.id);
  await lockLeaseChain(tx, chain);

  // Before every other check: a retry must get its deduction back even if it would be refused
  // by now (the deposit settled meanwhile, say).
  const replay = await findReplay(tx, chain, body);
  if (replay) {
    return { paymentId: replay.id, created: false };
  }

  const deposit = await readSettlement(tx, depositId);
  assertInSettlement(deposit.status, 'nothing more can be deducted from it');
  await readTarget(tx, chain, body.invoiceId);
  const settings = await readBillingSettings(tx);
  const now = new Date();
  const today = todayIn(settings.timezone, now); // after the lock (§1 "Today")

  // Waiting credit first, as settling will apply it, so the amounts the screen proposed are
  // the ones that fit here. It pays the oldest invoices and the rest joins the deposit.
  const { sweep, ...credit } = await applyLeaseCredit(tx, leaseId, { today });
  const paidByCredit = credit.applied.some((use) => use.invoiceId === body.invoiceId);

  const { invoice, availablePaise } = await readPayable(tx, body.invoiceId);
  if (invoice.status !== 'ISSUED' && invoice.status !== 'PARTIALLY_PAID') {
    throw atField(
      new AppError(
        409,
        paidByCredit
          ? `${invoice.number} was paid by credit that was waiting on the lease, so there's nothing left to deduct for it.`
          : `${invoice.number} is ${invoice.status}, so there's nothing to deduct for it.`,
        'INVALID_STATUS',
      ),
      ['invoiceId'],
    );
  }
  const { balancePaise } = await readSettlement(tx, depositId); // credit may have joined it
  // Both at once, so the form can show both.
  const problems: ErrorDetail[] = [];
  if (body.amountPaise > availablePaise) {
    problems.push({
      path: ['amountPaise'],
      message: `${invoice.number} has ${formatRupees(availablePaise)} left to pay.`,
    });
  }
  if (body.amountPaise > balancePaise) {
    problems.push({
      path: ['amountPaise'],
      message: `The deposit has ${formatRupees(balancePaise)} left.`,
    });
  }
  if (problems.length > 0) {
    throw validationFailed(problems);
  }

  const payment = await tx.payment.create({
    data: {
      invoiceId: invoice.id,
      method: 'DEPOSIT_ADJUSTMENT',
      status: 'SUCCEEDED',
      amountPaise: body.amountPaise,
      appliedPaise: body.amountPaise,
      paidOn: today,
      paidAt: now,
      requestId: body.requestId,
    },
    select: { id: true },
  });
  await payInvoice(tx, invoice, {
    id: payment.id,
    appliedPaise: body.amountPaise,
    occurredOn: today,
  });
  const entry = await writeDeduction(tx, {
    depositId,
    paymentId: payment.id,
    amountPaise: body.amountPaise,
    occurredOn: today,
  });

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'DEPOSIT_TRANSACTION_CREATED',
    entityType: 'DEPOSIT',
    entityId: depositId,
    before: { balancePaise },
    after: {
      type: 'DEDUCTION',
      leaseId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      paymentId: payment.id,
      // The ledger rows this caused (SPEC rule 8): the DEDUCTION, and the APPLIED rows and
      // both rows of a sweep from the waiting credit applied first.
      deduction: entry,
      creditApplied: credit.applied,
      creditSweep: sweep,
    },
  });
  return { paymentId: payment.id, created: true };
}

export async function deductFromDeposit(
  depositId: string,
  body: DeductBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<DeductResult> {
  let done: Awaited<ReturnType<typeof deductInTransaction>>;
  try {
    done = await prisma.$transaction((tx) => deductInTransaction(tx, depositId, body, claims, ip));
  } catch (err) {
    // The same requestId on another lease at the same moment: findReplay couldn't see it (a
    // different Lease lock), so the unique index decides. Outside the transaction, because a
    // failed statement aborts it.
    if (uniqueViolationIndex(err) === 'Payment_requestId_key') {
      throw requestIdUsed();
    }
    throw err;
  }
  return {
    deposit: await getDeposit(depositId),
    payment: await getPaymentItem(done.paymentId),
    created: done.created,
  };
}
