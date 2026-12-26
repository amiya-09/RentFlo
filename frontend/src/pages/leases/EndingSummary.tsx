import type { EndPreview, LeaseDetail } from '@/api/leases';
import { DetailList } from '@/components/DetailList';
import { WarningsNotice } from '@/components/WarningsNotice';
import { formatPaise } from '@/lib/money';
import { MoveOutPlan } from './MoveOutPlan';

// What ending a lease (or backing out) will do, before it's done.
export function EndingSummary({ preview, lease }: { preview: EndPreview; lease: LeaseDetail }) {
  const { deposit, creditBalancePaise, warnings } = preview;
  const owed = lease.invoiceSummary.outstandingPaise;
  const hasMoneyToSettle =
    (deposit?.balancePaise ?? 0) > 0 || creditBalancePaise > 0 || preview.creditNotes.length > 0;
  return (
    <section className="space-y-3" aria-labelledby="ending-heading">
      <h2 id="ending-heading" className="font-semibold">
        What this will do
      </h2>
      <MoveOutPlan plan={preview} />
      <DetailList
        items={[
          ['Owed now', owed === 0 ? 'Nothing' : formatPaise(owed)],
          ['Credit now', creditBalancePaise === 0 ? 'None' : formatPaise(creditBalancePaise)],
          [
            'Deposit held',
            deposit === null
              ? 'None'
              : `${formatPaise(deposit.balancePaise)} of ${formatPaise(deposit.requiredPaise)}`,
          ],
        ]}
      />
      {hasMoneyToSettle && (
        <p className="text-sm">
          Credit pays what's owed first, and what's left of it joins the deposit. The deposit is
          then settled: you deduct what's still owed and refund the rest.
        </p>
      )}
      <WarningsNotice warnings={warnings} leaseId={lease.id} />
    </section>
  );
}
