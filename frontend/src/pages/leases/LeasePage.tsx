import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ROLE_LABEL,
  useCancelLease,
  useLease,
  useRenewLease,
  useWithdrawNotice,
  type LeaseDetail,
  type LeaseEndReason,
} from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DetailList } from '@/components/DetailList';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatusBadge } from '@/components/StatusBadge';
import { WarningsNotice } from '@/components/WarningsNotice';
import { Badge } from '@/components/ui/badge';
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
import { formatDate, termLength } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { formatPhone } from '@/lib/phone';
import { noticeFrom, warningsFrom, type NoticeState } from '@/lib/routeNotice';
import { plural } from '@/lib/text';
import { floorName } from '@/pages/buildings/names';
import { LeaseMoney } from './LeaseMoney';
import { whyNotActivatable } from './leaseText';

// GET /leases/:id: the terms, the people, the money, and what can be done now.
export default function LeasePage() {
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
      <p className="text-muted-foreground">Loading the lease…</p>
    );
  }
  // location.key: each arrival has its own, so a notice handed over by the page before shows
  // even when the lease was already on screen (a renewal's page to the lease it renews).
  return <LeaseView key={`${id} ${location.key}`} lease={lease.data} />;
}

const END_REASON: Record<LeaseEndReason, string> = {
  MOVED_OUT: 'They moved out',
  RENEWED: 'Renewed',
  BACKED_OUT: 'They backed out before moving in',
};

// The note is what the Owner typed; on a renewal it's the server's own, which repeats what the
// link to the renewal says.
function whyEnded(reason: LeaseEndReason, note: string | null): string {
  const text = END_REASON[reason];
  return note === null || reason === 'RENEWED' ? text : `${text}: ${note}`;
}

type Dialog = 'cancel' | 'withdraw' | 'renew' | null;

