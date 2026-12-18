import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { AppError, atField, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { applyLeaseCredit, type CreditApplication } from '../credit/credit.apply.js';
import { writeDepositRelease, type CreditTransfer } from '../credit/credit.transfer.js';
import { writeRelease, type DepositEntry } from '../deposits/deposits.ledger.js';
import { readDepositChange } from '../deposits/deposits.reads.js';
import { writeVoid } from '../invoices/invoices.corrections.js';
import { issueInvoice, type Actor } from '../invoices/invoices.issue.js';
import { depositStatusFor } from '../payments/payments.rules.js';
import { lockLeaseForUpdate } from './leases.locks.js';
import type { ChangeDepositBody } from './leases.schemas.js';
import { getLease, type LeaseDetail } from './leases.service.js';

// POST /leases/:id/deposit-amount (piece 28e, §6 item 17; ARCHITECTURE §5 "Changing the
// deposit"). A deposit billed wrongly, or renegotiated, on a live lease. DEPOSIT invoices
// can't be credited or voided on their own (they follow the deposit), so this is the one way
// to change what the tenants owe for it. B is what the deposit holds now:
//   1. The DEPOSIT invoice still being collected stops: VOID if nothing was paid on it (as if
//      never issued), CLOSED if some was (the paid part stays, and is in B).
//   2. New amount above B: a new DEPOSIT invoice for the difference.
//   3. New amount below B: the money above it is RELEASEd to the lease's credit, which pays
//      its unpaid invoices at once or waits for the next one.
//   4. lease.depositPaise is the new amount, and the deposit's status follows (HELD once all
//      of it is in).
//
//   ₹60,000 billed, nothing paid → ₹50,000:  void it, bill ₹50,000
//   ₹60,000 paid → ₹70,000:                   bill ₹10,000
//   ₹20,000 paid of ₹60,000 → ₹70,000:        close it, bill ₹50,000
//   ₹60,000 paid → ₹50,000:                   release ₹10,000 to credit
//
// Locks: the Lease FOR UPDATE, then money rows, then the INVOICE Counter (inside issueInvoice).

// Only a live lease. A draft's deposit is a field of the draft; an ended lease's deposit is
// settled from what was collected.
export function checkDepositChange(
  lease: { status: LeaseStatus; depositPaise: number },
  depositPaise: number,
): void {
  if (lease.status === 'DRAFT') {
    throw new AppError(
      409,
      'This lease is a DRAFT, so nothing has been billed yet. Edit the draft to change its deposit.',
      'INVALID_STATUS',
    );
  }
  if (lease.status === 'ENDED' || lease.status === 'CANCELLED') {
    throw new AppError(
      409,
      lease.status === 'ENDED'
        ? 'This lease has ended. Its deposit is settled from what was collected, so its amount no longer changes.'
        : 'This lease is CANCELLED.',
      'INVALID_STATUS',
    );
  }
  if (depositPaise === lease.depositPaise) {
    throw atField(new AppError(400, `The deposit is already ${formatRupees(depositPaise)}.`), [
      'depositPaise',
    ]);
  }
}

type DepositChangeRead = NonNullable<Awaited<ReturnType<typeof readDepositChange>>>;
type OpenInvoice = DepositChangeRead['invoices'][number];

// A Razorpay order in progress has reserved part of the invoice, and its capture would land
// on a closed or voided one. None can exist until Phase 5, which must let it finish (or fail)
// first, as `end` will.
function checkNoPendingPayment(invoice: OpenInvoice): void {
  const pendingPaise = invoice.payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
  if (pendingPaise > 0) {
    throw new AppError(
      409,
      `A payment of ${formatRupees(pendingPaise)} is in progress on ${invoice.number}. Change the deposit once it has finished.`,
      'INVALID_STATUS',
    );
  }
}

// Types, not interfaces, because they go in the audit row's JSON (credit.apply.ts says why).
type StoppedInvoice = {
  id: string;
  number: string;
  status: 'VOID' | 'CLOSED';
  paidPaise: number; // stays on a CLOSED one, and in the deposit
  unpaidPaise: number; // no longer owed
};
type NewDepositInvoice = { id: string; number: string; amountPaise: number };

export type DepositChange = {
  fromPaise: number;
  toPaise: number;
  heldPaise: number; // B: what the deposit held when it was changed
  stoppedInvoice: StoppedInvoice | null;
  newInvoice: NewDepositInvoice | null;
  releasedPaise: number; // moved from the deposit to the lease's credit
  creditApplied: CreditApplication[]; // what that credit (or credit already waiting) paid
};

export interface ChangeDepositResult {
  lease: LeaseDetail;
  depositChange: DepositChange;
}

// Step 1. Nothing paid: VOID, the invoice's usual way out (Invoice_void needs paid = 0).
// Some paid: CLOSED, as `end` and renewal activation leave one.
async function stopOpenInvoice(
  tx: Prisma.TransactionClient,
  invoice: OpenInvoice,
  reason: string,
  now: Date,
): Promise<StoppedInvoice> {
  checkNoPendingPayment(invoice);
  const unpaidPaise = invoice.totalPaise - invoice.paidPaise;
  if (invoice.paidPaise === 0) {
    await writeVoid(tx, invoice.id, invoice.totalPaise, reason);
  } else {
    await tx.invoice.update({
      where: { id: invoice.id },
      data: { status: 'CLOSED', closedAt: now },
    });
  }
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.paidPaise === 0 ? 'VOID' : 'CLOSED',
    paidPaise: invoice.paidPaise,
    unpaidPaise,
  };
}

