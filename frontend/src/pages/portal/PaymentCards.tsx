import type { ReactNode } from 'react';
import type { MyPayment } from '@/api/myPayments';
import { PAYMENT_METHOD_LABEL } from '@/api/payments';
import { ToneBadge } from '@/components/StatusBadge';
import { formatDate, formatLocalDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { MY_PAYMENT_BADGE, payerName, paymentNote } from './portalText';

// Payments as a list of cards, on an invoice's page and in the payments list. `about` says what a
// payment was for, where the page doesn't already; `actions` are its buttons.
export function PaymentCards<T extends MyPayment>({
  payments,
  about = () => null,
  actions = () => null,
}: {
  payments: T[];
  about?: (payment: T) => ReactNode;
  actions?: (payment: T) => ReactNode;
}) {
  return (
    <ul className="space-y-3">
      {payments.map((payment) => {
        const note = paymentNote(payment);
        return (
          <li key={payment.id} className="space-y-2 rounded-xl p-4 ring-1 ring-foreground/10">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="font-medium tabular-nums">{formatPaise(payment.amountPaise)}</p>
                <p className="text-sm text-muted-foreground">
                  {payerName(payment)}
                  {payment.payer !== null && ` · ${PAYMENT_METHOD_LABEL[payment.method]}`}
                  {' · '}
                  {payment.paidOn === null
                    ? formatLocalDate(payment.createdAt)
                    : formatDate(payment.paidOn)}
                </p>
                {about(payment)}
              </div>
              <ToneBadge {...MY_PAYMENT_BADGE[payment.status]} />
            </div>
            {note !== null && <p className="text-sm">{note}</p>}
            {payment.reference !== null && (
              <p className="text-sm break-all text-muted-foreground">
                Reference: {payment.reference}
              </p>
            )}
            {actions(payment)}
          </li>
        );
      })}
    </ul>
  );
}
