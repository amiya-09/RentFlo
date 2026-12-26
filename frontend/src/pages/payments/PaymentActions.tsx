import { useState, type ReactNode } from 'react';
import {
  fetchReceipt,
  useCheckPayment,
  useRefundCaptureProblem,
  useResolveCaptureProblem,
  useReversePayment,
  type PaymentAction,
  type PaymentListItem,
} from '@/api/payments';
import { useCheckRefund } from '@/api/refunds';
import { useSettings } from '@/api/settings';
import { ActionDialog } from '@/components/ActionDialog';
import { CheckDialog } from '@/components/CheckDialog';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { formatDateTime } from '@/lib/dates';
import { errorText } from '@/lib/forms';
import { formatPaise } from '@/lib/money';
import { saveFile } from '@/lib/saveFile';
import { checkedRefundText, refundText } from '@/pages/refunds/refundText';
import { checkedText, reversedText, reverseQuestion } from './paymentText';

// The API's actions, and two that are the screen's own: checking a capture problem's refund, and
// downloading the receipt.
export type PaymentClick = PaymentAction | 'CHECK_REFUND' | 'RECEIPT';
export type ActOnPayment = (action: PaymentClick, payment: PaymentListItem) => void;

// Everything that can be done to a payment, wherever payments are listed. It's rendered around
// the list, not in it: a payment that's no longer a capture problem leaves that list, and its
// dialog, with the answer in it, must not go with it.
//
// `children` gets the function a row's buttons call.
export function PaymentActions({ children }: { children: (act: ActOnPayment) => ReactNode }) {
  const settings = useSettings();
  const reverse = useReversePayment();
  const resolve = useResolveCaptureProblem();
  const refund = useRefundCaptureProblem();
  const check = useCheckPayment();
  const checkRefund = useCheckRefund();
  const [open, setOpen] = useState<{ action: PaymentClick; payment: PaymentListItem } | null>(null);
  const [receiptError, setReceiptError] = useState<unknown>(null);
  const close = () => setOpen(null);

  function act(action: PaymentClick, payment: PaymentListItem) {
    setReceiptError(null);
    if (action === 'RECEIPT') {
      fetchReceipt(payment.id).then(
        (pdf) => saveFile(pdf, `${payment.receiptNumber ?? 'receipt'}.pdf`),
        setReceiptError,
      );
      return;
    }
    setOpen({ action, payment });
    // Asked at the click, not when the dialog appears: an effect runs twice in development.
    if (action === 'CHECK') {
      check.mutate(payment.id);
    }
    if (action === 'CHECK_REFUND' && payment.captureRefund !== null) {
      checkRefund.mutate(payment.captureRefund.id);
    }
  }

  function dialogFor(action: PaymentClick, payment: PaymentListItem): ReactNode {
    const { id, invoice, lease } = payment;
    const amount = formatPaise(payment.amountPaise);
    switch (action) {
      case 'REVERSE':
        return (
          <ActionDialog
            title={`Reverse this payment of ${amount}?`}
            description={reverseQuestion(payment, invoice.number)}
            reasonLabel="Reason"
            confirmLabel="Reverse payment"
            pendingLabel="Reversing…"
            destructive
            leaseId={lease.id}
            onConfirm={async (reason) => ({
              notice: reversedText(await reverse.mutateAsync({ id, reason })),
            })}
            onClose={close}
          />
        );
      case 'RESOLVE_CAPTURE_PROBLEM':
        return (
          <ActionDialog
            title="Mark this problem as dealt with?"
            description="Only once the money has been dealt with: recorded on the invoice by hand, or refunded in Razorpay's dashboard. This moves no money itself, and can't be undone."
            reasonLabel="What you did about it"
            confirmLabel="Mark as dealt with"
            pendingLabel="Saving…"
            onConfirm={async (note) => {
              await resolve.mutateAsync({ id, note });
              return { notice: 'Marked as dealt with. It stays in the payments list.' };
            }}
            onClose={close}
          />
        );
      case 'REFUND_CAPTURE_PROBLEM':
        return (
          <ActionDialog
            title="Refund it through Razorpay?"
            description="Razorpay sends back everything it took for this payment, the way it was paid. None of it was ever counted here, so no invoice changes. Once it's sent, the problem is dealt with."
            confirmLabel="Refund it"
            pendingLabel="Asking Razorpay…"
            onConfirm={async () => {
              const { razorpayRefund, warnings } = await refund.mutateAsync(id);
              return { notice: refundText(razorpayRefund, 'CAPTURE_PROBLEM'), warnings };
            }}
            onClose={close}
          />
        );
      case 'CHECK':
        return (
          <CheckDialog
            title={`Payment of ${amount} on ${invoice.number}`}
            result={
              check.data === undefined
                ? null
                : checkedText(
                    check.data,
                    check.data.releasableAt === null || settings.data === undefined
                      ? null
                      : formatDateTime(check.data.releasableAt, settings.data.timezone),
                  )
            }
            error={check.error}
            pending={check.isPending}
            onAgain={() => check.mutate(id)}
            onClose={close}
          />
        );
      case 'CHECK_REFUND':
        return (
          <CheckDialog
            title="Refund through Razorpay"
            result={checkRefund.data === undefined ? null : checkedRefundText(checkRefund.data)}
            error={checkRefund.error}
            pending={checkRefund.isPending}
            onAgain={() => act('CHECK_REFUND', payment)}
            onClose={close}
          />
        );
      case 'RECEIPT':
        return null; // no dialog: the file is saved
    }
  }

  return (
    <>
      {receiptError !== null && (
        <FormErrorBanner message={`The receipt wasn't downloaded. ${errorText(receiptError)}`} />
      )}
      {children(act)}
      {open !== null && dialogFor(open.action, open.payment)}
    </>
  );
}
