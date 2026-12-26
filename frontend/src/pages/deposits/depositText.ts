import type {
  Deducted,
  DepositDetail,
  DepositEntry,
  DepositOutcome,
  SettlementRow,
} from '@/api/deposits';
import { REFUND_METHOD_LABEL } from '@/api/refunds';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { joinList } from '@/lib/text';
import { isUnfinished } from '@/pages/refunds/refundText';

// Sentences and sums about a deposit. Whole paise, only added and subtracted.

export const OUTCOME_LABEL: Record<DepositOutcome, string> = {
  FULLY_REFUNDED: 'All of it was refunded',
  PARTIALLY_REFUNDED: 'Part paid what they owed, and the rest was refunded',
  FORFEITED: 'All of it paid what they owed',
  TRANSFERRED: 'Moved to the renewal',
  NOTHING_HELD: 'Nothing was held',
};

// One row of the statement, in words.
export function entryText(entry: DepositEntry): string {
  const invoice = entry.invoice?.number ?? 'an earlier invoice';
  switch (entry.type) {
    case 'COLLECTION':
      return entry.payment?.method === 'CREDIT'
        ? `Paid from credit on ${invoice}`
        : `Paid on ${invoice}`;
    case 'TRANSFER_IN':
      return `Carried over from the ${leaseOf(entry.fromLease)}`;
    case 'CREDIT_TRANSFER':
      return "The lease's unused credit joined it";
    case 'DEDUCTION':
      return `Used for ${invoice}`;
    case 'RENT_ADJUSTMENT':
      return 'Used for rent';
    case 'REFUND':
      return refundedTo(entry.number, entry.payee?.name, entry.refundMethod);
    case 'TRANSFER_OUT':
      return `Moved to the ${leaseOf(entry.toLease)}`;
    case 'REVERSAL':
      return `The payment on ${invoice} was reversed`;
    case 'DEDUCTION_REVERSAL':
      return `The deduction for ${invoice} was undone`;
    case 'REFUND_REVERSAL':
      return 'A refund was undone';
    case 'CREDIT_RETURN':
      return 'Credit went back to the lease';
    case 'RELEASE':
      return "The deposit was lowered: moved to the lease's credit";
  }
}

const leaseOf = (lease: { startDate: string } | null) =>
  lease === null ? 'other lease' : `lease from ${formatDate(lease.startDate)}`;

// "Refund RFD-… to Priya Sharma, by UPI": on both statements.
export function refundedTo(
  number: string | null,
  payee: string | undefined,
  method: DepositEntry['refundMethod'],
): string {
  return [
    `Refund ${number ?? ''} to ${payee ?? 'a tenant'}`,
    ...(method === null ? [] : [`by ${REFUND_METHOD_LABEL[method]}`]),
  ].join(', ');
}

// The most one deduction can be, if it's made before the others: what the invoice still needs
// once waiting credit has paid it, and what the deposit has once the rest of that credit has
// joined it. The server checks it again, with online payments in progress taken into account.
export function deductLimit(
  deposit: Pick<DepositDetail, 'balancePaise' | 'waitingCreditPaise' | 'settlement'>,
  row: Pick<SettlementRow, 'duePaise' | 'fromCreditPaise'>,
): number {
  const usedCredit = (deposit.settlement?.unpaid ?? []).reduce(
    (sum, { fromCreditPaise }) => sum + fromCreditPaise,
    0,
  );
  const heldPaise = deposit.balancePaise + deposit.waitingCreditPaise - usedCredit;
  return Math.min(row.duePaise - row.fromCreditPaise, heldPaise);
}

export function deductedText({ deposit, payment, created }: Deducted): string {
  const { amountPaise, invoice } = payment;
  return [
    created
      ? `Deducted ${formatPaise(amountPaise)} for ${invoice.number}.`
      : `This deduction of ${formatPaise(amountPaise)} for ${invoice.number} had been made already, so nothing was deducted twice.`,
    `${formatPaise(deposit.balancePaise)} is left in the deposit.`,
  ].join(' ');
}

export function settledText({ outcome }: DepositDetail): string {
  return outcome === null
    ? 'Settled the deposit.'
    : `Settled the deposit. ${OUTCOME_LABEL[outcome]}.`;
}

// What has to happen before the deposit can be settled; null when it can be, or isn't being.
export function whatsLeft(deposit: DepositDetail): string | null {
  const { settlement, statement, allowedActions } = deposit;
  if (settlement === null || allowedActions.includes('SETTLE')) {
    return null;
  }
  const waiting = statement.filter(
    ({ razorpay }) => razorpay !== undefined && isUnfinished(razorpay),
  );
  const steps = [
    ...(allowedActions.includes('DEDUCT') ? ["deduct what's still owed"] : []),
    ...(settlement.refundDuePaise > 0 ? [`refund ${formatPaise(settlement.refundDuePaise)}`] : []),
    ...(waiting.length > 0
      ? [`wait for ${joinList(waiting.map(({ number }) => number ?? 'the refund'))} to finish`]
      : []),
  ];
  return steps.length === 0
    ? 'An online payment is in progress on one of these invoices. Settle it once that has finished.'
    : `Before it can be settled: ${joinList(steps)}.`;
}
