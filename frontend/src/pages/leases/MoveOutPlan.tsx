import type { MoveOutPreview } from '@/api/leases';
import { formatPaise } from '@/lib/money';

// What settling a lease's rent to its last day will write, in words: the previews of ending a
// lease, of backing out, and of activating a renewal (which ends the lease it renews). The
// reasons and descriptions are the server's, exactly as they'll be on the documents.
export function MoveOutPlan({ plan }: { plan: MoveOutPreview }) {
  const { creditNotes, newInvoices, depositInvoiceToClose: deposit } = plan;
  if (creditNotes.length === 0 && newInvoices.length === 0 && deposit === null) {
    return <p className="text-sm">The rent already billed is right: nothing to bill or credit.</p>;
  }
  return (
    <ul className="list-disc space-y-1 pl-5 text-sm">
      {creditNotes.map((note) => (
        <li key={note.invoiceId}>
          Credit note of {formatPaise(note.amountPaise)} on {note.number}. {note.reason}.
        </li>
      ))}
      {newInvoices.map((invoice) => (
        <li key={`${invoice.type}-${invoice.month}`}>
          New invoice of {formatPaise(invoice.amountPaise)}. {invoice.description}.
        </li>
      ))}
      {deposit !== null && (
        <li>
          The deposit invoice {deposit.number} is closed: the {formatPaise(deposit.unpaidPaise)}{' '}
          still unpaid on it is no longer collected, unless credit pays it first.
        </li>
      )}
    </ul>
  );
}
