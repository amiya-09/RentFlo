import type { LeaseDetail } from '@/api/leases';
import { INVOICE_TYPE_LABEL } from '@/api/invoices';
import { PAYMENT_METHOD_LABEL } from '@/api/payments';
import { DetailList } from '@/components/DetailList';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate, formatMonth } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { plural } from '@/lib/text';

// The lease's money: deposit, credit, what's owed, and the latest invoices and payments (the
// API sends the newest 12 of each). Their own pages are pieces 47 to 49.
export function LeaseMoney({ lease }: { lease: LeaseDetail }) {
  const { deposit, invoiceSummary: summary } = lease;
  return (
    <>
      <section className="space-y-3" aria-labelledby="money-heading">
        <h2 id="money-heading" className="text-lg font-semibold">
          Money
        </h2>
        <DetailList
          items={[
            [
              'Still owed',
              summary.unpaidCount === 0
                ? 'Nothing'
                : `${formatPaise(summary.outstandingPaise)} on ${plural(summary.unpaidCount, 'invoice')}${
                    summary.overdueCount === 0 ? '' : `, ${summary.overdueCount} overdue`
                  }`,
            ],
            [
              'Deposit held',
              deposit === null ? (
                'None'
              ) : (
                <>
                  {formatPaise(deposit.balancePaise)} of {formatPaise(deposit.requiredPaise)}{' '}
                  <StatusBadge kind="deposit" status={deposit.status} />
                </>
              ),
            ],
            ['Credit', formatPaise(lease.creditBalancePaise)],
          ]}
        />
      </section>

      <section className="space-y-3" aria-labelledby="invoices-heading">
        <h2 id="invoices-heading" className="text-lg font-semibold">
          Invoices
        </h2>
        {lease.invoices.length === 0 ? (
          <p className="text-muted-foreground">Nothing has been billed.</p>
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Number</TableHead>
                  <TableHead>For</TableHead>
                  <TableHead>Due</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="text-right">Still owed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lease.invoices.map((invoice) => (
                  <TableRow key={invoice.id}>
                    <TableCell>{invoice.number}</TableCell>
                    <TableCell>
                      {INVOICE_TYPE_LABEL[invoice.type]}
                      {invoice.periodStart !== null &&
                        `, ${formatMonth(invoice.periodStart.slice(0, 7))}`}
                    </TableCell>
                    <TableCell>{formatDate(invoice.dueDate)}</TableCell>
                    <TableCell>
                      <StatusBadge kind="invoice" status={invoice.status} />
                      {invoice.overdue && (
                        <Badge variant="destructive" className="ml-1">
                          Overdue
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">{formatPaise(invoice.totalPaise)}</TableCell>
                    <TableCell className="text-right">
                      {formatPaise(invoice.balancePaise)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {summary.count > lease.invoices.length && (
              <p className="text-sm text-muted-foreground">
                The latest {lease.invoices.length} of {summary.count}.
              </p>
            )}
          </>
        )}
      </section>

      <section className="space-y-3" aria-labelledby="payments-heading">
        <h2 id="payments-heading" className="text-lg font-semibold">
          Payments
        </h2>
        {lease.payments.length === 0 ? (
          <p className="text-muted-foreground">Nothing has been paid.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Received</TableHead>
                <TableHead>From</TableHead>
                <TableHead>How</TableHead>
                <TableHead>On</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lease.payments.map((payment) => (
                <TableRow key={payment.id}>
                  <TableCell>
                    {payment.paidOn === null ? '—' : formatDate(payment.paidOn)}
                  </TableCell>
                  <TableCell>{payment.payer?.name ?? '—'}</TableCell>
                  <TableCell>{PAYMENT_METHOD_LABEL[payment.method]}</TableCell>
                  <TableCell>{payment.invoice.number}</TableCell>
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
    </>
  );
}
