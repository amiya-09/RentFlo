import { useNavigate } from 'react-router-dom';
import {
  useActivateLease,
  useActivatePreview,
  type ActivatePreview,
  type LeaseDetail,
} from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { DetailList } from '@/components/DetailList';
import { LoadError } from '@/components/LoadError';
import { WarningsNotice } from '@/components/WarningsNotice';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { formatDate, formatMonth } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import type { NoticeState } from '@/lib/routeNotice';
import { LeaseActionPage } from './LeaseActionPage';
import { LeaseRefusal } from './LeaseRefusal';
import { activatedText } from './leaseText';
import { MoveOutPlan } from './MoveOutPlan';

// POST /leases/:id/activate, with what it will bill shown first (activate-preview): it issues
// numbered invoices, freezes the terms, and for a renewal ends the current lease.
export default function ActivateLeasePage() {
  return (
    <LeaseActionPage title="Activate lease" action="ACTIVATE">
      {(lease) => <Activate lease={lease} />}
    </LeaseActionPage>
  );
}

function Activate({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const to = `/leases/${lease.id}`;
  const preview = useActivatePreview(lease.id);
  const activate = useActivateLease(lease.id);

  // isError first: a refetch that was refused leaves the earlier preview in `data`.
  if (preview.isError) {
    return preview.error instanceof ApiError && preview.error.status < 500 ? (
      <LeaseRefusal error={preview.error} lease={lease} />
    ) : (
      <LoadError
        what="what activating will bill"
        error={preview.error}
        onRetry={() => void preview.refetch()}
        retrying={preview.isFetching}
      />
    );
  }
  if (preview.data === undefined) {
    return <p className="text-muted-foreground">Working out what will be billed…</p>;
  }

  function onActivate() {
    activate.mutate(undefined, {
      onSuccess: (result) => {
        const state: NoticeState = { notice: activatedText(result), warnings: result.warnings };
        navigate(to, { state });
      },
    });
  }

  return (
    <div className="max-w-2xl space-y-4">
      <p>
        From then on the terms can't be edited and the lease can't be cancelled, only ended. Tenants
        with no login yet are sent an invite by email.
      </p>
      <PreviewDetails preview={preview.data} lease={lease} />
      <LeaseRefusal error={activate.error} lease={lease} write />
      <div className="flex flex-wrap gap-3">
        <Button onClick={onActivate} disabled={activate.isPending || preview.isFetching}>
          {activate.isPending ? 'Activating…' : 'Activate'}
        </Button>
        <ButtonLink to={to} variant="outline">
          Back
        </ButtonLink>
      </div>
    </div>
  );
}

function PreviewDetails({ preview, lease }: { preview: ActivatePreview; lease: LeaseDetail }) {
  const { previousLease, deposit, credit, rent, warnings } = preview;
  const amount = (paise: number) => (paise === 0 ? 'Nothing' : formatPaise(paise));
  return (
    <>
      {previousLease !== null && (
        <section className="space-y-2" aria-labelledby="ending-heading">
          <h2 id="ending-heading" className="font-semibold">
            The current lease ends on {formatDate(previousLease.lastDay)}
          </h2>
          <MoveOutPlan plan={previousLease} />
        </section>
      )}
      <section className="space-y-2" aria-labelledby="billing-heading">
        <h2 id="billing-heading" className="font-semibold">
          On this lease
        </h2>
        <DetailList
          items={[
            ['Deposit', deposit.requiredPaise === 0 ? 'None' : formatPaise(deposit.requiredPaise)],
            previousLease === null
              ? null
              : ['Deposit carried over', amount(deposit.intoDepositPaise)],
            ['Deposit billed now', amount(deposit.billedPaise)],
            deposit.toCreditPaise === 0
              ? null
              : ['Deposit above that, kept as credit', formatPaise(deposit.toCreditPaise)],
            credit.carriedOverPaise === 0
              ? null
              : ['Credit carried over', formatPaise(credit.carriedOverPaise)],
            [
              'Rent billed now',
              rent === null
                ? 'Nothing: the first month is billed once it starts'
                : `${formatPaise(rent.amountPaise)} for ${formatMonth(rent.month)}`,
            ],
          ]}
        />
        {/* "YYYY-MM" sorts as months do. The server says the same after activating. */}
        {rent !== null && lease.startDate.slice(0, 7) < rent.month && (
          <p className="text-sm">
            This lease started on {formatDate(lease.startDate)}, but only this month is billed now.
            The months before it have to be generated afterwards.
          </p>
        )}
      </section>
      <WarningsNotice warnings={warnings} />
    </>
  );
}
