import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { allocateNumber } from '../../lib/counter.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantsForShare } from '../../lib/tenantLocks.js';
import type { Warning } from '../../lib/warnings.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { lockLeaseChain, readLeaseChain } from '../leases/leases.chain.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import {
  readRazorpayRefundView,
  type RazorpayRefundView,
} from '../refunds/razorpayRefund.check.js';
import { sendRazorpayRefund } from '../refunds/razorpayRefund.send.js';
import { checkSource, sourcePayer, type RazorpaySource } from '../refunds/razorpayRefund.source.js';
import {
  alreadyReversed,
  checkRecipientAndDay,
  findRefundReplay,
  razorpayNotReversible,
  refundRequestIdError,
} from '../refunds/refunds.checks.js';
import type { RefundBody, ReverseRefundBody } from '../refunds/refunds.schemas.js';
import { undoRefund, writeRefund } from './deposits.ledger.js';
import { readSettlement, readUnpaid } from './deposits.reads.js';
import { planSettlement } from './deposits.rules.js';
import { getDeposit } from './deposits.service.js';
import { assertInSettlement } from './deposits.status.js';
import type { DepositDetail } from './deposits.views.js';

// POST /deposits/:id/refunds and POST /deposits/:id/refunds/:refundId/reverse (piece 27c;
// ARCHITECTURE §2.7, §3.4). While the deposit is being settled, the Owner records the money
// they paid back, one refund per recipient, each with its own RFD- number. At most what's
// left once the unpaid invoices of the lease and the leases it renews are paid
// (planSettlement's refundDuePaise), so the tenants are never paid back money they still owe:
// waiving a debt is a credit note.
//
// Locks: the recipient's Tenant FOR SHARE, then the chain's Leases FOR UPDATE, oldest first
// (piece 28c), then money rows, then the REFUND Counter (last). The row's payee foreign key
// would otherwise reach for the Tenant after the Lease, and deadlock with an archive of that
// tenant (as piece 25 found).

export interface RefundResult {
  deposit: DepositDetail;
  refundId: string; // its row in deposit.statement
  created: boolean; // false: this requestId was used before, and that refund is returned
  // Through Razorpay (piece 38c): where Razorpay stands with it now. null for one the Owner paid.
  razorpayRefund: RazorpayRefundView | null;
  warnings: Warning[]; // RAZORPAY_REFUSED (undone at once) or RAZORPAY_NO_ANSWER
}

interface Written {
  refundId: string;
  created: boolean;
  razorpayRefundId: string | null; // its RazorpayRefund, when it goes through Razorpay
}

// "INV-2026-000012", "INV-2026-000012 and INV-2026-000013", "INV-2026-000012 and 2 more"
function invoiceList(numbers: string[]): string {
  if (numbers.length <= 2) {
    return numbers.join(' and ');
  }
  return `${numbers[0]} and ${numbers.length - 1} more`;
}

