import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import {
  useCheckRefund,
  useRazorpayRefunds,
  type RazorpayRefundListItem,
  type RefundKind,
} from '@/api/refunds';
import { CheckDialog } from '@/components/CheckDialog';
import { DateTime } from '@/components/DateTime';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { RefundState } from '@/components/RefundState';
import { ViewNav } from '@/components/ViewNav';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatPaise } from '@/lib/money';
import { checkedRefundText } from './refundText';
import { REFUND_VIEWS } from './refundViews';

// GET /razorpay-refunds, newest first: refunds of deposits, of lease credit and of payments that
// went wrong, in one place. Asking for one is on the page of what it gives back; so are the
// refunds paid by hand.
export default function RefundsPage() {
  const [params] = useSearchParams();
  const view = REFUND_VIEWS.find(({ name }) => name === params.get('view')) ?? REFUND_VIEWS[0];
  const list = useRazorpayRefunds(view.filters);
  const refunds = allItems(list.data);
  const check = useCheckRefund();
  // The refund being checked. Kept here, not in its row: once it's finished it leaves the list,
  // and the answer must stay on screen.
  const [checking, setChecking] = useState<string | null>(null);

  function ask(id: string) {
    setChecking(id);
    check.mutate(id);
  }

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Refunds through Razorpay</h1>
      <p className="text-sm text-muted-foreground">
        A refund you paid yourself is on its deposit's or lease credit's own page.
      </p>
      <ViewNav
        label="Which refunds"
        views={REFUND_VIEWS}
        current={view.name}
        hrefOf={(name) => `/refunds?view=${name}`}
      />
      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the refunds"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading refunds…</p>
        )
      ) : refunds.length === 0 ? (
        <p className="text-muted-foreground">{view.empty}</p>
      ) : (
        <RefundTable refunds={refunds} onCheck={ask} />
      )}
      <LoadMore {...list} />

      {checking !== null && (
        <CheckDialog
          title="Refund through Razorpay"
          result={check.data === undefined ? null : checkedRefundText(check.data)}
          error={check.error}
          pending={check.isPending}
          onAgain={() => check.mutate(checking)}
          onClose={() => setChecking(null)}
        />
      )}
    </section>
  );
}

const KIND_LABEL: Record<RefundKind, string> = {
  DEPOSIT: 'Deposit',
  CREDIT: 'Lease credit',
  CAPTURE_PROBLEM: 'Payment that went wrong',
};

// Where the refund is among everything else about its money.
function pageOf({ kind, depositId, lease, invoice }: RazorpayRefundListItem): string {
  if (kind === 'DEPOSIT' && depositId !== null) {
    return `/deposits/${depositId}`;
  }
  return kind === 'CREDIT' ? `/leases/${lease.id}/credit` : `/invoices/${invoice.id}`;
}

function RefundTable({
  refunds,
  onCheck,
}: {
  refunds: RazorpayRefundListItem[];
  onCheck: (id: string) => void;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Asked for</TableHead>
          <TableHead>Refund of</TableHead>
          <TableHead>To</TableHead>
          <TableHead className="text-right">Amount</TableHead>
          <TableHead>Where it stands</TableHead>
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {refunds.map((refund) => (
          <TableRow key={refund.id}>
            <TableCell>
              <DateTime iso={refund.requestedAt} />
            </TableCell>
            <TableCell className="whitespace-normal">
              <Link to={pageOf(refund)} className="font-medium underline">
                {KIND_LABEL[refund.kind]}
              </Link>
              {refund.number !== null && (
                <span className="block text-xs text-muted-foreground">{refund.number}</span>
              )}
              <span className="block text-xs text-muted-foreground">
                Paid on{' '}
                <Link to={`/invoices/${refund.invoice.id}`} className="underline">
                  {refund.invoice.number}
                </Link>
              </span>
            </TableCell>
            <TableCell className="whitespace-normal">
              {refund.payee === null ? (
                '—'
              ) : (
                <Link to={`/tenants/${refund.payee.id}`} className="underline">
                  {refund.payee.name}
                </Link>
              )}
              <span className="block text-xs text-muted-foreground">
                <Link to={`/leases/${refund.lease.id}`} className="underline">
                  {refund.flat.number}, {refund.building.name}
                </Link>
              </span>
            </TableCell>
            <TableCell className="text-right">{formatPaise(refund.amountPaise)}</TableCell>
            <TableCell className="max-w-sm whitespace-normal">
              <RefundState refund={refund} kind={refund.kind} />
            </TableCell>
            <TableCell>
              {refund.allowedActions.includes('CHECK') && (
                <Button variant="outline" size="sm" onClick={() => onCheck(refund.id)}>
                  Check refund
                </Button>
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
