import type { CreditEntry } from '@/api/credit';
import { refundedTo } from '@/pages/deposits/depositText';

// One row of the credit statement, in words.
export function creditEntryText(entry: CreditEntry): string {
  const { refund, creditNoteNumber } = entry;
  const invoice = entry.invoice?.number ?? 'an invoice';
  switch (entry.type) {
    case 'OVERPAYMENT':
      return `Paid more than ${invoice} needed`;
    case 'CREDIT_NOTE':
      return `Credit note ${creditNoteNumber ?? ''} on ${invoice}`;
    case 'TRANSFER_IN':
      return 'Carried over from the previous lease';
    case 'APPLIED':
      return `Used on ${invoice}`;
    case 'REFUND':
      return refundedTo(refund?.number ?? null, refund?.payee.name, refund?.method ?? null);
    case 'TRANSFER_OUT':
      return 'Moved to the renewal';
    case 'SETTLEMENT_TRANSFER':
      return 'Joined the deposit';
    case 'REVERSAL':
      return `The payment on ${invoice} was reversed`;
    case 'APPLIED_REVERSAL':
      return `No longer used on ${invoice}`;
    case 'REFUND_REVERSAL':
      return `Refund ${refund?.number ?? ''} was undone`;
    case 'SETTLEMENT_RETURN':
      return 'Came back from the deposit';
    case 'DEPOSIT_RELEASE':
      return 'The deposit was lowered: the difference became credit';
    case 'REFUND_RETURN':
      return "A refund of the deposit couldn't be sent";
  }
}
