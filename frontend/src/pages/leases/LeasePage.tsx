import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import {
  ROLE_LABEL,
  useCancelLease,
  useLease,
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
import { noticeFrom, warningsFrom } from '@/lib/routeNotice';
import { plural } from '@/lib/text';
import { floorName } from '@/pages/buildings/names';
import { LeaseMoney } from './LeaseMoney';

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

type Dialog = 'cancel' | null;

function LeaseView({ lease }: { lease: LeaseDetail }) {
  const { id, flat, floor, building, previousLease, renewedBy } = lease;
  const can = new Set(lease.allowedActions);
  const location = useLocation();
  const [notice, setNotice] = useState(() => noticeFrom(location.state));
  const [warnings, setWarnings] = useState(() => warningsFrom(location.state));
  const [dialog, setDialog] = useState<Dialog>(null);
  const cancel = useCancelLease(id);

  function open(next: Dialog) {
    setNotice(null);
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
        {can.has('CANCEL') && (
          <Button variant="ghost" className="text-destructive" onClick={() => open('cancel')}>
            Cancel draft
          </Button>
        )}
      </div>

      <DoneNotice message={notice} />
      <WarningsNotice warnings={warnings} onDismiss={() => setWarnings([])} />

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
          ...(lease.moveOutDate === null
            ? []
            : [['Last day', formatDate(lease.moveOutDate)] satisfies [string, string]]),
          ...(lease.endReason === null
            ? []
            : [
                ['Why it ended', whyEnded(lease.endReason, lease.endNote)] satisfies [
                  string,
                  string,
                ],
              ]),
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
    </section>
  );
}
