import { Link } from 'react-router-dom';
import type { MyInvoice } from '@/api/myInvoices';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { invoiceFor } from '@/pages/invoices/invoiceText';
import { PayLink } from './PayLink';
import { invoiceNote, placeText } from './portalText';

// Invoices as a list of cards rather than a table: a table of five columns doesn't fit a phone.
// `showPlace`: when they can be from more than one flat.
export function InvoiceCards({
  invoices,
  showPlace,
}: {
  invoices: MyInvoice[];
  showPlace: boolean;
}) {
  return (
    <ul className="space-y-3">
      {invoices.map((invoice) => {
        const owed = invoice.balancePaise > 0;
        const note = invoiceNote(invoice);
        return (
          <li key={invoice.id} className="rounded-xl p-4 ring-1 ring-foreground/10">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <Link to={`/my/invoices/${invoice.id}`} className="font-medium underline">
                  {invoiceFor(invoice)}
                </Link>
                <p className="text-sm text-muted-foreground">
                  {invoice.number}
                  {showPlace && ` · ${placeText(invoice)}`}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="font-medium tabular-nums">
                  {formatPaise(owed ? invoice.balancePaise : invoice.totalPaise)}
                </p>
                <p className="text-sm text-muted-foreground">
                  {owed ? `due ${formatDate(invoice.dueDate)}` : 'billed'}
                </p>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge kind="invoice" status={invoice.status} />
              {invoice.overdue && <Badge variant="destructive">Overdue</Badge>}
              {note !== null && <span className="text-muted-foreground">{note}</span>}
              <div className="ml-auto empty:hidden">
                <PayLink invoice={invoice} />
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
