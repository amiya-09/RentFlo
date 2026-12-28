import { Link, useParams } from 'react-router-dom';
import { useMyDeposit, type MyDeposit, type MyDepositEntry } from '@/api/myStatements';
import { PortalRecord } from '@/components/PortalRecord';
import { StatusBadge } from '@/components/StatusBadge';
import { formatDate, formatLocalDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { ReceiptButton } from './ReceiptButton';
import { StatementCards } from './StatementCards';
import { depositEntryText, depositText, refundNote } from './statementText';

// GET /me/leases/:id/deposit: what's held, what's still to pay, and every movement.
export default function MyDepositPage() {
  const { id = '' } = useParams();
  return (
    <PortalRecord
      reading={useMyDeposit(id)}
      what="deposit"
      title={() => 'Deposit'}
      back={{ to: `/my/leases/${id}`, label: 'The lease' }}
    >
      {(deposit) =>
        deposit === null ? <p>This lease has no deposit.</p> : <DepositView deposit={deposit} />
      }
    </PortalRecord>
  );
}

function DepositView({ deposit }: { deposit: MyDeposit }) {
  return (
    <>
      <div className="space-y-2">
        <p className="flex flex-wrap items-center gap-2 text-lg">
          <strong className="tabular-nums">{formatPaise(deposit.balancePaise)}</strong> held
          <StatusBadge kind="deposit" status={deposit.status} />
        </p>
        <p>{depositText(deposit)}</p>
        {deposit.settledAt !== null && (
          <p className="text-sm text-muted-foreground">
            Settled on {formatLocalDate(deposit.settledAt)}
          </p>
        )}
        {deposit.unpaidInvoices.length > 0 && (
          <ul className="space-y-1">
            {deposit.unpaidInvoices.map((invoice) => (
              <li key={invoice.id}>
                <Link to={`/my/invoices/${invoice.id}`} className="underline">
                  Pay {invoice.number}
                </Link>
                : {formatPaise(invoice.balancePaise)}
              </li>
            ))}
          </ul>
        )}
        {deposit.creditBalancePaise > 0 && (
          <p className="text-sm">
            There is also {formatPaise(deposit.creditBalancePaise)} of{' '}
            <Link to={`/my/leases/${deposit.lease.id}/credit`} className="underline">
              credit
            </Link>{' '}
            on the lease.
          </p>
        )}
      </div>
      <section className="space-y-3">
        <h2 className="font-medium">What happened to it</h2>
        {deposit.statement.length === 0 ? (
          <p className="text-muted-foreground">Nothing yet.</p>
        ) : (
          <StatementCards
            label="Deposit statement"
            rows={deposit.statement.map((entry) => ({
              id: entry.id,
              occurredOn: entry.occurredOn,
              text: depositEntryText(entry),
              note: refundNote(entry.refund),
              amountPaise: entry.amountPaise,
              balanceAfterPaise: entry.balanceAfterPaise,
              more: <EntryLinks entry={entry} />,
            }))}
          />
        )}
      </section>
    </>
  );
}

// Null ids mean plain text: an invoice or a lease that isn't theirs to open.
function EntryLinks({ entry }: { entry: MyDepositEntry }) {
  const { invoice, payment, fromLease, toLease } = entry;
  const other = fromLease ?? toLease;
  return (
    <>
      {invoice?.id != null && (
        <p className="text-sm">
          <Link to={`/my/invoices/${invoice.id}`} className="underline">
            See {invoice.number}
          </Link>
        </p>
      )}
      {other !== null && (
        <p className="text-sm">
          <Link to={`/my/leases/${other.id}`} className="underline">
            See the lease from {formatDate(other.startDate)}
          </Link>
        </p>
      )}
      {payment !== null && (
        <ReceiptButton
          payment={{
            id: payment.id,
            receiptNumber: payment.receiptNumber,
            status: entry.type === 'REVERSAL' ? 'REVERSED' : 'SUCCEEDED',
          }}
        />
      )}
    </>
  );
}
