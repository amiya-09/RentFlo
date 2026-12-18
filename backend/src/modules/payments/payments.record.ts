import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound, validationFailed, type ErrorDetail } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { allocateNumber } from '../../lib/counter.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { lockTenantsForShare } from '../../lib/tenantLocks.js';
import {
  applyLeaseCredit,
  type CreditOutcome,
  type AppliedCredit,
} from '../credit/credit.apply.js';
import { getInvoice } from '../invoices/invoices.service.js';
import type { InvoiceDetail } from '../invoices/invoices.views.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { readPayable } from './payments.reads.js';
import type { RecordPaymentBody } from './payments.schemas.js';
import { getPaymentItem } from './payments.service.js';
import { payInvoice } from './payments.settle.js';
import type { PaymentListItem } from './payments.views.js';

// POST /invoices/:id/payments (piece 25b; ARCHITECTURE §2.7, §3.3): money the Owner received
// outside the app. The invoice takes what it can; the rest becomes lease credit, which pays
// the lease's other unpaid invoices at once.

export interface RecordPaymentResult {
  payment: PaymentListItem;
  invoice: InvoiceDetail;
  created: boolean; // false: this requestId was recorded before, and that payment is returned
  // Where the excess went. null on a replay: nothing moved now, and the first response (or
  // the lease's credit statement) says what it did.
  credit: (AppliedCredit & { createdPaise: number }) | null;
}

function requestIdUsed(): AppError {
  return validationFailed([
    {
      path: ['requestId'],
      message:
        'This request was already used to record a different payment. Reload the form and try again.',
    },
  ]);
}

// The payment this requestId already made, or null. A retry sends the same payment again; the
// same id on anything else is a client bug, refused rather than answered with a payment that
// isn't the one being asked for.
async function findReplay(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  body: RecordPaymentBody,
): Promise<{ id: string } | null> {
  const stored = await tx.payment.findUnique({ where: { requestId: body.requestId } });
  if (!stored) {
    return null;
  }
  const same =
    stored.invoiceId === invoiceId &&
    stored.amountPaise === body.amountPaise &&
    stored.method === body.method &&
    stored.paidOn?.getTime() === body.paidOn.getTime() &&
    stored.paidByTenantId === body.payerTenantId;
  if (!same) {
    throw requestIdUsed();
  }
  return { id: stored.id };
}

