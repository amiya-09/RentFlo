import { Link } from 'react-router-dom';
import type { LeaseDetail } from '@/api/leases';
import { DetailList } from '@/components/DetailList';
import { InvoiceTable } from '@/components/InvoiceTable';
import { StatusBadge } from '@/components/StatusBadge';
import { formatPaise } from '@/lib/money';
import { plural } from '@/lib/text';
import { PaymentActions } from '@/pages/payments/PaymentActions';
import { PaymentTable } from '@/pages/payments/PaymentTable';

// The lease's money: deposit, credit, what's owed, and the latest invoices and payments (the
// API sends the newest 12 of each).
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
                  <Link to={`/deposits/${deposit.id}`} className="underline">
                    {formatPaise(deposit.balancePaise)} of {formatPaise(deposit.requiredPaise)}
                  </Link>{' '}
                  <StatusBadge kind="deposit" status={deposit.status} />
                </>
              ),
            ],
            [
              'Credit',
              <Link key="credit" to={`/leases/${lease.id}/credit`} className="underline">
                {formatPaise(lease.creditBalancePaise)}
              </Link>,
            ],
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
            <InvoiceTable invoices={lease.invoices} show="lease" />
            {summary.count > lease.invoices.length && (
              <p className="text-sm text-muted-foreground">
                The latest {lease.invoices.length} of {summary.count}.{' '}
                <Link to={`/invoices?leaseId=${lease.id}`} className="underline">
                  See all
                </Link>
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
          <>
            <PaymentActions>
              {(act) => <PaymentTable payments={lease.payments} show="lease" act={act} />}
            </PaymentActions>
            <p className="text-sm">
              <Link to={`/payments?view=all&leaseId=${lease.id}`} className="underline">
                All payments of this lease
              </Link>
            </p>
          </>
        )}
      </section>
    </>
  );
}
