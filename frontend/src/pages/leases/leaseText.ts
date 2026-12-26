import type { Warning } from '@/api/common';
import type {
  ActivatedLease,
  DepositChange,
  EndedLease,
  InviteResult,
  LeaseDetail,
} from '@/api/leases';
import type { CheckedPayment } from '@/api/payments';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { joinList } from '@/lib/text';

// Sentences about a lease that more than one screen, or a test, needs.

// Why a renewal draft has no Activate button yet; null when that needs no explaining. An
// ordinary draft always has the button.
export function whyNotActivatable(lease: LeaseDetail): string | null {
  const { status, previousLease, activatableFrom, allowedActions } = lease;
  if (status !== 'DRAFT' || previousLease === null || allowedActions.includes('ACTIVATE')) {
    return null;
  }
  if (previousLease.status !== 'ACTIVE' && previousLease.status !== 'NOTICE') {
    return "The lease this renews has already ended, so this draft can't be activated. Cancel it, and make a new lease.";
  }
  return activatableFrom === null
    ? null
    : `This renewal can be activated from ${formatDate(activatableFrom)}, the first day of the month the current lease ends in.`;
}

// What happened to the invites, one sentence per outcome that someone is in.
function inviteText(invites: ActivatedLease['invites']): string[] {
  const names = (result: InviteResult) =>
    joinList(invites.filter((invite) => invite.result === result).map(({ name }) => name));
  const sentences: [InviteResult, (who: string) => string][] = [
    ['SENT', (who) => `Emailed an invite to ${who}.`],
    [
      'NOT_SENT',
      (who) => `The invite to ${who} couldn't be sent: send a new one from their own page.`,
    ],
    ['ALREADY_INVITED', (who) => `Already invited, and the link still works: ${who}.`],
    ['LOGIN_DISABLED', (who) => `No invite was sent to ${who}: their login is turned off.`],
    // HAS_ACCOUNT needs no sentence: they can log in already.
  ];
  return sentences.flatMap(([result, text]) => {
    const who = names(result);
    return who === '' ? [] : [text(who)];
  });
}

export function activatedText({ previousLease, transfer, invites }: ActivatedLease): string {
  const topUp = transfer?.topUpInvoice ?? null;
  return [
    'Activated the lease.',
    ...(previousLease === null ? [] : ['The lease it renews has ended.']),
    ...(topUp === null
      ? []
      : [`Billed ${formatPaise(topUp.amountPaise)} more for the deposit (${topUp.number}).`]),
    ...inviteText(invites),
  ].join(' ');
}

// Activating a renewal also ends the lease it renews, and the months that lease never billed (or
// billed short) are generated or charged there, not on the renewal. BACKDATED_START is about
// the lease being activated.
export function aboutTheirLease(warnings: Warning[], endedLeaseId: string | undefined): Warning[] {
  return warnings.map((warning) =>
    endedLeaseId === undefined || warning.code === 'BACKDATED_START'
      ? warning
      : { ...warning, leaseId: endedLeaseId },
  );
}

const sum = (rows: readonly { amountPaise: number }[]) =>
  rows.reduce((total, row) => total + row.amountPaise, 0);

// After ending or backing out: what was written, and what is left to do.
export function endedText({ lease, moveOut }: EndedLease): string {
  const { creditNotes, invoices, closedInvoice, sweptPaise } = moveOut;
  const { deposit, moveOutDate } = lease;
  return [
    `Ended the lease${moveOutDate === null ? '' : `, with ${formatDate(moveOutDate)} as its last day`}.`,
    ...(creditNotes.length === 0
      ? []
      : [`Credited ${formatPaise(sum(creditNotes))} of rent (${numbers(creditNotes)}).`]),
    ...(invoices.length === 0 ? [] : [`Billed ${formatPaise(sum(invoices))} more.`]),
    ...(closedInvoice === null
      ? []
      : [
          `Closed ${closedInvoice.number}: its unpaid ${formatPaise(closedInvoice.unpaidPaise)} is no longer collected.`,
        ]),
    ...(sweptPaise === 0 ? [] : [`Moved ${formatPaise(sweptPaise)} of credit into the deposit.`]),
    ...(deposit?.status === 'IN_SETTLEMENT'
      ? [`The deposit, ${formatPaise(deposit.balancePaise)}, is now to be settled.`]
      : []),
  ].join(' ');
}

const numbers = (rows: readonly { number: string }[]) => joinList(rows.map((row) => row.number));

export function depositChangedText(change: DepositChange): string {
  const { fromPaise, toPaise, stoppedInvoice, newInvoice, releasedPaise, creditApplied } = change;
  return [
    `Changed the deposit from ${formatPaise(fromPaise)} to ${formatPaise(toPaise)}.`,
    ...(stoppedInvoice === null
      ? []
      : [
          stoppedInvoice.status === 'VOID'
            ? `${stoppedInvoice.number} is void: nothing had been paid on it.`
            : `Closed ${stoppedInvoice.number}: its unpaid ${formatPaise(stoppedInvoice.unpaidPaise)} is no longer collected.`,
        ]),
    ...(newInvoice === null
      ? []
      : [`Billed ${formatPaise(newInvoice.amountPaise)} on ${newInvoice.number}.`]),
    ...(releasedPaise === 0
      ? []
      : [`Moved ${formatPaise(releasedPaise)} from the deposit to the lease's credit.`]),
    ...(creditApplied.length === 0
      ? []
      : [`Credit paid ${formatPaise(sum(creditApplied))} of ${numbers(creditApplied)}.`]),
  ].join(' ');
}

// What Razorpay said about one payment in progress. `releasableAt` is already formatted, or
// null while the Owner's time zone isn't known.
export function checkedText(checked: CheckedPayment, releasableAt: string | null): string {
  const { payment } = checked;
  const what = `${payment.payer?.name ?? 'The tenant'}'s payment of ${formatPaise(payment.amountPaise)} on ${payment.invoice.number}`;
  switch (checked.outcome) {
    case 'IN_PROGRESS':
      return `${what} hasn't finished. Check again ${releasableAt === null ? 'later' : `after ${releasableAt}`}: by then it can be let go.`;
    case 'PAID':
      return `${what} has arrived.`;
    case 'NOT_PAID':
      return `${what} wasn't made, so it's no longer in the way.${payment.failureReason === null ? '' : ` Reason: ${payment.failureReason}`}`;
    case 'CAPTURE_PROBLEM':
      return `${what} reached Razorpay but couldn't be recorded: ${payment.captureProblem ?? 'the reason is on the payment'}`;
  }
}
