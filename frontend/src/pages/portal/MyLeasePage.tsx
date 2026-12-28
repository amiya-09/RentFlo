import { Link, useParams } from 'react-router-dom';
import { fetchMyAgreement, useMyLease, type MyLeaseDetail } from '@/api/myLeases';
import { ButtonLink } from '@/components/ButtonLink';
import { DetailList } from '@/components/DetailList';
import { DownloadButton } from '@/components/DownloadButton';
import { PortalRecord } from '@/components/PortalRecord';
import { StatusBadge } from '@/components/StatusBadge';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { plural } from '@/lib/text';
import { floorText, leaseDatesText, placeText } from './portalText';

// GET /me/leases/:id: the flat, who lives there, what was agreed, and the agreement itself.
export default function MyLeasePage() {
  const { id = '' } = useParams();
  return (
    <PortalRecord
      reading={useMyLease(id)}
      what="lease"
      title={placeText}
      back={{ to: '/my', label: 'Home' }}
    >
      {(lease) => <LeaseView lease={lease} />}
    </PortalRecord>
  );
}

function LeaseView({ lease }: { lease: MyLeaseDetail }) {
  const { address } = lease.building;
  return (
    <>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge kind="lease" status={lease.status} />
          <span className="text-sm text-muted-foreground">{leaseDatesText(lease)}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <DownloadButton
            fetchFile={() => fetchMyAgreement(lease.id)}
            name={`lease-agreement-${lease.startDate}.pdf`}
          >
            Download the agreement
          </DownloadButton>
          <ButtonLink to={`/my/invoices?leaseId=${lease.id}`} variant="outline" size="sm">
            Its invoices
          </ButtonLink>
        </div>
      </div>

      <section className="space-y-3">
        <h2 className="font-medium">What was agreed</h2>
        <DetailList
          items={[
            ['Rent', `${formatPaise(lease.monthlyRentPaise)} a month`],
            ['Deposit', formatPaise(lease.depositPaise)],
            ['Starts', formatDate(lease.startDate)],
            ['Ends', formatDate(lease.endDate)],
            lease.moveOutDate === null ? null : ['Moving out', formatDate(lease.moveOutDate)],
            ['Notice', plural(lease.noticePeriodDays, 'day')],
          ]}
        />
        {lease.terms !== null && (
          <div className="space-y-1">
            <h3 className="text-sm text-muted-foreground">Other terms</h3>
            <p className="text-sm break-words whitespace-pre-line">{lease.terms}</p>
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="font-medium">Deposit and credit</h2>
        {lease.deposit === null ? (
          <p className="text-muted-foreground">This lease has no deposit.</p>
        ) : (
          <p className="flex flex-wrap items-center gap-2">
            <Link to={`/my/leases/${lease.id}/deposit`} className="underline">
              Deposit
            </Link>
            <span className="tabular-nums">{formatPaise(lease.deposit.balancePaise)}</span>
            <StatusBadge kind="deposit" status={lease.deposit.status} />
          </p>
        )}
        <p>
          <Link to={`/my/leases/${lease.id}/credit`} className="underline">
            Credit
          </Link>{' '}
          <span className="tabular-nums">{formatPaise(lease.creditBalancePaise)}</span>
          <span className="block text-sm text-muted-foreground">
            Money you have paid ahead. It pays your next invoice by itself.
          </span>
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="font-medium">Who lives here</h2>
        <ul className="space-y-1">
          {lease.roommates.map((person, index) => (
            <li key={index}>
              {person.name}
              {person.isMe && ' (you)'}
              {person.role === 'PRIMARY' && (
                <span className="text-sm text-muted-foreground">
                  {' '}
                  · bills are in {person.isMe ? 'your' : 'their'} name
                </span>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="font-medium">Address</h2>
        <address className="text-sm not-italic">
          Flat {lease.flat.number}, {floorText(lease.floor)}
          <br />
          {lease.building.name}
          <br />
          {address.line1}
          {address.line2 !== null && (
            <>
              <br />
              {address.line2}
            </>
          )}
          <br />
          {address.city}, {address.state} {address.pincode}
        </address>
      </section>
    </>
  );
}
