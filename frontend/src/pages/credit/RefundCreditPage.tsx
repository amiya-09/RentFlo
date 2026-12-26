import { useRefundCredit } from '@/api/credit';
import type { LeaseDetail } from '@/api/leases';
import { formatPaise } from '@/lib/money';
import { LeaseActionPage } from '@/pages/leases/LeaseActionPage';
import { RefundForm } from '@/pages/refunds/RefundForm';

// POST /leases/:id/credit/refunds: an ended lease has credit that no bill will use.
export default function RefundCreditPage() {
  return (
    <LeaseActionPage title="Refund credit" action="REFUND_CREDIT">
      {(lease) => <Refund lease={lease} />}
    </LeaseActionPage>
  );
}

function Refund({ lease }: { lease: LeaseDetail }) {
  const refund = useRefundCredit(lease.id);
  return (
    <>
      <p>
        {formatPaise(lease.creditBalancePaise)} of credit is left on this lease. Anything still owed
        is paid from it first.
      </p>
      <RefundForm
        kind="CREDIT"
        leaseId={lease.id}
        requestKey={`refund:credit:${lease.id}`}
        duePaise={lease.creditBalancePaise}
        members={lease.tenants}
        to={`/leases/${lease.id}/credit`}
        send={(body) => refund.mutateAsync(body)}
      />
    </>
  );
}
