import type { Prisma } from '../../../generated/prisma/client.js';
import type { DepositStatus, InvoiceType, LeaseStatus } from '../../../generated/prisma/enums.js';
import { AppError, notFound, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toDateOnly, todayIn, toMonthString } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { isLiveStatus, LIVE_LEASE_STATUSES } from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import type { Warning } from '../../lib/warnings.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { sweepCredit, type CreditSweep } from '../credit/credit.sweep.js';
import { writeCreditNote } from '../invoices/invoices.creditNotes.write.js';
import { issueInvoice, type Actor } from '../invoices/invoices.issue.js';
import { ensureRentInvoice, type RentContext } from '../invoices/invoices.rent.js';
import { readMoveOut, readUnpaidDepositInvoice, type MoveOutRead } from './leases.end.reads.js';
import { lockLeaseForUpdate } from './leases.locks.js';
import { planMoveOut, type MoveOutPlan, type PlannedInvoice } from './leases.moveOut.js';
import type { EndLeaseBody } from './leases.schemas.js';
import { getLease, type LeaseDetail } from './leases.service.js';

// POST /leases/:id/end and its preview (piece 26b; ARCHITECTURE §3.1, §5 "Ending a lease").
// ACTIVE or NOTICE → ENDED in one transaction: the final month settled to the day, the
// deposit no longer collected and ready to settle, leftover credit moved into it.
//
// Locks: the Lease FOR UPDATE, then money rows, then the Counters. No Flat or Tenant lock: no
// row of theirs is written, and nothing inserted here points at one (a CREDIT payment has no
// payer), so no foreign key reaches for them either.

// ── Checks (shared with the preview) ──

function notEndable(status: LeaseStatus): AppError {
  return new AppError(
    409,
    status === 'ENDED'
      ? 'This lease has already ended.'
      : `This lease is ${status}. Only an ACTIVE lease or one under notice can be ended.`,
    'INVALID_STATUS',
  );
}

function checkEnd(lease: MoveOutRead, lastDay: Date, today: Date): void {
  if (!isLiveStatus(lease.status)) {
    throw notEndable(lease.status);
  }
  // The draft could never be activated afterwards (§6 item 13) and would block archiving the
  // flat and its tenants. Refused rather than cancelled, because it may be the Owner who is
  // about to do the wrong thing: end a lease they meant to renew.
  if (lease.renewalDraft !== null) {
    throw new AppError(
      409,
      `This lease has a renewal draft from ${toDateOnly(lease.renewalDraft.startDate)}. Cancel that draft before ending the lease.`,
      'RENEWAL_DRAFT_EXISTS',
    );
  }
  const refuse = (message: string): AppError =>
    validationFailed([{ path: ['moveOutDate'], message }]);
  if (lastDay < lease.startDate) {
    throw refuse(`The last day can't be before the start date (${toDateOnly(lease.startDate)}).`);
  }
  // Today is fine: it's billed (SPEC rule 2).
  if (lastDay > today) {
    throw refuse(
      `The last day can't be after today (${toDateOnly(today)}). ${
        lease.status === 'NOTICE'
          ? 'End the lease once they have left.'
          : 'For a future move-out, record notice instead.'
      }`,
    );
  }
}

function planFor(lease: MoveOutRead, lastDay: Date): MoveOutPlan {
  return planMoveOut({
    lease,
    noticedLastDay: lease.moveOutDate, // set exactly while under notice (Lease_move_out)
    lastDay,
    rentInvoices: lease.rentInvoices,
  });
}

// ── Preview ──

export interface EndPreview {
  creditNotes: {
    invoiceId: string;
    number: string; // of the invoice being credited
    month: string; // YYYY-MM
    amountPaise: number;
    alreadyCreditedPaise: number;
    reason: string;
  }[];
  newInvoices: { type: InvoiceType; month: string; description: string; amountPaise: number }[];
  // The deposit invoice that stops being collected, unless credit pays it first.
  depositInvoiceToClose: { id: string; number: string; unpaidPaise: number } | null;
  deposit: { status: DepositStatus; balancePaise: number; requiredPaise: number } | null;
  creditBalancePaise: number; // before the credit notes above
  warnings: Warning[];
}

const INVOICE_TYPE = { RENT: 'RENT', EXTRA_DAYS: 'CHARGE' } as const satisfies Record<
  PlannedInvoice['kind'],
  InvoiceType
>;

