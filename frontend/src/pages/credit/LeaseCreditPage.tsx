import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useCreditStatement, useReverseCreditRefund, type CreditEntry } from '@/api/credit';
import { useLease, type LeaseDetail } from '@/api/leases';
import { useCheckRefund } from '@/api/refunds';
import { ActionDialog } from '@/components/ActionDialog';
import { ButtonLink } from '@/components/ButtonLink';
import { CheckDialog } from '@/components/CheckDialog';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatementTable } from '@/components/StatementTable';
import { WarningsNotice } from '@/components/WarningsNotice';
import { ApiError } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import { noticeFrom, warningsFrom } from '@/lib/routeNotice';
import { creditText } from '@/pages/invoices/invoiceText';
import { checkedRefundText } from '@/pages/refunds/refundText';
import { creditEntryText } from './creditText';

// GET /leases/:id/credit: money the tenants are ahead by, and where it came from and went.
export default function LeaseCreditPage() {
  const { id = '' } = useParams();
  const location = useLocation();
  const lease = useLease(id);
  if (lease.error instanceof ApiError && lease.error.status === 404) {
    return <RecordNotFound what="lease" listPath="/leases" listName="Leases" />;
  }
  if (lease.data === undefined) {
    return lease.isError ? (
      <LoadError
        what="this lease"
        error={lease.error}
        onRetry={() => void lease.refetch()}
        retrying={lease.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading the credit…</p>
    );
  }
  return <CreditView key={`${id} ${location.key}`} lease={lease.data} />;
}

type Dialog = { kind: 'reverse'; entry: CreditEntry } | { kind: 'check'; refundId: string };

function CreditView({ lease }: { lease: LeaseDetail }) {
  const { id, flat, building } = lease;
  const location = useLocation();
  const [warnings, setWarnings] = useState(() => warningsFrom(location.state));
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const list = useCreditStatement(id);
  const entries = allItems(list.data);
  const reverse = useReverseCreditRefund(id);
  const check = useCheckRefund();
  const close = () => setDialog(null);

  function actionsOf(entry: CreditEntry) {
    const razorpay = entry.refund?.razorpay;
    return [
      ...(entry.allowedActions.includes('REVERSE')
        ? [{ label: 'Undo', onClick: () => setDialog({ kind: 'reverse', entry }) }]
        : []),
      ...(entry.allowedActions.includes('CHECK') && razorpay !== undefined
        ? [
            {
              label: 'Check refund',
              onClick: () => {
                check.mutate(razorpay.id);
                setDialog({ kind: 'check', refundId: razorpay.id });
              },
            },
          ]
        : []),
    ];
  }

  return (
    <section className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold">Credit</h1>
        <p className="text-sm">
          <Link to={`/leases/${id}`} className="underline">
            Lease of {flat.number}, {building.name}
          </Link>
        </p>
      </div>
      <p>
        <strong>{formatPaise(lease.creditBalancePaise)}</strong> on the lease now. Credit pays the
        next bill by itself; once the lease has ended and its deposit is settled, what's left is
        refunded.
      </p>
      {lease.allowedActions.includes('REFUND_CREDIT') && (
        <ButtonLink to={`/leases/${id}/credit/refund`}>Refund credit</ButtonLink>
      )}
      <DoneNotice message={noticeFrom(location.state)} />
      <WarningsNotice warnings={warnings} leaseId={id} onDismiss={() => setWarnings([])} />

      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the statement"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading the statement…</p>
        )
      ) : entries.length === 0 ? (
        <p className="text-muted-foreground">This lease has never had credit.</p>
      ) : (
        <StatementTable
          kind="CREDIT"
          rows={entries.map((entry) => ({
            id: entry.id,
            occurredOn: entry.occurredOn,
            text: creditEntryText(entry),
            note: (entry.type === 'REFUND' ? entry.refund?.reference : null) ?? entry.reason,
            amountPaise: entry.amountPaise,
            balanceAfterPaise: entry.balanceAfterPaise,
            undone: entry.reversedById !== null,
            razorpay: entry.type === 'REFUND' ? entry.refund?.razorpay : undefined,
            actions: actionsOf(entry),
          }))}
        />
      )}
      <LoadMore {...list} />

      {dialog?.kind === 'reverse' && (
        <ActionDialog
          title={`Undo refund ${dialog.entry.refund?.number ?? ''}?`}
          description={`For a refund that never arrived, or was recorded by mistake. ${formatPaise(-dialog.entry.amountPaise)} is credit on the lease again. No money moves.`}
          reasonLabel="Reason"
          confirmLabel="Undo refund"
          pendingLabel="Undoing…"
          destructive
          onConfirm={async (reason) => {
            const { credit } = await reverse.mutateAsync({ refundId: dialog.entry.id, reason });
            const undid = `Undid refund ${dialog.entry.refund?.number ?? ''}.`;
            return { notice: [undid, ...creditText(credit)].join(' ') };
          }}
          onClose={close}
        />
      )}
      {dialog?.kind === 'check' && (
        <CheckDialog
          title="Refund through Razorpay"
          result={check.data === undefined ? null : checkedRefundText(check.data)}
          error={check.error}
          pending={check.isPending}
          onAgain={() => check.mutate(dialog.refundId)}
          onClose={close}
        />
      )}
    </section>
  );
}
