import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useInvoice, type InvoiceAction, type InvoiceDetail } from '@/api/invoices';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { ApiError } from '@/lib/api';
import { invoiceFor } from './invoiceText';

// The frame of a page that does one thing to an invoice, as LeaseActionPage is for a lease: it
// reads the invoice, and shows the form only if the server lists the action for it.
export function InvoiceActionPage({
  title,
  action,
  children,
}: {
  title: string;
  action: InvoiceAction;
  children: (invoice: InvoiceDetail) => ReactNode;
}) {
  const { id = '' } = useParams();
  const invoice = useInvoice(id);

  if (invoice.error instanceof ApiError && invoice.error.status === 404) {
    return <RecordNotFound what="invoice" listPath="/invoices" listName="Invoices" />;
  }
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">{title}</h1>
      {invoice.data !== undefined ? (
        <Gate key={id} invoice={invoice.data} action={action}>
          {children}
        </Gate>
      ) : invoice.isError ? (
        <LoadError
          what="this invoice"
          error={invoice.error}
          onRetry={() => void invoice.refetch()}
          retrying={invoice.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading the invoice…</p>
      )}
    </section>
  );
}

function Gate({
  invoice,
  action,
  children,
}: {
  invoice: InvoiceDetail;
  action: InvoiceAction;
  children: (invoice: InvoiceDetail) => ReactNode;
}) {
  // Decided once, when the page opens, so the form doesn't vanish the moment it works.
  const [allowed] = useState(() => invoice.allowedActions.includes(action));
  const link = (text: string) => (
    <Link to={`/invoices/${invoice.id}`} className="underline">
      {text}
    </Link>
  );
  return (
    <>
      <p className="text-sm">
        {link(invoice.number)} · {invoiceFor(invoice)} · {invoice.flat.number},{' '}
        {invoice.building.name}
      </p>
      {allowed ? (
        children(invoice)
      ) : (
        <p>That isn't possible for this invoice as it is now. {link('Back to the invoice')}</p>
      )}
    </>
  );
}
