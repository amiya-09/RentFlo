import type { AppliedCredit, InvoiceDetail } from '@/api/invoices';
import type { CheckedPayment, PaymentView, RecordedPayment, ReversedPayment } from '@/api/payments';
import { formatPaise } from '@/lib/money';
import { creditText, splitOver } from '@/pages/invoices/invoiceText';

// Sentences about payments. Amounts are whole paise throughout, only added and subtracted.

// What a payment of this much will do, before it's recorded.
export function paymentEffect(
  invoice: Pick<InvoiceDetail, 'number' | 'availablePaise' | 'balancePaise' | 'pendingPaise'>,
  paise: number,
): string {
  const { number, balancePaise, pendingPaise } = invoice;
  const { onInvoicePaise, restPaise } = splitOver(invoice, paise);
  const leftPaise = balancePaise - onInvoicePaise;
  return [
    ...(balancePaise === 0
      ? [`Nothing is owed on ${number}.`]
      : [
          leftPaise === 0
            ? `Pays ${number} in full.`
            : `Leaves ${formatPaise(leftPaise)} owed on ${number}.`,
        ]),
    ...(restPaise === 0
      ? []
      : [
          `${formatPaise(restPaise)} becomes credit on the lease, which pays its other unpaid invoices first.`,
        ]),
    // Why the invoice takes less than it's owed.
    ...(restPaise > 0 && pendingPaise > 0
      ? [`(${formatPaise(pendingPaise)} is being paid online right now.)`]
      : []),
  ].join(' ');
}

export function recordedText({ payment, invoice, created, credit }: RecordedPayment): string {
  const receipt = payment.receiptNumber === null ? '' : ` Receipt ${payment.receiptNumber}.`;
  if (!created) {
    return `This payment of ${formatPaise(payment.amountPaise)} had been recorded already, so nothing was recorded twice.${receipt}`;
  }
  return [
    `Recorded ${formatPaise(payment.amountPaise)}${payment.payer === null ? '' : ` from ${payment.payer.name}`}.${receipt}`,
    owedText(invoice),
    ...(credit === null || credit.createdPaise === 0
      ? []
      : [`${formatPaise(credit.createdPaise)} was kept as credit.`, ...creditText(credit)]),
  ].join(' ');
}

function owedText({ number, balancePaise }: InvoiceDetail): string {
  return balancePaise === 0
    ? `${number} is paid.`
    : `${formatPaise(balancePaise)} is still owed on ${number}.`;
}

export function reversedText({ payment, invoice, credit }: ReversedPayment): string {
  return [
    `Reversed the ${formatPaise(payment.amountPaise)}.`,
    owedText(invoice),
    ...changeText(credit),
  ].join(' ');
}

// The reversal's own change to the credit first, then where credit went after it.
function changeText(credit: AppliedCredit & { changePaise: number }): string[] {
  const { changePaise } = credit;
  if (changePaise < 0) {
    return [
      `The ${formatPaise(-changePaise)} of credit it had made was taken back.`,
      ...creditText(credit),
    ];
  }
  return changePaise > 0
    ? [`${formatPaise(changePaise)} went back to the lease's credit.`, ...creditText(credit)]
    : creditText(credit);
}

// What reversing it will do, in the question before it.
export function reverseQuestion(payment: PaymentView, invoiceNumber: string): string {
  const amount = formatPaise(payment.amountPaise);
  switch (payment.method) {
    case 'DEPOSIT_ADJUSTMENT':
      return `${amount} goes back into the deposit, and is owed on ${invoiceNumber} again.`;
    case 'CREDIT':
      return `${amount} goes back to the lease's credit, and is owed on ${invoiceNumber} again.`;
    default:
      return `For money that never arrived, or was recorded by mistake. ${formatPaise(payment.appliedPaise)} is owed on ${invoiceNumber} again${
        payment.creditedPaise === 0
          ? ''
          : `, and the ${formatPaise(payment.creditedPaise)} of credit it made is taken back`
      }. The payment stays in the list, marked reversed.`;
  }
}

// What a payment's row says under its status.
export function paymentNotes(payment: PaymentView): string[] {
  const notes: string[] = [];
  if (payment.reversalReason !== null) {
    notes.push(`Why: ${payment.reversalReason}`);
  }
  if (payment.captureProblem !== null) {
    notes.push(payment.captureProblem);
    if (payment.captureResolutionNote !== null) {
      notes.push(`Dealt with: ${payment.captureResolutionNote}`);
    }
  } else if (payment.failureReason !== null) {
    notes.push(payment.failureReason);
  }
  if (payment.lateCapture) {
    notes.push(
      `It came after its invoice had stopped waiting for it, so ${formatPaise(payment.creditedPaise)} became credit.`,
    );
  } else if (payment.creditedPaise > 0) {
    notes.push(`${formatPaise(payment.creditedPaise)} of it became credit.`);
  }
  return notes;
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