// GET /leases/:id/end-preview?moveOutDate=. Writes nothing. Ending can't be undone and issues
// numbered documents, so the form shows this first.
export async function previewEnd(leaseId: string, lastDay: Date): Promise<EndPreview> {
  const lease = await readMoveOut(prisma, leaseId);
  if (lease === null) {
    throw notFound('Lease');
  }
  checkEnd(lease, lastDay, await ownerToday(prisma));
  const plan = planFor(lease, lastDay);
  const unpaid = await readUnpaidDepositInvoice(prisma, leaseId);
  return {
    creditNotes: plan.credits.map((credit) => ({
      ...credit,
      month: toMonthString(credit.month),
    })),
    newInvoices: plan.invoices.map((invoice) => ({
      type: INVOICE_TYPE[invoice.kind],
      month: toMonthString(invoice.month),
      description: invoice.description,
      amountPaise: invoice.amountPaise,
    })),
    depositInvoiceToClose:
      unpaid === null
        ? null
        : {
            id: unpaid.id,
            number: unpaid.number,
            unpaidPaise: unpaid.totalPaise - unpaid.paidPaise,
          },
    deposit:
      lease.deposit === null
        ? null
        : {
            status: lease.deposit.status,
            balancePaise: lease.deposit.balancePaise,
            requiredPaise: lease.depositPaise,
          },
    creditBalancePaise: lease.creditBalancePaise,
    warnings: plan.warnings,
  };
}

// ── End ──

export interface EndResult {
  lease: LeaseDetail; // its deposit, invoices and invoiceSummary are the state after the end
  moveOut: {
    creditNotes: {
      id: string;
      number: string;
      invoiceId: string;
      amountPaise: number;
      reason: string;
    }[];
    invoices: { id: string; type: InvoiceType; month: string; amountPaise: number }[];
    closedInvoice: ClosedInvoice | null;
    sweptPaise: number; // leftover credit moved into the deposit
  };
  warnings: Warning[];
}

// Types, not interfaces, because both go in the audit row's JSON (credit.apply.ts).
type ClosedInvoice = { id: string; number: string; unpaidPaise: number };
type DepositOutcome = {
  depositId: string;
  status: DepositStatus;
  balancePaise: number;
  sweep: CreditSweep | null;
};

async function issuePlanned(
  tx: Prisma.TransactionClient,
  lease: MoveOutRead,
  lastDay: Date,
  planned: PlannedInvoice,
  ctx: RentContext,
): Promise<string> {
  switch (planned.kind) {
    case 'RENT': {
      const result = await ensureRentInvoice(
        tx,
        { ...lease, moveOutDate: lastDay },
        planned.month,
        ctx,
      );
      if (result.outcome !== 'CREATED') {
        // The plan was made under the Lease lock from the same rows, so this is a bug.
        throw new Error(`Final rent was ${result.outcome}, not CREATED`);
      }
      return result.invoiceId;
    }
    case 'EXTRA_DAYS': {
      const invoice = await issueInvoice(tx, {
        type: 'CHARGE',
        leaseId: lease.id,
        lines: [
          { kind: 'OTHER', description: planned.description, amountPaise: planned.amountPaise },
        ],
        ...ctx,
      });
      return invoice.id;
    }
    default: {
      const unreachable: never = planned.kind;
      throw new Error(`Unhandled invoice kind ${String(unreachable)}`);
    }
  }
}

// The deposit stops being collected. What was paid stays on the invoice (and in the deposit);
// the rest isn't owed any more. Not VOID, which can't have money on it.
async function closeDepositInvoice(
  tx: Prisma.TransactionClient,
  leaseId: string,
  now: Date,
): Promise<ClosedInvoice | null> {
  const invoice = await readUnpaidDepositInvoice(tx, leaseId);
  if (invoice === null) {
    return null;
  }
  await tx.invoice.update({
    where: { id: invoice.id },
    data: { status: 'CLOSED', closedAt: now },
  });
  return {
    id: invoice.id,
    number: invoice.number,
    unpaidPaise: invoice.totalPaise - invoice.paidPaise,
  };
}

// PENDING or HELD → IN_SETTLEMENT, with the leftover credit moved in. With nothing at all in
// it there's nothing to settle, so it goes straight to SETTLED. A lease with no deposit gets
// one only if there's credit to settle (§3.4).
async function startSettlement(
  tx: Prisma.TransactionClient,
  leaseId: string,
  today: Date,
  now: Date,
): Promise<DepositOutcome | null> {
  // Read again: credit applied a moment ago may have paid some of the deposit.
  const { creditBalancePaise, deposit } = await tx.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: {
      creditBalancePaise: true,
      deposit: { select: { id: true, balancePaise: true } },
    },
  });
  const balancePaise = (deposit?.balancePaise ?? 0) + creditBalancePaise;
  if (balancePaise === 0) {
    if (deposit === null) {
      return null;
    }
    await tx.deposit.update({
      where: { id: deposit.id },
      data: { status: 'SETTLED', settledAt: now },
    });
    return { depositId: deposit.id, status: 'SETTLED', balancePaise, sweep: null };
  }
  const { id: depositId } =
    deposit === null
      ? await tx.deposit.create({ data: { leaseId, status: 'IN_SETTLEMENT' } })
      : await tx.deposit.update({ where: { id: deposit.id }, data: { status: 'IN_SETTLEMENT' } });
  const sweep = await sweepCredit(tx, { leaseId, depositId, today });
  return { depositId, status: 'IN_SETTLEMENT', balancePaise, sweep };
}

