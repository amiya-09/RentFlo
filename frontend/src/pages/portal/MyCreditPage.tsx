import { Link, useParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useMyCredit } from '@/api/myStatements';
import { LoadMore } from '@/components/LoadMore';
import { PortalRecord } from '@/components/PortalRecord';
import { formatPaise } from '@/lib/money';
import { StatementCards } from './StatementCards';
import { creditEntryText, refundNote } from './statementText';

// GET /me/leases/:id/credit: money the lease is ahead by, newest movement first.
export default function MyCreditPage() {
  const { id = '' } = useParams();
  const credit = useMyCredit(id);
  return (
    <PortalRecord
      reading={credit}
      what="credit"
      title={() => 'Credit'}
      back={{ to: `/my/leases/${id}`, label: 'The lease' }}
    >
      {(data) => {
        const entries = allItems(data);
        return (
          <>
            <div className="space-y-2">
              <p className="text-lg">
                <strong className="tabular-nums">
                  {/* The newest answer: every page carries the balance. */}
                  {formatPaise(data.pages.at(-1)?.balancePaise ?? 0)}
                </strong>{' '}
                of credit
              </p>
              <p>Money you have paid ahead. It pays your next invoice by itself.</p>
            </div>
            <section className="space-y-3">
              <h2 className="font-medium">What happened to it</h2>
              {entries.length === 0 ? (
                <p className="text-muted-foreground">Nothing yet.</p>
              ) : (
                <StatementCards
                  label="Credit statement"
                  rows={entries.map((entry) => ({
                    id: entry.id,
                    occurredOn: entry.occurredOn,
                    text: creditEntryText(entry),
                    note: refundNote(entry.refund),
                    amountPaise: entry.amountPaise,
                    balanceAfterPaise: entry.balanceAfterPaise,
                    more: entry.invoice !== null && (
                      <p className="text-sm">
                        <Link to={`/my/invoices/${entry.invoice.id}`} className="underline">
                          See {entry.invoice.number}
                        </Link>
                      </p>
                    ),
                  }))}
                />
              )}
              <LoadMore {...credit} />
            </section>
          </>
        );
      }}
    </PortalRecord>
  );
}