async function refundInTransaction(
  tx: Prisma.TransactionClient,
  depositId: string,
  body: RefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<Written> {
  // Unlocked: only to learn which leases to lock. A deposit never moves to another lease, and a
  // lease's chain never changes. The whole chain, because what can be refunded depends on what
  // the older leases still owe (piece 28c): a charge raised on one meanwhile would be refunded.
  const target = await tx.deposit.findUnique({
    where: { id: depositId },
    select: { leaseId: true },
  });
  if (!target) {
    throw notFound('Deposit');
  }
  const { leaseId } = target;
  const chain = await readLeaseChain(tx, leaseId);
  // Through Razorpay the payee is whoever made the payment it goes back through.
  const payeeTenantId =
    body.method === 'RAZORPAY' ? await sourcePayer(tx, body) : body.payeeTenantId;
  await lockTenantsForShare(tx, [payeeTenantId]);
  await lockLeaseChain(
    tx,
    chain.map((lease) => lease.id),
  );

  // Before every other check: a retry must get its refund back even if it would be refused by
  // now (the deposit settled meanwhile, say).
  const replay = await findRefundReplay(tx, { kind: 'DEPOSIT', depositId }, body);
  if (replay) {
    return { refundId: replay.id, created: false, razorpayRefundId: replay.razorpayRefundId };
  }

  const deposit = await readSettlement(tx, depositId);
  assertInSettlement(deposit.status, 'nothing more can be refunded from it');
  const lease = await tx.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: { moveOutDate: true, endReason: true, endedAt: true, previousLeaseId: true },
  });
  const settings = await readBillingSettings(tx);
  const now = new Date();
  const today = todayIn(settings.timezone, now); // after the locks (§1 "Today")
  // Through Razorpay: today, no reference, and a payment of this chain's to go back through.
  // A payment on an older lease of the chain is fine: its lease is locked too.
  let paidOn = today;
  let reference: string | null = null;
  let source: RazorpaySource | null = null;
  if (body.method === 'RAZORPAY') {
    const leaseIds = chain.map((link) => link.id);
    source = await checkSource(tx, body, { leaseIds, leaseId, now });
  } else {
    // A deposit is IN_SETTLEMENT only once its lease has ENDED, which has a last day (CHECK
    // Lease_move_out).
    await checkRecipientAndDay(tx, leaseId, body, {
      lease: { ...lease, moveOutDate: lease.moveOutDate! },
      today,
      timeZone: settings.timezone,
    });
    paidOn = body.paidOn;
    reference = body.reference ?? null;
  }

  // Waiting credit first, as settling will apply it: it pays what's owed and the rest joins
  // the deposit, where this refund can pay it back. Its own transaction would trap the Owner
  // (ARCHITECTURE §2.7): settle sweeps, refuses, and its rollback undoes the sweep.
  const { sweep, ...credit } = await applyLeaseCredit(tx, leaseId, { today });

  const { balancePaise } = await readSettlement(tx, depositId); // credit may have joined it
  const unpaid = await readUnpaid(tx, chain);
  const plan = planSettlement({ balancePaise, waitingCreditPaise: credit.balancePaise, unpaid });
  if (body.amountPaise > plan.refundDuePaise) {
    const owed = invoiceList(unpaid.map((invoice) => invoice.number));
    const verb = unpaid.length === 1 ? 'needs' : 'need';
    const fix = "Deduct that first, or credit it if you're waiving it.";
    const message =
      unpaid.length === 0
        ? `The deposit has ${formatRupees(balancePaise)} left.`
        : plan.refundDuePaise === 0
          ? `Nothing can be refunded yet: ${owed} still ${verb} ${formatRupees(plan.unpaidPaise)}. ${fix}`
          : `At most ${formatRupees(plan.refundDuePaise)} can be refunded: ${owed} still ${verb} ${formatRupees(plan.unpaidPaise)}. ${fix}`;
    throw validationFailed([{ path: ['amountPaise'], message }]);
  }

  // The LAST lock (counter.ts). Numbered in the year it's recorded, as receipts are.
  const number = await allocateNumber(tx, 'REFUND', today.getUTCFullYear());
  const entry = await writeRefund(tx, {
    depositId,
    amountPaise: body.amountPaise,
    number,
    requestId: body.requestId,
    payeeTenantId,
    refundMethod: body.method,
    reference,
    occurredOn: paidOn,
  });
  // Razorpay is asked once this commits (refundFromDeposit). Its id is the idempotency key.
  const throughRazorpay =
    source === null
      ? null
      : await tx.razorpayRefund.create({
          data: {
            paymentId: source.paymentId,
            razorpayPaymentId: source.razorpayPaymentId,
            depositTransactionId: entry.depositTransactionId,
            amountPaise: body.amountPaise,
          },
          select: { id: true },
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
      type: 'REFUND',
      leaseId,
      number,
      method: body.method,
      payeeTenantId,
      razorpayRefundRowId: throughRazorpay?.id ?? null,
      // The ledger rows this caused (SPEC rule 8): the REFUND, and the APPLIED rows and both
      // rows of a sweep from the waiting credit applied first.
      refund: entry,
      creditApplied: credit.applied,
      creditSweep: sweep,
    },
  });
  return {
    refundId: entry.depositTransactionId,
    created: true,
    razorpayRefundId: throughRazorpay?.id ?? null,
  };
}