function newInvoiceDescription(fromPaise: number, toPaise: number, heldPaise: number): string {
  const changed = `Security deposit, changed from ${formatRupees(fromPaise)} to ${formatRupees(toPaise)}`;
  return heldPaise === 0 ? changed : `${changed} (${formatRupees(heldPaise)} already held)`;
}

async function changeInTransaction(
  tx: Prisma.TransactionClient,
  leaseId: string,
  body: ChangeDepositBody,
  actor: Actor,
): Promise<DepositChange> {
  await lockLeaseForUpdate(tx, leaseId);
  const lease = await readDepositChange(tx, leaseId);
  if (lease === null) {
    throw notFound('Lease');
  }
  checkDepositChange(lease, body.depositPaise);
  const settings = await readBillingSettings(tx);
  const now = new Date(); // after the lock (§1 "Today")
  const today = todayIn(settings.timezone, now);
  const { reason, depositPaise: toPaise } = body;
  const fromPaise = lease.depositPaise;
  const heldPaise = lease.deposit?.balancePaise ?? 0;

  const [open, ...more] = lease.invoices;
  if (more.length > 0) {
    throw new Error(`Lease ${leaseId} has more than one open DEPOSIT invoice`); // see the read
  }
  const stoppedInvoice = open === undefined ? null : await stopOpenInvoice(tx, open, reason, now);

  // First, so everything after this reads the new amount. (Credit paying the new invoice sets
  // the deposit's status as it collects; step 4 sets it again from the final balance anyway.)
  await tx.lease.update({ where: { id: leaseId }, data: { depositPaise: toPaise } });

  let depositId = lease.deposit?.id ?? null;
  let newInvoice: NewDepositInvoice | null = null;
  let releasedPaise = 0;
  let release: { deposit: DepositEntry; credit: CreditTransfer } | null = null;
  let creditApplied: CreditApplication[] = [];
  if (toPaise > heldPaise) {
    // 2. The Deposit row first, so payments on the invoice (credit inside issueInvoice
    //    included) are collected into it (piece 25's rule). A lease activated with no deposit
    //    has none yet.
    depositId ??= (
      await tx.deposit.create({ data: { leaseId, status: 'PENDING' }, select: { id: true } })
    ).id;
    const amountPaise = toPaise - heldPaise;
    const invoice = await issueInvoice(tx, {
      type: 'DEPOSIT',
      leaseId,
      lines: [
        {
          kind: 'DEPOSIT',
          description: newInvoiceDescription(fromPaise, toPaise, heldPaise),
          amountPaise,
        },
      ],
      issueDate: today,
      settings,
      actor,
    });
    await tx.deposit.update({ where: { id: depositId }, data: { invoiceId: invoice.id } });
    newInvoice = { ...invoice, amountPaise };
  } else if (toPaise < heldPaise && depositId !== null) {
    // 3. Out of the deposit, onto the credit, then the credit pays what it can.
    releasedPaise = heldPaise - toPaise;
    release = {
      deposit: await writeRelease(tx, {
        depositId,
        amountPaise: releasedPaise,
        reason,
        occurredOn: today,
      }),
      credit: await writeDepositRelease(tx, {
        leaseId,
        amountPaise: releasedPaise,
        reason,
        occurredOn: today,
      }),
    };
    ({ applied: creditApplied } = await applyLeaseCredit(tx, leaseId, { today }));
  }

  // 4. Against the new amount. Read again: credit may have paid the new invoice.
  if (depositId !== null) {
    const { balancePaise } = await tx.deposit.findUniqueOrThrow({
      where: { id: depositId },
      select: { balancePaise: true },
    });
    await tx.deposit.update({
      where: { id: depositId },
      data: { status: depositStatusFor(balancePaise, toPaise) },
    });
  }

  const change: DepositChange = {
    fromPaise,
    toPaise,
    heldPaise,
    stoppedInvoice,
    newInvoice,
    releasedPaise,
    creditApplied,
  };
  await recordAudit(tx, {
    ...actor,
    action: 'LEASE_UPDATED',
    entityType: 'LEASE',
    entityId: leaseId,
    reason,
    before: {
      depositPaise: fromPaise,
      depositStatus: lease.deposit?.status ?? null,
      depositBalancePaise: heldPaise,
    },
    // The rows written (SPEC rule 8): the invoice stopped and the one issued, both halves of
    // the release, and the credit applied.
    after: { depositPaise: toPaise, depositId, ...change, release },
  });
  return change;
}

export async function changeDepositAmount(
  leaseId: string,
  body: ChangeDepositBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<ChangeDepositResult> {
  const actor: Actor = { actorType: claims.role, actorUserId: claims.userId, ip };
  const depositChange = await prisma.$transaction((tx) =>
    changeInTransaction(tx, leaseId, body, actor),
  );
  return { lease: await getLease(leaseId), depositChange };
}
