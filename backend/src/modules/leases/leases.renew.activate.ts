import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { AppError, atField, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { addDays, firstDayOfMonth, toDateOnly, toMonthString } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import { isLiveStatus, LIVE_LEASE_STATUSES } from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import type { Warning } from '../../lib/warnings.js';
import { applyLeaseCredit, type CreditApplication } from '../credit/credit.apply.js';
import { transferCredit, type CreditTransfer } from '../credit/credit.transfer.js';
import { writeTransfer, type DepositEntry } from '../deposits/deposits.ledger.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import { issueInvoice, type Actor } from '../invoices/invoices.issue.js';
import { rentForMonth, type RentContext } from '../invoices/invoices.rent.js';
import { checkNoPendingPayment } from '../payments/payments.pending.js';
import { depositStatusFor, OPEN_DEPOSIT_STATUSES } from '../payments/payments.rules.js';
import { readMoveOut, readUnpaidDepositInvoice, type MoveOutRead } from './leases.end.reads.js';
import { planMoveOut, type MoveOutPlan } from './leases.moveOut.js';
import {
  closeDepositInvoice,
  previewMoveOut,
  writeMoveOut,
  type ClosedInvoice,
  type MoveOutDocuments,
  type MoveOutPreview,
} from './leases.moveOut.write.js';
import {
  activatableFrom,
  projectCredit,
  splitDeposit,
  type DepositSplit,
} from './leases.renew.rules.js';

// Activating a renewal (piece 28b, ARCHITECTURE §3.1 and §5 "Activating a renewal"). The lease
// it renews ends on the day before the renewal starts, settled to that day exactly as `end`
// settles it, and its deposit and credit move across. The tenants are staying, so nothing is
// refunded and no deposit is settled: the money follows them.
//
// activateLease (leases.activate.ts) takes the locks and runs the checks every activation
// shares; these are the renewal's own checks and writes, in the order it calls them.

// ── Checks ──

// The lease being renewed must still be live: once ENDED its rent and deposit are settled,
// and nothing would move. `end` refuses while a renewal draft exists, so only a lease ended
// some other way (or a bug) gets here.
export function checkPreviousLive(previous: { status: LeaseStatus; moveOutDate: Date | null }) {
  if (isLiveStatus(previous.status)) {
    return;
  }
  const ended =
    previous.status === 'ENDED' && previous.moveOutDate !== null
      ? `ended on ${toDateOnly(previous.moveOutDate)}`
      : `is ${previous.status}`;
  throw new AppError(
    409,
    `The lease this renews ${ended}, so there's nothing to renew. Cancel this draft and create a new lease.`,
    'INVALID_STATUS',
  );
}

export function checkWindow(renewalStart: Date, today: Date): void {
  const from = activatableFrom(renewalStart);
  if (today >= from) {
    return;
  }
  const message = `This renewal starts on ${toDateOnly(renewalStart)}. It can be activated from ${toDateOnly(from)}, the first day of the month the current lease's last day (${toDateOnly(addDays(renewalStart, -1))}) falls in.`;
  throw atField(new AppError(409, message, 'RENEWAL_NOT_DUE'), ['startDate']);
}

// ── Writes ──

const ENDED_REASON = 'RENEWED';

// Step 1, before the renewal becomes ACTIVE: Lease_one_live_per_flat is a unique index, checked
// on every statement, so the flat must never have two live leases even for a moment inside
// this transaction. The status condition is the database's own guard against ending it twice.
export async function endPrevious(
  tx: Prisma.TransactionClient,
  previous: MoveOutRead,
  renewalStart: Date,
  now: Date,
): Promise<Date> {
  const lastDay = addDays(renewalStart, -1);
  const { count } = await tx.lease.updateMany({
    where: { id: previous.id, status: { in: [...LIVE_LEASE_STATUSES] } },
    data: {
      status: 'ENDED',
      moveOutDate: lastDay,
      endedAt: now,
      endReason: ENDED_REASON,
      endNote: `Renewed: the renewal starts on ${toDateOnly(renewalStart)}`,
    },
  });
  if (count === 0) {
    // Checked under the lock a moment ago, so this is a bug.
    throw new Error(`Lease ${previous.id} was not live when its renewal was activated`);
  }
  return lastDay;
}

function planFor(previous: MoveOutRead, lastDay: Date): MoveOutPlan {
  return planMoveOut({
    lease: previous,
    noticedLastDay: previous.moveOutDate, // set exactly while under notice (Lease_move_out)
    lastDay,
    rentInvoices: previous.rentInvoices,
  });
}

// Types, not interfaces, because they go in the audit rows' JSON (credit.apply.ts says why).
type DepositMove = {
  depositId: string;
  transfer: DepositEntry | null; // null when it held nothing
};
type RenewalDeposit = { depositId: string; transfer: DepositEntry | null } | null;

export interface RenewalMove {
  previousLease: {
    id: string;
    moveOut: MoveOutDocuments & { closedInvoice: ClosedInvoice | null };
  };
  transfer: {
    deposit: DepositSplit;
    credit: { carriedOverPaise: number };
    topUpInvoice: { id: string; number: string; amountPaise: number } | null;
  };
  warnings: Warning[];
}

interface MoveInput {
  previous: MoveOutRead; // read under the old lease's lock, before step 1
  renewal: { id: string; startDate: Date; depositPaise: number };
  lastDay: Date;
  today: Date;
  now: Date;
  ctx: RentContext;
}

// The old deposit, once credit has paid what it could of its invoice: all of it moves out.
async function emptyOldDeposit(
  tx: Prisma.TransactionClient,
  previousId: string,
  today: Date,
  now: Date,
): Promise<{ heldPaise: number; move: DepositMove | null }> {
  const deposit = await tx.deposit.findUnique({
    where: { leaseId: previousId },
    select: { id: true, status: true, balancePaise: true },
  });
  if (deposit === null) {
    return { heldPaise: 0, move: null };
  }
  if (!OPEN_DEPOSIT_STATUSES.some((open) => open === deposit.status)) {
    // A live lease's deposit is PENDING or HELD (§3.4), so this is a bug.
    throw new Error(`Deposit ${deposit.id} is ${deposit.status} on a live lease`);
  }
  const transfer =
    deposit.balancePaise === 0
      ? null
      : await writeTransfer(tx, {
          depositId: deposit.id,
          type: 'TRANSFER_OUT',
          amountPaise: deposit.balancePaise,
          occurredOn: today,
        });
  // Its outcome then reads TRANSFERRED (or NOTHING_HELD), derived from the ledger.
  await tx.deposit.update({
    where: { id: deposit.id },
    data: { status: 'SETTLED', settledAt: now },
  });
  return { heldPaise: deposit.balancePaise, move: { depositId: deposit.id, transfer } };
}

// The renewal's Deposit row comes first, so the top-up's payments (by credit, inside
// issueInvoice) are collected into it (piece 25's rule).
async function fillNewDeposit(
  tx: Prisma.TransactionClient,
  renewalId: string,
  split: DepositSplit,
  today: Date,
): Promise<RenewalDeposit> {
  if (split.requiredPaise === 0) {
    return null; // no deposit on the renewal: all of the old one became credit
  }
  const { id: depositId } = await tx.deposit.create({
    data: {
      leaseId: renewalId,
      status: depositStatusFor(split.intoDepositPaise, split.requiredPaise),
    },
    select: { id: true },
  });
  const transfer =
    split.intoDepositPaise === 0
      ? null
      : await writeTransfer(tx, {
          depositId,
          type: 'TRANSFER_IN',
          amountPaise: split.intoDepositPaise,
          occurredOn: today,
        });
  return { depositId, transfer };
}

function topUpDescription(split: DepositSplit): string {
  return split.carriedOverPaise === 0
    ? 'Security deposit'
    : `Security deposit (${formatRupees(split.carriedOverPaise)} carried over from the previous lease)`;
}

// Steps 3 to 8. The old lease is ENDED and the renewal ACTIVE when this runs; both are held
// FOR UPDATE, so every money row written here belongs to a lease this transaction holds.
export async function moveToRenewal(
  tx: Prisma.TransactionClient,
  { previous, renewal, lastDay, today, now, ctx }: MoveInput,
): Promise<RenewalMove> {
  const plan = planFor(previous, lastDay);

  // 3. The old lease's rent, settled to its last day: credit notes, then invoices.
  const documents = await writeMoveOut(tx, previous, lastDay, plan, ctx);
  // 4. Waiting credit pays what the old lease still owes, its deposit invoice included (its
  //    deposit is still PENDING or HELD), before anything moves.
  const { applied: creditApplied } = await applyLeaseCredit(tx, previous.id, { today });
  // 5. Whatever is still unpaid of the deposit invoice is no longer collected there. The
  //    renewal's top-up covers it.
  const closedInvoice = await closeDepositInvoice(tx, previous.id, now);

  // 6. The old deposit moves out, and is SETTLED.
  const { heldPaise, move: depositOut } = await emptyOldDeposit(tx, previous.id, today, now);
  // 7. So does the old credit.
  const { creditBalancePaise: creditPaise } = await tx.lease.findUniqueOrThrow({
    where: { id: previous.id },
    select: { creditBalancePaise: true },
  });
  const renewalFrom = `the renewal from ${toDateOnly(renewal.startDate)}`;
  const creditOut: CreditTransfer | null =
    creditPaise === 0
      ? null
      : await transferCredit(tx, {
          leaseId: previous.id,
          type: 'TRANSFER_OUT',
          amountPaise: creditPaise,
          reason: `Moved to ${renewalFrom}`,
          occurredOn: today,
        });

  // 8. Into the renewal: its deposit, then credit, then the top-up (which credit may pay).
  const split = splitDeposit(heldPaise, renewal.depositPaise);
  const depositIn = await fillNewDeposit(tx, renewal.id, split, today);
  const creditIn: CreditTransfer[] = [];
  if (split.toCreditPaise > 0) {
    creditIn.push(
      await transferCredit(tx, {
        leaseId: renewal.id,
        type: 'TRANSFER_IN',
        amountPaise: split.toCreditPaise,
        reason: `Deposit from the previous lease above the new ${formatRupees(split.requiredPaise)}`,
        occurredOn: today,
      }),
    );
  }
  if (creditPaise > 0) {
    creditIn.push(
      await transferCredit(tx, {
        leaseId: renewal.id,
        type: 'TRANSFER_IN',
        amountPaise: creditPaise,
        reason: 'Credit from the previous lease',
        occurredOn: today,
      }),
    );
  }
  let topUpInvoice: RenewalMove['transfer']['topUpInvoice'] = null;
  if (split.billedPaise > 0 && depositIn !== null) {
    const invoice = await issueInvoice(tx, {
      type: 'DEPOSIT',
      leaseId: renewal.id,
      lines: [
        { kind: 'DEPOSIT', description: topUpDescription(split), amountPaise: split.billedPaise },
      ],
      ...ctx,
    });
    await tx.deposit.update({
      where: { id: depositIn.depositId },
      data: { invoiceId: invoice.id },
    });
    topUpInvoice = { ...invoice, amountPaise: split.billedPaise };
  }

  await auditPreviousEnded(tx, ctx.actor, {
    previous,
    lastDay,
    now,
    renewalId: renewal.id,
    documents,
    closedInvoice,
    creditApplied,
    depositOut,
    creditOut,
  });
  return {
    previousLease: { id: previous.id, moveOut: { ...documents, closedInvoice } },
    transfer: {
      deposit: split,
      credit: { carriedOverPaise: creditPaise },
      topUpInvoice,
    },
    warnings: plan.warnings,
  };
}

// The ledger rows written on the renewal, for its LEASE_ACTIVATED row: the other halves of
// what auditPreviousEnded records.
export function renewalAuditRows(move: RenewalMove) {
  return {
    previousLeaseId: move.previousLease.id,
    depositCarriedOverPaise: move.transfer.deposit.carriedOverPaise,
    creditCarriedOverPaise: move.transfer.credit.carriedOverPaise,
    topUpInvoiceId: move.transfer.topUpInvoice?.id ?? null,
  };
}

async function auditPreviousEnded(
  tx: Prisma.TransactionClient,
  actor: Actor,
  entry: {
    previous: MoveOutRead;
    lastDay: Date;
    now: Date;
    renewalId: string;
    documents: MoveOutDocuments;
    closedInvoice: ClosedInvoice | null;
    creditApplied: CreditApplication[];
    depositOut: DepositMove | null;
    creditOut: CreditTransfer | null;
  },
): Promise<void> {
  const { previous, documents } = entry;
  await recordAudit(tx, {
    ...actor,
    action: 'LEASE_ENDED',
    entityType: 'LEASE',
    entityId: previous.id,
    before: {
      status: previous.status,
      moveOutDate: previous.moveOutDate === null ? null : toDateOnly(previous.moveOutDate),
      depositStatus: previous.deposit?.status ?? null,
      depositBalancePaise: previous.deposit?.balancePaise ?? null,
    },
    after: {
      status: 'ENDED',
      moveOutDate: toDateOnly(entry.lastDay),
      endedAt: entry.now.toISOString(),
      endReason: ENDED_REASON,
      renewalId: entry.renewalId,
      creditNoteIds: documents.creditNotes.map((note) => note.id),
      invoiceIds: documents.invoices.map((invoice) => invoice.id),
      closedInvoice: entry.closedInvoice,
      // The ledger rows written on this lease (SPEC rule 8).
      creditApplied: entry.creditApplied,
      deposit: entry.depositOut,
      creditTransfer: entry.creditOut,
    },
  });
}

// ── Preview ──

export interface ActivatePreview {
  // The lease this renews and what ending it writes; null for a lease that renews nothing.
  previousLease: ({ id: string; lastDay: string } & MoveOutPreview) | null;
  deposit: DepositSplit;
  credit: { carriedOverPaise: number }; // the old lease's credit, moving to the renewal
  rent: { month: string; amountPaise: number } | null; // this month's, billed at activation
  warnings: Warning[];
}

async function readPayable(previousId: string) {
  const invoices = await prisma.invoice.findMany({
    where: { leaseId: previousId, status: { in: [...UNPAID_INVOICE_STATUSES] } },
    select: {
      id: true,
      type: true,
      totalPaise: true,
      paidPaise: true,
      payments: { where: { status: 'PENDING' }, select: { amountPaise: true } },
    },
    orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
  });
  return invoices.map((invoice) => ({
    id: invoice.id,
    availablePaise:
      invoice.totalPaise -
      invoice.paidPaise -
      invoice.payments.reduce((sum, payment) => sum + payment.amountPaise, 0),
    isDeposit: invoice.type === 'DEPOSIT',
  }));
}

// GET /leases/:id/activate-preview. Writes nothing. Activating a renewal ends the lease it
// renews and issues numbered documents, so the form shows this first, as `end` does. Unlocked
// reads: the activation plans again under its locks. It refuses what makes the preview
// meaningless (not a draft, the old lease not live, too early, the old deposit invoice being
// paid online); the roster and flat checks come back from the activation itself.
export async function previewActivation(leaseId: string): Promise<ActivatePreview> {
  const lease = await prisma.lease.findUnique({
    where: { id: leaseId },
    select: {
      id: true,
      status: true,
      startDate: true,
      moveOutDate: true,
      monthlyRentPaise: true,
      depositPaise: true,
      previousLeaseId: true,
    },
  });
  if (lease === null) {
    throw notFound('Lease');
  }
  if (lease.status !== 'DRAFT') {
    throw new AppError(
      409,
      `This lease is ${lease.status}. Only a DRAFT lease can be activated.`,
      'INVALID_STATUS',
    );
  }
  const today = await ownerToday(prisma);
  const month = firstDayOfMonth(today);
  const rent = rentForMonth(lease, month);
  const rentPreview = rent.billable
    ? { month: toMonthString(month), amountPaise: rent.totalPaise }
    : null;

  if (lease.previousLeaseId === null) {
    return {
      previousLease: null,
      deposit: splitDeposit(0, lease.depositPaise),
      credit: { carriedOverPaise: 0 },
      rent: rentPreview,
      warnings: [],
    };
  }
  const previous = await readMoveOut(prisma, lease.previousLeaseId);
  if (previous === null) {
    throw notFound('Lease');
  }
  checkPreviousLive(previous);
  checkWindow(lease.startDate, today);
  const depositInvoice = await readUnpaidDepositInvoice(prisma, previous.id);
  checkNoPendingPayment(depositInvoice, 'Activate the renewal');
  const lastDay = addDays(lease.startDate, -1);
  const plan = planFor(previous, lastDay);
  const projected = projectCredit({
    heldPaise: previous.deposit?.balancePaise ?? 0,
    creditPaise: previous.creditBalancePaise,
    unpaid: await readPayable(previous.id),
    creditNotes: plan.credits,
    newInvoicesPaise: plan.invoices.map((invoice) => invoice.amountPaise),
  });
  return {
    previousLease: {
      id: previous.id,
      lastDay: toDateOnly(lastDay),
      ...previewMoveOut(plan, depositInvoice),
    },
    deposit: splitDeposit(projected.heldPaise, lease.depositPaise),
    credit: { carriedOverPaise: projected.creditPaise },
    rent: rentPreview,
    warnings: plan.warnings,
  };
}