export async function refundFromDeposit(
  depositId: string,
  body: RefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<RefundResult> {
  let done: Awaited<ReturnType<typeof refundInTransaction>>;
  try {
    done = await prisma.$transaction((tx) => refundInTransaction(tx, depositId, body, claims, ip));
  } catch (err) {
    throw refundRequestIdError(err) ?? err;
  }
  const { razorpayRefundId, ...written } = done;
  // Books first, then Razorpay (ARCHITECTURE §5 "Refunds through Razorpay"). Only when made now:
  // a retry gets where it stands, and the poll sends one that was never sent.
  const warnings =
    razorpayRefundId !== null && done.created
      ? await sendRazorpayRefund(razorpayRefundId, {
          actorType: claims.role,
          actorUserId: claims.userId,
          ip,
        })
      : [];
  return {
    deposit: await getDeposit(depositId),
    ...written,
    razorpayRefund:
      razorpayRefundId === null ? null : (await readRazorpayRefundView(razorpayRefundId)).view,
    warnings,
  };
}

// For a wrong amount, the wrong roommate, or a transfer that bounced: the opposite row goes in
// and the Owner records the right refund. Only while the deposit is being settled: SETTLED is
// final. Lease lock only: the reversal names no tenant, and takes no number.
async function reverseInTransaction(
  tx: Prisma.TransactionClient,
  depositId: string,
  refundId: string,
  body: ReverseRefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<void> {
  const target = await tx.deposit.findUnique({
    where: { id: depositId },
    select: { leaseId: true },
  });
  if (!target) {
    throw notFound('Deposit');
  }
  const { leaseId } = target;
  // The deposit's own lease only: undoing a refund puts money back and reads nothing an older
  // lease could change.
  await lockLeaseForUpdate(tx, leaseId);

  const refund = await tx.depositTransaction.findFirst({
    where: { id: refundId, depositId, type: 'REFUND' },
    select: {
      amountPaise: true,
      number: true,
      refundMethod: true,
      reversedBy: { select: { id: true } },
    },
  });
  if (refund === null) {
    throw notFound('Refund');
  }
  const number = refund.number!; // every REFUND has one (CHECK DepositTransaction_links)
  if (refund.refundMethod === 'RAZORPAY') {
    throw razorpayNotReversible(number);
  }
  if (refund.reversedBy !== null) {
    throw alreadyReversed(number);
  }
  const deposit = await readSettlement(tx, depositId);
  assertInSettlement(deposit.status, "its refunds can't be undone");

  const settings = await readBillingSettings(tx);
  const today = todayIn(settings.timezone, new Date()); // after the lock (§1 "Today")
  const entry = await undoRefund(tx, {
    depositId,
    reversesId: refundId,
    amountPaise: -refund.amountPaise, // stored negative
    reason: body.reason,
    occurredOn: today,
  });

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'DEPOSIT_TRANSACTION_CREATED',
    entityType: 'DEPOSIT',
    entityId: depositId,
    reason: body.reason,
    before: { balancePaise: deposit.balancePaise },
    after: { type: 'REFUND_REVERSAL', leaseId, number, refundReversal: entry },
  });
}

export async function reverseDepositRefund(
  depositId: string,
  refundId: string,
  body: ReverseRefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ deposit: DepositDetail }> {
  await prisma.$transaction((tx) =>
    reverseInTransaction(tx, depositId, refundId, body, claims, ip),
  );
  return { deposit: await getDeposit(depositId) };
}
