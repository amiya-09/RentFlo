import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useInvoice, useVoidInvoice, type InvoiceDetail } from '@/api/invoices';
import { PAYMENT_METHOD_LABEL } from '@/api/payments';
import { ActionDialog } from '@/components/ActionDialog';
import { ButtonLink } from '@/components/ButtonLink';
import { DateTime } from '@/components/DateTime';
import { DetailList } from '@/components/DetailList';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatusBadge } from '@/components/StatusBadge';
import { WarningsNotice } from '@/components/WarningsNotice';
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
import { ApiError } from '@/lib/api';
import { formatDate, formatMonth } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { noticeFrom, warningsFrom } from '@/lib/routeNotice';
import { invoiceFor } from './invoiceText';

// GET /invoices/:id: what was billed, what was paid or credited, and what can be done now.
export default function InvoicePage() {
  const { id = '' } = useParams();
  const location = useLocation();
  const invoice = useInvoice(id);

  if (invoice.error instanceof ApiError && invoice.error.status === 404) {
    return <RecordNotFound what="invoice" listPath="/invoices" listName="Invoices" />;
  }
  if (invoice.data === undefined) {
    return invoice.isError ? (
      <LoadError
        what="this invoice"
        error={invoice.error}
        onRetry={() => void invoice.refetch()}
        retrying={invoice.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading the invoice…</p>
    );
  }
  // location.key: a notice handed over by the page before shows on every arrival (as LeasePage).
  return <InvoiceView key={`${id} ${location.key}`} invoice={invoice.data} />;
}

function InvoiceView({ invoice }: { invoice: InvoiceDetail }) {
  const { id, number, lease, flat, building, billTo, deposit } = invoice;
  const can = new Set(invoice.allowedActions);
  const location = useLocation();
  const [warnings, setWarnings] = useState(() => warningsFrom(location.state));
  const [voiding, setVoiding] = useState(false);

  return (
    <section className="space-y-6">
      <div className="space-y-1">
        <p className="text-sm">
          <Link to="/invoices" className="underline">
            Invoices
          </Link>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">{number}</h1>
          <StatusBadge kind="invoice" status={invoice.status} />
          {invoice.overdue && <Badge variant="destructive">Overdue</Badge>}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {can.has('ISSUE_CREDIT_NOTE') && (
          <ButtonLink to={`/invoices/${id}/credit-note`} variant="outline">
            Issue credit note
          </ButtonLink>
        )}
        {can.has('VOID') && (
          <Button variant="ghost" className="text-destructive" onClick={() => setVoiding(true)}>
            Void
          </Button>
        )}
      </div>

      <DoneNotice message={noticeFrom(location.state)} />
      <WarningsNotice warnings={warnings} leaseId={lease.id} onDismiss={() => setWarnings([])} />

      <DetailList
        items={[
          ['For', invoiceFor(invoice)],
          [
            'Lease',
            <Link key="lease" to={`/leases/${lease.id}`} className="underline">
              {flat.number}, {building.name}
            </Link>,
          ],
          [
            'Billed to',
            billTo === null ? null : (
              <Link key="tenant" to={`/tenants/${billTo.id}`} className="underline">
                {billTo.name}
              </Link>
            ),
          ],
          ['Issued', formatDate(invoice.issueDate)],
          ['Due', formatDate(invoice.dueDate)],
          invoice.daysBilled === null || invoice.daysInMonth === null
            ? null
            : ['Days billed', `${invoice.daysBilled} of ${invoice.daysInMonth}`],
          ['Total', formatPaise(invoice.totalPaise)],
          ['Paid', formatPaise(invoice.paidPaise)],
          ['Still owed', formatPaise(invoice.balancePaise)],
          invoice.pendingPaise === 0
            ? null
            : ['Being paid online now', formatPaise(invoice.pendingPaise)],
          deposit === null
            ? null
            : [
                'Deposit held',
                `${formatPaise(deposit.balancePaise)} of ${formatPaise(deposit.requiredPaise)}`,
              ],
          invoice.voidedAt === null
            ? null
            : ['Voided', <DateTime key="v" iso={invoice.voidedAt} />],
          invoice.voidReason === null ? null : ['Why it was voided', invoice.voidReason],
          invoice.closedAt === null
            ? null
            : ['Closed', <DateTime key="c" iso={invoice.closedAt} />],
        ]}
      />
      {invoice.status === 'CLOSED' && (
        <p className="text-sm text-muted-foreground">
          The deposit stopped being collected on this invoice, so what was unpaid isn't owed.
        </p>
      )}

      <section className="space-y-3" aria-labelledby="lines-heading">
        <h2 id="lines-heading" className="text-lg font-semibold">
          What was billed
        </h2>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Line</TableHead>
              <TableHead className="text-right">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invoice.lines.map((line) => (
              <TableRow key={line.id}>
                <TableCell className="whitespace-normal">{line.description}</TableCell>
                <TableCell className="text-right">{formatPaise(line.amountPaise)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      {invoice.creditNotes.length > 0 && (
        <section className="space-y-3" aria-labelledby="notes-heading">
          <h2 id="notes-heading" className="text-lg font-semibold">
            Credit notes
          </h2>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Number</TableHead>
                <TableHead>Issued</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invoice.creditNotes.map((note) => (
                <TableRow key={note.id}>
                  <TableCell>{note.number}</TableCell>
                  <TableCell>{formatDate(note.occurredOn)}</TableCell>
                  <TableCell className="whitespace-normal">{note.reason}</TableCell>
                  <TableCell className="text-right">{formatPaise(note.amountPaise)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      )}

      <section className="space-y-3" aria-labelledby="payments-heading">
        <h2 id="payments-heading" className="text-lg font-semibold">
          Payments
        </h2>
        {invoice.payments.length === 0 ? (
          <p className="text-muted-foreground">Nothing has been paid.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Received</TableHead>
                <TableHead>From</TableHead>
                <TableHead>How</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invoice.payments.map((payment) => (
                <TableRow key={payment.id}>
                  <TableCell>
                    {payment.paidOn === null ? '—' : formatDate(payment.paidOn)}
                  </TableCell>
                  <TableCell>{payment.payer?.name ?? '—'}</TableCell>
                  <TableCell>{PAYMENT_METHOD_LABEL[payment.method]}</TableCell>
                  <TableCell>
                    <StatusBadge kind="payment" status={payment.status} />
                  </TableCell>
                  <TableCell className="text-right">{formatPaise(payment.amountPaise)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      {voiding && <VoidDialog invoice={invoice} onClose={() => setVoiding(false)} />}
    </section>
  );
}

function VoidDialog({ invoice, onClose }: { invoice: InvoiceDetail; onClose: () => void }) {
  const voidInvoice = useVoidInvoice(invoice.id);
  return (
    <ActionDialog
      title={`Void ${invoice.number}?`}
      description={`It keeps its number and stays in the list, but ${formatPaise(invoice.totalPaise)} is no longer owed. This can't be undone.`}
      reasonLabel="Reason"
      confirmLabel="Void invoice"
      pendingLabel="Voiding…"
      destructive
      leaseId={invoice.lease.id}
      onConfirm={async (reason) => {
        const { warnings } = await voidInvoice.mutateAsync(reason);
        return { notice: `Voided ${invoice.number}. Nothing is owed on it.`, warnings };
      }}
      onClose={onClose}
    >
      {/* The server warns of this too, but only afterwards (RENT_MONTH_WAIVED). */}
      {invoice.type === 'RENT' && invoice.periodStart !== null && (
        <p className="text-sm">
          <strong>
            The rent for {formatMonth(invoice.periodStart.slice(0, 7))} can't be billed again
          </strong>
          : voiding it waives the month. If only the amount is wrong, issue a credit note instead.
        </p>
      )}
    </ActionDialog>
  );
}