// An archived member is refused (piece 27c), like a charge. A lease with an archived member
// owes nothing, so all of the money would become credit: owed to an archived tenant, which
// SPEC rule 6 forbids. The Owner unarchives them first.
async function recordInTransaction(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  body: RecordPaymentBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ paymentId: string; credit: RecordPaymentResult['credit'] }> {
  // Unlocked: only to learn which lease to lock. An invoice never moves to another lease.
  const target = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { leaseId: true },
  });
  if (!target) {
    throw notFound('Invoice');
  }
  const { leaseId } = target;

  // The payer BEFORE the lease (Tenant → Lease, ARCHITECTURE §1). The new row's foreign key
  // locks the payer's Tenant row anyway, when it's inserted. Left until then, a tenant
  // archive that already holds that Tenant and wants this Lease would deadlock with us, and
  // we'd be holding the Counter (race R-payarch).
  await lockTenantsForShare(tx, [body.payerTenantId]);
  await lockLeaseForUpdate(tx, leaseId);

  // Before every other check: a retry must get its payment back even if the invoice or the
  // day would be refused by now.
  const replay = await findReplay(tx, invoiceId, body);
  if (replay) {
    return { paymentId: replay.id, credit: null };
  }

  await assertNoArchivedMember(tx, leaseId, { action: 'recording this payment' });
  const { invoice, availablePaise } = await readPayable(tx, invoiceId);
  if (invoice.status === 'VOID') {
    throw new AppError(
      409,
      `${invoice.number} is VOID, so it can't take a payment.`,
      'INVALID_STATUS',
    );
  }
  if (invoice.status === 'CLOSED') {
    throw new AppError(
      409,
      `${invoice.number} was closed when the lease ended, so it can't take a payment. Record the money on another invoice of this lease, or raise a charge for damages.`,
      'INVALID_STATUS',
    );
  }
  const settings = await readBillingSettings(tx);
  const today = todayIn(settings.timezone, new Date()); // after the locks (§1 "Today")
  const payer = await tx.leaseTenant.findUnique({
    where: { leaseId_tenantId: { leaseId, tenantId: body.payerTenantId } },
    select: { tenantId: true },
  });
  // Both at once, so the form can mark both fields.
  const problems: ErrorDetail[] = [];
  if (body.paidOn > today) {
    problems.push({
      path: ['paidOn'],
      message: `The payment date can't be after today (${toDateOnly(today)}).`,
    });
  }
  if (!payer) {
    problems.push({
      path: ['payerTenantId'],
      message: 'The payer must be a tenant on this lease.',
    });
  }
  if (problems.length > 0) {
    throw validationFailed(problems);
  }

  // A PAID invoice takes nothing, so all of it becomes credit: rent handed over before next
  // month's invoice exists.
  const appliedPaise = Math.min(body.amountPaise, availablePaise);
  const excessPaise = body.amountPaise - appliedPaise;

  // The LAST lock (counter.ts). Numbered in the year it's recorded, not paidOn's: a backdated
  // entry in January would otherwise add a number to last year's finished series.
  const receiptNumber = await allocateNumber(tx, 'RECEIPT', today.getUTCFullYear());
  const payment = await tx.payment.create({
    data: {
      invoiceId,
      paidByTenantId: body.payerTenantId,
      method: body.method,
      status: 'SUCCEEDED',
      amountPaise: body.amountPaise,
      appliedPaise,
      receiptNumber,
      reference: body.reference ?? null,
      paidOn: body.paidOn, // paidAt stays null: the Owner knows the day, not the moment
      requestId: body.requestId,
    },
    select: { id: true },
  });
  const deposit =
    appliedPaise === 0
      ? null
      : await payInvoice(tx, invoice, {
          id: payment.id,
          appliedPaise,
          occurredOn: body.paidOn, // the day the money arrived, on the deposit's statement too
        });

  let outcome: CreditOutcome;
  if (excessPaise > 0) {
    await tx.creditTransaction.create({
      data: {
        leaseId,
        type: 'OVERPAYMENT',
        amountPaise: excessPaise,
        paymentId: payment.id,
        occurredOn: body.paidOn,
      },
    });
    await tx.lease.update({
      where: { id: leaseId },
      data: { creditBalancePaise: { increment: excessPaise } },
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

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'PAYMENT_RECORDED_OFFLINE',
    entityType: 'PAYMENT',
    entityId: payment.id,
    after: {
      receiptNumber,
      leaseId,
      invoiceId,
      invoiceNumber: invoice.number,
      method: body.method,
      amountPaise: body.amountPaise,
      appliedPaise,
      paidOn: toDateOnly(body.paidOn),
      payerTenantId: body.payerTenantId,
      // The ledger rows this caused (SPEC rule 8): the deposit COLLECTION, the OVERPAYMENT,
      // the APPLIED rows and both rows of a sweep.
      deposit,
      creditCreatedPaise: excessPaise,
      creditApplied: credit.applied,
      creditSweep: sweep,
    },
  });
  return { paymentId: payment.id, credit: { createdPaise: excessPaise, ...credit } };
}

export async function recordPayment(
  invoiceId: string,
  body: RecordPaymentBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<RecordPaymentResult> {
  let recorded: Awaited<ReturnType<typeof recordInTransaction>>;
  try {
    recorded = await prisma.$transaction((tx) =>
      recordInTransaction(tx, invoiceId, body, claims, ip),
    );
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
    payment: await getPaymentItem(recorded.paymentId),
    invoice: await getInvoice(invoiceId),
    created: recorded.credit !== null,
    credit: recorded.credit,
  };
}
