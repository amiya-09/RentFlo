import { Link, useParams } from 'react-router-dom';
import { fetchMyInvoicePdf, useMyInvoice, type MyInvoiceDetail } from '@/api/myInvoices';
import { DetailList } from '@/components/DetailList';
import { DownloadButton } from '@/components/DownloadButton';
import { PortalRecord } from '@/components/PortalRecord';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { invoiceFor } from '@/pages/invoices/invoiceText';
import { PayLink } from './PayLink';
import { PaymentCards } from './PaymentCards';
import { ReceiptButton } from './ReceiptButton';
import { daysText, invoiceNote, placeText } from './portalText';

// GET /me/invoices/:id: what was billed, what was paid or taken off, and what's still due.
export default function MyInvoicePage() {
  const { id = '' } = useParams();
  return (
    <PortalRecord
      reading={useMyInvoice(id)}
      what="invoice"
      title={invoiceFor}
      back={{ to: '/my/invoices', label: 'Invoices' }}
    >
      {(invoice) => <InvoiceView invoice={invoice} />}
    </PortalRecord>
  );
}

function InvoiceView({ invoice }: { invoice: MyInvoiceDetail }) {
  const { id, number, lines, creditNotes, payments, lease } = invoice;
  const note = invoiceNote(invoice);
  const days = daysText(invoice);
  const started = payments.some(
    ({ status, payer }) => status === 'PENDING' && payer?.isMe === true,
  );

  return (
    <>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge kind="invoice" status={invoice.status} />
          {invoice.overdue && <Badge variant="destructive">Overdue</Badge>}
          <span className="text-sm text-muted-foreground">{number}</span>
        </div>
        {invoice.balancePaise > 0 && (
          <p className="text-lg">
            <strong className="tabular-nums">{formatPaise(invoice.balancePaise)}</strong> due{' '}
            {formatDate(invoice.dueDate)}
          </p>
        )}
        {note !== null && <p>{note}</p>}
        <div className="flex flex-wrap gap-2">
          <PayLink invoice={invoice} carryOn={started} />
          <DownloadButton fetchFile={() => fetchMyInvoicePdf(id)} name={`${number}.pdf`}>
            Download the invoice
          </DownloadButton>
        </div>
      </div>

      <section className="space-y-3">
        <h2 className="font-medium">What it's for</h2>
        <ul className="divide-y rounded-xl px-4 ring-1 ring-foreground/10">
          {lines.map((line, index) => (
            // Lines have no id here, and never change once billed: the position will do.
            <li key={index} className="flex justify-between gap-4 py-2">
              <span className="break-words">{line.description}</span>
              <span className="shrink-0 tabular-nums">{formatPaise(line.amountPaise)}</span>
            </li>
          ))}
          <li className="flex justify-between gap-4 py-2 font-medium">
            <span>Total</span>
            <span className="shrink-0 tabular-nums">{formatPaise(invoice.totalPaise)}</span>
          </li>
        </ul>
        {days !== null && <p className="text-sm text-muted-foreground">{days}</p>}
        <DetailList
          items={[
            [
              'Flat',
              <Link key="lease" to={`/my/leases/${lease.id}`} className="underline">
                {placeText(invoice)}
              </Link>,
            ],
            ['Billed on', formatDate(invoice.issueDate)],
            ['Due', formatDate(invoice.dueDate)],
            ['Paid so far', formatPaise(invoice.paidPaise)],
          ]}
        />
      </section>

      {creditNotes.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-medium">Reductions</h2>
          <ul className="space-y-3">
            {creditNotes.map((creditNote, index) => (
              <li
                key={creditNote.number ?? index}
                className="flex justify-between gap-4 rounded-xl p-4 ring-1 ring-foreground/10"
              >
                <div>
                  <p>{creditNote.reason ?? 'A reduction'}</p>
                  <p className="text-sm text-muted-foreground">
                    {creditNote.number} · {formatDate(creditNote.occurredOn)}
                  </p>
                </div>
                <span className="shrink-0 tabular-nums">{formatPaise(creditNote.amountPaise)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-3">
        <h2 className="font-medium">Payments</h2>
        {payments.length === 0 ? (
          <p className="text-muted-foreground">Nothing has been paid yet.</p>
        ) : (
          <PaymentCards
            payments={payments}
            actions={(payment) => <ReceiptButton payment={payment} />}
          />
        )}
      </section>
    </>
  );
}