function LeaseView({ lease }: { lease: LeaseDetail }) {
  const { id, flat, floor, building, previousLease, renewedBy } = lease;
  const can = new Set(lease.allowedActions);
  const location = useLocation();
  const [notice, setNotice] = useState(() => noticeFrom(location.state));
  const [warnings, setWarnings] = useState(() => warningsFrom(location.state));
  const [dialog, setDialog] = useState<Dialog>(null);
  const navigate = useNavigate();
  const cancel = useCancelLease(id);
  const withdraw = useWithdrawNotice(id);
  const renew = useRenewLease(id);
  const notYet = whyNotActivatable(lease);

  function open(next: Dialog) {
    setNotice(null);
    setWarnings([]);
    setDialog(next);
  }
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) {
      setDialog(null);
    }
  };

  return (
    <section className="space-y-6">
      <div className="space-y-1">
        <p className="text-sm">
          <Link to="/leases" className="underline">
            Leases
          </Link>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">
            Lease of {flat.number}, {building.name}
          </h1>
          <StatusBadge kind="lease" status={lease.status} />
          {previousLease !== null && <Badge variant="outline">Renewal</Badge>}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {can.has('ACTIVATE') && <ButtonLink to={`/leases/${id}/activate`}>Activate</ButtonLink>}
        {can.has('UPDATE') && (
          <ButtonLink to={`/leases/${id}/edit`} variant="outline">
            Edit
          </ButtonLink>
        )}
        {can.has('REPLACE_TENANTS') && (
          <ButtonLink to={`/leases/${id}/tenants`} variant="outline">
            Change tenants
          </ButtonLink>
        )}
        {can.has('RECORD_NOTICE') && (
          <ButtonLink to={`/leases/${id}/notice`} variant="outline">
            Record notice
          </ButtonLink>
        )}
        {can.has('WITHDRAW_NOTICE') && (
          <Button variant="outline" onClick={() => open('withdraw')}>
            Withdraw notice
          </Button>
        )}
        {/* The server lists RENEW even when there is a renewal; its link is below then. */}
        {can.has('RENEW') && renewedBy === null && (
          <Button variant="outline" onClick={() => open('renew')}>
            Renew
          </Button>
        )}
        {lease.deposit?.status === 'IN_SETTLEMENT' && (
          <ButtonLink to={`/deposits/${lease.deposit.id}`}>Settle the deposit</ButtonLink>
        )}
        {can.has('REFUND_CREDIT') && (
          <ButtonLink to={`/leases/${id}/credit/refund`}>Refund credit</ButtonLink>
        )}
        {can.has('GENERATE_RENT') && (
          <ButtonLink to={`/leases/${id}/rent`} variant="outline">
            Generate rent
          </ButtonLink>
        )}
        {can.has('RAISE_CHARGE') && (
          <ButtonLink to={`/leases/${id}/charge`} variant="outline">
            Raise a charge
          </ButtonLink>
        )}
        {can.has('CHANGE_DEPOSIT') && (
          <ButtonLink to={`/leases/${id}/deposit`} variant="outline">
            Change deposit
          </ButtonLink>
        )}
        {can.has('END') && (
          <ButtonLink to={`/leases/${id}/end`} variant="outline">
            End lease
          </ButtonLink>
        )}
        {can.has('BACK_OUT') && (
          <ButtonLink to={`/leases/${id}/back-out`} variant="outline">
            They backed out
          </ButtonLink>
        )}
        {can.has('CANCEL') && (
          <Button variant="ghost" className="text-destructive" onClick={() => open('cancel')}>
            Cancel draft
          </Button>
        )}
      </div>

      {notYet !== null && <p className="text-sm text-muted-foreground">{notYet}</p>}
      <DoneNotice message={notice} />
      <WarningsNotice warnings={warnings} leaseId={id} onDismiss={() => setWarnings([])} />

      <DetailList
        items={[
          [
            'Flat',
            <Link key="flat" to={`/flats/${flat.id}`} className="underline">
              {flat.number}, {floorName(floor)}, {building.name}
            </Link>,
          ],
          [
            'Term',
            `${formatDate(lease.startDate)} – ${formatDate(lease.endDate)} (${termLength(lease.startDate, lease.endDate)})`,
          ],
          lease.moveOutDate === null ? null : ['Last day', formatDate(lease.moveOutDate)],
          lease.endReason === null
            ? null
            : ['Why it ended', whyEnded(lease.endReason, lease.endNote)],
          ['Monthly rent', formatPaise(lease.monthlyRentPaise)],
          ['Deposit', lease.depositPaise === 0 ? 'No deposit' : formatPaise(lease.depositPaise)],
          ['Notice period', plural(lease.noticePeriodDays, 'day')],
          ['Other terms', lease.terms],
        ]}
      />
      {previousLease !== null && (
        <p className="text-sm">
          Renews the{' '}
          <Link to={`/leases/${previousLease.id}`} className="underline">
            lease from {formatDate(previousLease.startDate)}
          </Link>
          .
        </p>
      )}
      {renewedBy !== null && (
        <p className="text-sm">
          {renewedBy.status === 'DRAFT' ? 'Has a renewal draft: the ' : 'Renewed by the '}
          <Link to={`/leases/${renewedBy.id}`} className="underline">
            lease from {formatDate(renewedBy.startDate)}
          </Link>
          .
        </p>
      )}

      <section className="space-y-3" aria-labelledby="tenants-heading">
        <h2 id="tenants-heading" className="text-lg font-semibold">
          Tenants
        </h2>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Contact</TableHead>
              <TableHead>Login</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {lease.tenants.map((tenant) => (
              <TableRow key={tenant.id}>
                <TableCell>
                  <Link to={`/tenants/${tenant.id}`} className="font-medium underline">
                    {tenant.name}
                  </Link>
                  {tenant.archived && (
                    <Badge variant="outline" className="ml-2">
                      Archived
                    </Badge>
                  )}
                  <span className="block text-xs text-muted-foreground">
                    {ROLE_LABEL[tenant.role]}
                  </span>
                </TableCell>
                <TableCell>
                  {tenant.email}
                  {tenant.phone !== null && (
                    <span className="block text-xs text-muted-foreground">
                      {formatPhone(tenant.phone)}
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  <StatusBadge kind="account" status={tenant.accountStatus} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      {lease.status !== 'DRAFT' && lease.status !== 'CANCELLED' && <LeaseMoney lease={lease} />}

      <ConfirmDialog
        open={dialog === 'cancel'}
        onOpenChange={onOpenChange}
        title="Cancel this draft?"
        description="Nothing was billed, so nothing is owed. The draft is kept, marked cancelled, and can't be opened again: a new one would have to be made."
        confirmLabel="Cancel draft"
        pendingLabel="Cancelling…"
        cancelLabel="Keep draft"
        destructive
        onConfirm={async () => {
          await cancel.mutateAsync(undefined);
          setNotice('Cancelled the draft.');
        }}
      />
      <ConfirmDialog
        open={dialog === 'withdraw'}
        onOpenChange={onOpenChange}
        title="Withdraw the notice?"
        description="The tenants are staying: the lease goes back to active, with no last day, and rent is billed every month again."
        confirmLabel="Withdraw notice"
        pendingLabel="Withdrawing…"
        onConfirm={async () => {
          const result = await withdraw.mutateAsync(undefined);
          setNotice('Withdrew the notice. The lease is active again.');
          setWarnings(result.warnings);
        }}
      />
      <ConfirmDialog
        open={dialog === 'renew'}
        onOpenChange={onOpenChange}
        title="Make a renewal draft?"
        description={`It copies this lease's tenants, rent, deposit and terms, and starts the day after this lease's last day (${formatDate(lease.moveOutDate ?? lease.endDate)}). You can change everything but the flat before activating it. Nothing happens to this lease until then.`}
        confirmLabel="Make the draft"
        pendingLabel="Making it…"
        onConfirm={async () => {
          const result = await renew.mutateAsync(undefined);
          const state: NoticeState = {
            notice: 'Made the renewal draft. Check its dates, rent and deposit.',
            warnings: result.warnings,
          };
          navigate(`/leases/${result.lease.id}`, { state });
        }}
      />
    </section>
  );
}
