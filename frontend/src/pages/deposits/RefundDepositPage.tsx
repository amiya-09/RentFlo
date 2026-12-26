import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useDeposit, useRefundDeposit, type DepositDetail } from '@/api/deposits';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { ApiError } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import { RefundForm } from '@/pages/refunds/RefundForm';

// POST /deposits/:id/refunds.
export default function RefundDepositPage() {
  const { id = '' } = useParams();
  const deposit = useDeposit(id);
  if (deposit.error instanceof ApiError && deposit.error.status === 404) {
    return <RecordNotFound what="deposit" listPath="/deposits" listName="Deposits" />;
  }
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Refund the deposit</h1>
      {deposit.data !== undefined ? (
        <Refund key={id} deposit={deposit.data} />
      ) : deposit.isError ? (
        <LoadError
          what="this deposit"
          error={deposit.error}
          onRetry={() => void deposit.refetch()}
          retrying={deposit.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading the deposit…</p>
      )}
    </section>
  );
}

function Refund({ deposit }: { deposit: DepositDetail }) {
  const { id, lease, flat, building, settlement, tenants } = deposit;
  const refund = useRefundDeposit(id);
  // Decided once, as LeaseActionPage: a refund that worked must not hide the form it came from.
  const [allowed] = useState(() => deposit.allowedActions.includes('REFUND'));
  const to = `/deposits/${id}`;
  return (
    <>
      <p className="text-sm">
        <Link to={to} className="underline">
          Deposit of {flat.number}, {building.name}
        </Link>
      </p>
      {allowed && settlement !== null ? (
        <>
          <p>
            {formatPaise(settlement.refundDuePaise)} is to be refunded
            {settlement.unpaidPaise === 0
              ? '.'
              : `, keeping ${formatPaise(settlement.unpaidPaise)} for what's still owed.`}
            {tenants.length > 1 && ' Roommates get a refund each.'}
          </p>
          <RefundForm
            kind="DEPOSIT"
            leaseId={lease.id}
            requestKey={`refund:deposit:${id}`}
            duePaise={settlement.refundDuePaise}
            members={tenants}
            to={to}
            send={(body) => refund.mutateAsync(body)}
          />
        </>
      ) : (
        <p>
          There's nothing to refund from this deposit now.{' '}
          <Link to={to} className="underline">
            Back to the deposit
          </Link>
        </p>
      )}
    </>
  );
}