export async function endLease(
  leaseId: string,
  body: EndLeaseBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<EndResult> {
  const lastDay = body.moveOutDate;
  const actor: Actor = { actorType: claims.role, actorUserId: claims.userId, ip };

  const { moveOut, warnings } = await prisma.$transaction(async (tx) => {
    await lockLeaseForUpdate(tx, leaseId);
    const lease = await readMoveOut(tx, leaseId);
    if (lease === null) {
      throw notFound('Lease');
    }
    const settings = await readBillingSettings(tx);
    const now = new Date(); // after the lock (§1 "Today")
    const today = todayIn(settings.timezone, now);
    checkEnd(lease, lastDay, today);
    const plan = planFor(lease, lastDay);

    // Only if it's still live, checked by the UPDATE itself. The Lease lock already makes a
    // second end wait and see ENDED; this is the guard in the database, because ending twice
    // would credit the unused days twice and no CHECK could tell.
    const endNote = body.note ?? null;
    const { count } = await tx.lease.updateMany({
      where: { id: leaseId, status: { in: [...LIVE_LEASE_STATUSES] } },
      data: {
        status: 'ENDED',
        moveOutDate: lastDay,
        endedAt: now,
        endReason: 'MOVED_OUT',
        endNote,
      },
    });
    if (count === 0) {
      throw notEndable('ENDED');
    }

    // Every credit note before any invoice: each kind has its own Counter row, held to the
    // commit, and two rows are always taken in key order (CREDIT_NOTE, INVOICE; §1).
    const creditNotes: EndResult['moveOut']['creditNotes'] = [];
    for (const { invoiceId, amountPaise, reason } of plan.credits) {
      const note = await writeCreditNote(tx, {
        leaseId,
        invoiceId,
        amountPaise,
        reason,
        today,
        actor,
      });
      creditNotes.push({ id: note.id, number: note.number, invoiceId, amountPaise, reason });
    }
    const invoices: EndResult['moveOut']['invoices'] = [];
    for (const planned of plan.invoices) {
      invoices.push({
        id: await issuePlanned(tx, lease, lastDay, planned, { issueDate: today, settings, actor }),
        type: INVOICE_TYPE[planned.kind],
        month: toMonthString(planned.month),
        amountPaise: planned.amountPaise,
      });
    }

    // Credit that was already waiting pays what's still owed before any of it is swept (SPEC
    // rule 10). The documents above did this too, but there may have been none.
    const { applied: creditApplied } = await applyLeaseCredit(tx, leaseId, { today });

    // Only now: credit may have paid some of the deposit invoice, which needs the deposit to
    // still be PENDING or HELD (payInvoice).
    const closedInvoice = await closeDepositInvoice(tx, leaseId, now);
    const deposit = await startSettlement(tx, leaseId, today, now);

    await recordAudit(tx, {
      ...actor,
      action: 'LEASE_ENDED',
      entityType: 'LEASE',
      entityId: leaseId,
      before: {
        status: lease.status,
        moveOutDate: lease.moveOutDate === null ? null : toDateOnly(lease.moveOutDate),
        depositStatus: lease.deposit?.status ?? null,
        depositBalancePaise: lease.deposit?.balancePaise ?? null,
      },
      after: {
        status: 'ENDED',
        moveOutDate: toDateOnly(lastDay),
        endedAt: now.toISOString(),
        endReason: 'MOVED_OUT',
        endNote,
        // Each has its own entry too, with the credit it applied.
        creditNoteIds: creditNotes.map((note) => note.id),
        invoiceIds: invoices.map((invoice) => invoice.id),
        closedInvoice,
        // The ledger rows written here (SPEC rule 8): credit applied, and both of the sweep.
        creditApplied,
        deposit,
      },
    });
    return {
      moveOut: {
        creditNotes,
        invoices,
        closedInvoice,
        sweptPaise: deposit?.sweep?.amountPaise ?? 0,
      },
      warnings: plan.warnings,
    };
  });
  return { lease: await getLease(leaseId), moveOut, warnings };
}
