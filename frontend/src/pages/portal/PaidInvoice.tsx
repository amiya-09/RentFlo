import { Link } from 'react-router-dom';
import { INVOICE_TYPE_LABEL } from '@/api/invoices';
import type { MyPaymentListItem } from '@/api/myPayments';

// What a payment was for, linking to it.
export function PaidInvoice({ invoice }: { invoice: MyPaymentListItem['invoice'] }) {
  return (
    <p className="text-sm">
      For{' '}
      <Link to={`/my/invoices/${invoice.id}`} className="underline">
        {invoice.number}
      </Link>{' '}
      ({INVOICE_TYPE_LABEL[invoice.type].toLowerCase()})
    </p>
  );
}
