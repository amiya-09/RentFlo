import type { ActivatedLease, InviteResult, LeaseDetail } from '@/api/leases';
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
