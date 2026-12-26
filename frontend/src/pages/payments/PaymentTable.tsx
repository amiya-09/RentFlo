import { Link } from 'react-router-dom';
import { PAYMENT_METHOD_LABEL, type PaymentAction, type PaymentListItem } from '@/api/payments';
import { RefundState } from '@/components/RefundState';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { isUnfinished } from '@/pages/refunds/refundText';
import type { ActOnPayment, PaymentClick } from './PaymentActions';
import { paymentNotes } from './paymentText';

const ACTION_LABEL: Record<PaymentAction, string> = {
  CHECK: 'Check payment',
  REFUND_CAPTURE_PROBLEM: 'Refund',
  RESOLVE_CAPTURE_PROBLEM: 'Dealt with…',
  REVERSE: 'Reverse',
};

// Payments in the payments list ("all"), on a lease's page and on an invoice's, which already
// say what they're for. Used inside PaymentActions, whose `act` the buttons call.
export function PaymentTable({
  payments,
  show,
  act,
}: {
  payments: PaymentListItem[];
  show: 'all' | 'lease' | 'invoice';
  act: ActOnPayment;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Received</TableHead>
          <TableHead>From</TableHead>
          <TableHead>How</TableHead>
          {show !== 'invoice' && <TableHead>On</TableHead>}
          <TableHead>Status</TableHead>
          <TableHead className="text-right">Amount</TableHead>
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {payments.map((payment) => (
          <TableRow key={payment.id} className="align-top">
            <TableCell>{payment.paidOn === null ? '—' : formatDate(payment.paidOn)}</TableCell>
            <TableCell>{payment.payer?.name ?? '—'}</TableCell>
            <TableCell className="whitespace-normal">
              {PAYMENT_METHOD_LABEL[payment.method]}
              {payment.reference !== null && (
                <span className="block text-xs text-muted-foreground">{payment.reference}</span>
              )}
            </TableCell>
            {show !== 'invoice' && (
              <TableCell>
                <Link to={`/invoices/${payment.invoice.id}`} className="underline">
                  {payment.invoice.number}
                </Link>
                {show === 'all' && (
                  <Link to={`/leases/${payment.lease.id}`} className="block text-xs underline">
                    {payment.flat.number}, {payment.building.name}
                  </Link>
                )}
              </TableCell>
            )}
            <TableCell className="max-w-72 space-y-1 whitespace-normal">
              <Status payment={payment} />
            </TableCell>
            <TableCell className="text-right">{formatPaise(payment.amountPaise)}</TableCell>
            <TableCell>
              <div className="flex flex-wrap justify-end gap-1">
                {clicksFor(payment).map(([action, label]) => (
                  <Button
                    key={action}
                    size="sm"
                    variant="outline"
                    onClick={() => act(action, payment)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

// A payment Razorpay took wrongly is FAILED to the API, but it isn't "failed" to the tenant,
// whose money has gone: it says "Needs you" until it's dealt with.
function Status({ payment }: { payment: PaymentListItem }) {
  const open = payment.captureProblem !== null && payment.captureResolvedAt === null;
  return (
    <>
      {open ? (
        <Badge variant="destructive">Needs you</Badge>
      ) : (
        <StatusBadge kind="payment" status={payment.status} />
      )}
      {payment.lateCapture && <Badge variant="outline">Late</Badge>}
      {paymentNotes(payment).map((note) => (
        <p key={note} className="text-sm text-muted-foreground">
          {note}
        </p>
      ))}
      {payment.captureRefund !== null && (
        <RefundState refund={payment.captureRefund} kind="CAPTURE_PROBLEM" />
      )}
    </>
  );
}

// The row's buttons: what the server allows, a refund still on its way, and the receipt.
function clicksFor(payment: PaymentListItem): [PaymentClick, string][] {
  const clicks: [PaymentClick, string][] = payment.allowedActions.map((action) => [
    action,
    ACTION_LABEL[action],
  ]);
  if (payment.captureRefund !== null && isUnfinished(payment.captureRefund)) {
    clicks.push(['CHECK_REFUND', 'Check refund']);
  }
  if (payment.receiptNumber !== null) {
    // The PDF of a payment that was undone is stamped, and the button says so first.
    const undone = payment.status === 'REVERSED' || payment.status === 'REFUNDED';
    clicks.push(['RECEIPT', undone ? 'Receipt (reversed)' : 'Receipt']);
  }
  return clicks;
}
