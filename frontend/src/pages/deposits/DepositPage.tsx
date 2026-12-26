import { useState, type ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import {
  useDeposit,
  useReverseDepositRefund,
  useSettleDeposit,
  type DepositDetail,
  type DepositEntry,
  type SettlementRow,
} from '@/api/deposits';
import { useReversePayment } from '@/api/payments';
import { useCheckRefund } from '@/api/refunds';
import { ActionDialog } from '@/components/ActionDialog';
import { ButtonLink } from '@/components/ButtonLink';
import { CheckDialog } from '@/components/CheckDialog';
import { DateTime } from '@/components/DateTime';
import { DetailList } from '@/components/DetailList';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatementTable } from '@/components/StatementTable';
import { StatusBadge } from '@/components/StatusBadge';
import { WarningsNotice } from '@/components/WarningsNotice';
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
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { noticeFrom, warningsFrom } from '@/lib/routeNotice';
import { reversedText } from '@/pages/payments/paymentText';
import { checkedRefundText } from '@/pages/refunds/refundText';
import { DeductDialog } from './DeductDialog';
import { entryText, OUTCOME_LABEL, settledText, whatsLeft } from './depositText';

// GET /deposits/:id: what's held, what settling it still needs, and everything that moved it.
export default function DepositPage() {
  const { id = '' } = useParams();
  const location = useLocation();
  const deposit = useDeposit(id);

  if (deposit.error instanceof ApiError && deposit.error.status === 404) {
    return <RecordNotFound what="deposit" listPath="/deposits" listName="Deposits" />;
  }
  if (deposit.data === undefined) {
    return deposit.isError ? (
      <LoadError
        what="this deposit"
        error={deposit.error}
        onRetry={() => void deposit.refetch()}
        retrying={deposit.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading the deposit…</p>
    );
  }
  return <DepositView key={`${id} ${location.key}`} deposit={deposit.data} />;
}

type Dialog =
  | { kind: 'settle' }
  | { kind: 'deduct'; row: SettlementRow }
  | { kind: 'reverse'; entry: DepositEntry }
  | { kind: 'check'; refundId: string };

function DepositView({ deposit }: { deposit: DepositDetail }) {
  const { id, status, lease, flat, building, primaryTenant, depositInvoice, totals } = deposit;
  const can = new Set(deposit.allowedActions);
  const location = useLocation();
  const [warnings, setWarnings] = useState(() => warningsFrom(location.state));
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const settle = useSettleDeposit(id);
  const reverseRefund = useReverseDepositRefund(id);
  const reversePayment = useReversePayment();
  const check = useCheckRefund();
  const close = () => setDialog(null);
  const left = whatsLeft(deposit);

  // A deduction is undone as the payment it made; a refund as itself.
  async function reverse(entry: DepositEntry, reason: string): Promise<string> {
    if (entry.type === 'DEDUCTION' && entry.payment !== null) {
      return reversedText(await reversePayment.mutateAsync({ id: entry.payment.id, reason }));
    }
    const undone = await reverseRefund.mutateAsync({ refundId: entry.id, reason });
    return `Undid refund ${entry.number ?? ''}. ${formatPaise(undone.deposit.balancePaise)} is in the deposit.`;
  }

  function dialogFor(open: Dialog): ReactNode {
    switch (open.kind) {
      case 'settle':
        return (
          <ActionDialog
            title="Settle this deposit?"
            description="This closes it for good: nothing on its statement can be changed or undone afterwards."
            confirmLabel="Settle the deposit"
            pendingLabel="Settling…"
            leaseId={lease.id}
            onConfirm={async () => {
              const settled = await settle.mutateAsync(undefined);
              return { notice: settledText(settled.deposit), warnings: settled.warnings };
            }}
            onClose={close}
          >
            {(deposit.settlement?.shortfallPaise ?? 0) > 0 && (
              <p className="text-sm">
                {formatPaise(deposit.settlement?.shortfallPaise ?? 0)} is still owed, more than the
                deposit had. It stays owed on its invoices.
              </p>
            )}
          </ActionDialog>
        );
      case 'deduct':
        return <DeductDialog deposit={deposit} row={open.row} onClose={close} />;
      case 'reverse': {
        const { entry } = open;
        const deduction = entry.type === 'DEDUCTION';
        return (
          <ActionDialog
            title={deduction ? 'Undo this deduction?' : `Undo refund ${entry.number ?? ''}?`}
            description={
              deduction
                ? `${formatPaise(-entry.amountPaise)} goes back into the deposit, and is owed on ${entry.invoice?.number ?? 'its invoice'} again.`
                : `For a refund that never arrived, or was recorded by mistake. ${formatPaise(-entry.amountPaise)} is counted as held in the deposit again. No money moves.`
            }
            reasonLabel="Reason"
            confirmLabel={deduction ? 'Undo deduction' : 'Undo refund'}
            pendingLabel="Undoing…"
            destructive
            onConfirm={async (reason) => ({ notice: await reverse(entry, reason) })}
            onClose={close}
          />
        );
      }
      case 'check':
        return (
          <CheckDialog
            title="Refund through Razorpay"
            result={check.data === undefined ? null : checkedRefundText(check.data)}
            error={check.error}
            pending={check.isPending}
            onAgain={() => check.mutate(open.refundId)}
            onClose={close}
          />
        );
    }
  }

  function actionsOf(entry: DepositEntry) {
    const { razorpay } = entry;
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
        <p className="text-sm">
          <Link to="/deposits" className="underline">
            Deposits
          </Link>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">
            Deposit of {flat.number}, {building.name}
          </h1>
          <StatusBadge kind="deposit" status={status} />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {can.has('REFUND') && (
          <ButtonLink
            to={`/deposits/${id}/refund`}
            variant={can.has('DEDUCT') ? 'outline' : 'default'}
          >
            Refund
          </ButtonLink>
        )}
        {can.has('SETTLE') && (
          <Button onClick={() => setDialog({ kind: 'settle' })}>Settle the deposit</Button>
        )}
      </div>

      <DoneNotice message={noticeFrom(location.state)} />
      <WarningsNotice warnings={warnings} leaseId={lease.id} onDismiss={() => setWarnings([])} />

      <DetailList
        items={[
          ['Held now', formatPaise(deposit.balancePaise)],
          ['Agreed', formatPaise(deposit.requiredPaise)],
          deposit.waitingCreditPaise === 0 || status !== 'IN_SETTLEMENT'
            ? null
            : ['Credit still to use', formatPaise(deposit.waitingCreditPaise)],
          [
            'Lease',
            <Link key="lease" to={`/leases/${lease.id}`} className="underline">
              {primaryTenant?.name ?? 'The lease'}
            </Link>,
          ],
          lease.endedAt === null || lease.moveOutDate === null
            ? null
            : ['Moved out', formatDate(lease.moveOutDate)],
          depositInvoice === null
            ? null
            : [
                'Billed on',
                <Link key="invoice" to={`/invoices/${depositInvoice.id}`} className="underline">
                  {depositInvoice.number}
                </Link>,
              ],
          totals.deductedPaise === 0 ? null : ['Deducted', formatPaise(totals.deductedPaise)],
          totals.refundedPaise === 0 ? null : ['Refunded', formatPaise(totals.refundedPaise)],
          deposit.settledAt === null
            ? null
            : ['Settled', <DateTime key="settled" iso={deposit.settledAt} />],
          deposit.outcome === null ? null : ['How it ended', OUTCOME_LABEL[deposit.outcome]],
        ]}
      />

      {deposit.settlement !== null && (
        <Settlement
          settlement={deposit.settlement}
          canDeduct={can.has('DEDUCT')}
          onDeduct={(row) => setDialog({ kind: 'deduct', row })}
        />
      )}
      {left !== null && <p className="text-sm">{left}</p>}

      <section className="space-y-3" aria-labelledby="statement-heading">
        <h2 id="statement-heading" className="text-lg font-semibold">
          Statement
        </h2>
        {deposit.statement.length === 0 ? (
          <p className="text-muted-foreground">Nothing has been paid into it.</p>
        ) : (
          <StatementTable
            kind="DEPOSIT"
            rows={deposit.statement.map((entry) => ({
              id: entry.id,
              occurredOn: entry.occurredOn,
              text: entryText(entry),
              note: entry.reference ?? entry.reason,
              amountPaise: entry.amountPaise,
              balanceAfterPaise: entry.balanceAfterPaise,
              undone: entry.reversedById !== null,
              razorpay: entry.razorpay,
              actions: actionsOf(entry),
            }))}
          />
        )}
      </section>

      {dialog !== null && dialogFor(dialog)}
    </section>
  );
}

// What's still owed on this lease (and the ones it renews), and what happens to the money.
function Settlement({
  settlement,
  canDeduct,
  onDeduct,
}: {
  settlement: NonNullable<DepositDetail['settlement']>;
  canDeduct: boolean;
  onDeduct: (row: SettlementRow) => void;
}) {
  const { unpaid, unpaidPaise, refundDuePaise, shortfallPaise } = settlement;
  return (
    <section className="space-y-3" aria-labelledby="settlement-heading">
      <h2 id="settlement-heading" className="text-lg font-semibold">
        Settlement
      </h2>
      <DetailList
        items={[
          ['Still owed', unpaidPaise === 0 ? 'Nothing' : formatPaise(unpaidPaise)],
          ['To refund', refundDuePaise === 0 ? 'Nothing' : formatPaise(refundDuePaise)],
          shortfallPaise === 0 ? null : ['Not covered by the deposit', formatPaise(shortfallPaise)],
        ]}
      />
      {unpaid.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Unpaid invoice</TableHead>
              <TableHead>For</TableHead>
              <TableHead className="text-right">Owed</TableHead>
              <TableHead className="text-right">Credit pays</TableHead>
              <TableHead className="text-right">Deposit can pay</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {unpaid.map((row) => (
              <TableRow key={row.invoiceId}>
                <TableCell>
                  <Link to={`/invoices/${row.invoiceId}`} className="underline">
                    {row.number}
                  </Link>
                </TableCell>
                <TableCell className="whitespace-normal">
                  {row.description ?? '—'}
                  {!row.lease.current && (
                    <span className="block text-xs text-muted-foreground">
                      From the lease of {formatDate(row.lease.startDate)}
                    </span>
                  )}
                </TableCell>
                <TableCell className="text-right">{formatPaise(row.duePaise)}</TableCell>
                <TableCell className="text-right">{formatPaise(row.fromCreditPaise)}</TableCell>
                <TableCell className="text-right">{formatPaise(row.proposedPaise)}</TableCell>
                <TableCell className="text-right">
                  {canDeduct && row.proposedPaise > 0 && (
                    <Button size="sm" variant="outline" onClick={() => onDeduct(row)}>
                      Deduct
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
