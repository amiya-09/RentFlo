import type {
  MyCreditEntry,
  MyDeposit,
  MyDepositEntry,
  MyRefund,
  Person,
} from '@/api/myStatements';
import { REFUND_METHOD_LABEL } from '@/api/refunds';
import { formatPaise } from '@/lib/money';

// The rows of a tenant's deposit and credit statements, in words.

const nameOf = ({ name, isMe }: Person) => (isMe ? 'you' : name);

const paidBy = (payment: { payer: Person | null } | null) =>
  payment?.payer == null ? 'Paid from credit' : `Paid by ${nameOf(payment.payer)}`;

const paidBackTo = (refund: MyRefund | null) =>
  refund === null ? 'Paid back' : `Paid back to ${nameOf(refund.payee)}`;

// "Used for INV-…: Repainting the bedroom". An invoice of a lease they weren't on has no number
// for them: only what kind it was.
function usedFor(invoice: MyDepositEntry['invoice']): string {
  if (invoice === null) {
    return 'Used for an invoice';
  }
  if (invoice.number === null) {
    const what = { RENT: 'rent', DEPOSIT: 'a deposit', CHARGE: 'a charge' }[invoice.type];
    return `Used for ${what} on an earlier lease`;
  }
  return `Used for ${invoice.number}${invoice.description === null ? '' : `: ${invoice.description}`}`;
}

export function depositEntryText(entry: MyDepositEntry): string {
  switch (entry.type) {
    case 'COLLECTION':
      return paidBy(entry.payment);
    case 'TRANSFER_IN':
      return 'Carried over from the previous lease';
    case 'CREDIT_TRANSFER':
      return 'Unused credit added';
    case 'DEDUCTION':
      return usedFor(entry.invoice);
    case 'RENT_ADJUSTMENT':
      return 'Used for rent';
    case 'REFUND':
      return paidBackTo(entry.refund);
    case 'TRANSFER_OUT':
      return 'Moved to the renewal';
    case 'REVERSAL':
      return `${paidBy(entry.payment)}: undone`;
    case 'DEDUCTION_REVERSAL':
      return `${usedFor(entry.invoice)}: undone`;
    case 'REFUND_REVERSAL':
      return `${paidBackTo(entry.refund)}: undone`;
    case 'CREDIT_RETURN':
      return 'Credit moved back';
    case 'RELEASE':
      return 'Deposit lowered, moved to credit';
  }
}

export function creditEntryText(entry: MyCreditEntry): string {
  const on = entry.invoice === null ? '' : ` on ${entry.invoice.number}`;
  switch (entry.type) {
    case 'OVERPAYMENT':
      return `Paid more than the bill${on}`;
    case 'CREDIT_NOTE':
      return `Reduction${on}${entry.reason === null ? '' : `: ${entry.reason}`}`;
    case 'TRANSFER_IN':
      return entry.reason ?? 'Carried over from the previous lease';
    case 'APPLIED':
      return `Used${on}`;
    case 'REFUND':
      return paidBackTo(entry.refund);
    case 'TRANSFER_OUT':
      return 'Moved to the renewal';
    case 'SETTLEMENT_TRANSFER':
      return 'Moved to your deposit';
    case 'REVERSAL':
      return `The payment${on} was undone`;
    case 'APPLIED_REVERSAL':
      return `Used${on}: undone`;
    case 'REFUND_REVERSAL':
      return `${paidBackTo(entry.refund)}: undone`;
    case 'SETTLEMENT_RETURN':
      return 'Credit moved back';
    case 'DEPOSIT_RELEASE':
      return 'From your deposit';
    case 'REFUND_RETURN':
      return "A refund of your deposit that couldn't be sent";
  }
}

// "RFD-2026-000003, by UPI. Reference 4123…", and how far one through Razorpay has got.
export function refundNote(refund: MyRefund | null): string | null {
  if (refund === null) {
    return null;
  }
  const { number, method, reference, razorpay } = refund;
  return [
    `${number}, by ${REFUND_METHOD_LABEL[method]}.`,
    ...(razorpay === undefined
      ? []
      : [
          {
            ON_ITS_WAY: "It's on its way.",
            SENT: 'Razorpay has sent it. A bank can take a few days to show it.',
            FAILED: "It couldn't be sent. The Owner will deal with it.",
          }[razorpay.state],
        ]),
    ...(reference === null ? [] : [`Reference: ${reference}`]),
  ].join(' ');
}

const OUTCOME: Record<NonNullable<MyDeposit['outcome']>, string> = {
  FULLY_REFUNDED: 'All of it was paid back.',
  PARTIALLY_REFUNDED: 'Part of it paid what was still owed, and the rest was paid back.',
  FORFEITED: 'All of it paid what was still owed.',
  TRANSFERRED: 'It moved to the renewal.',
  NOTHING_HELD: 'Nothing was held.',
};

// Where the deposit stands, in one sentence.
export function depositText(deposit: MyDeposit): string {
  switch (deposit.status) {
    case 'PENDING':
      return `${formatPaise(deposit.toCollectPaise)} of ${formatPaise(deposit.requiredPaise)} is still to pay.`;
    case 'HELD':
      return 'Held by the Owner until you move out.';
    case 'IN_SETTLEMENT':
      return 'Being settled: the Owner works out what is still owed and pays the rest back.';
    case 'SETTLED':
      return `Settled. ${deposit.outcome === null ? '' : OUTCOME[deposit.outcome]}`.trim();
  }
}
