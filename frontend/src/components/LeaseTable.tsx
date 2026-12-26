import { Link } from 'react-router-dom';
import { ROLE_LABEL, type Lease, type LeaseRole } from '@/api/leases';
import { StatusBadge } from '@/components/StatusBadge';
import { TenantLinks } from '@/components/TenantLinks';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate, formatMonth } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { joinList } from '@/lib/text';

// Leases on a flat's page (who lived there), a tenant's page (where, and as what) and the
// leases list (both). `show` names the columns the page itself doesn't already say. The term
// links to the lease. The months not billed have a column only when the list was asked for by them.
export function LeaseTable({
  leases,
  show,
}: {
  leases: (Lease & { role?: LeaseRole })[];
  show: 'tenants' | 'flat' | 'both';
}) {
  const withUnbilled = leases.some((lease) => lease.unbilledMonths !== undefined);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {show !== 'tenants' && <TableHead>Flat</TableHead>}
          {show !== 'flat' && <TableHead>Tenants</TableHead>}
          <TableHead>Status</TableHead>
          <TableHead>Term</TableHead>
          <TableHead className="text-right">Monthly rent</TableHead>
          {withUnbilled && <TableHead>Not billed</TableHead>}
        </TableRow>
      </TableHeader>
      <TableBody>
        {leases.map((lease) => (
          <TableRow key={lease.id}>
            {show !== 'tenants' && (
              <TableCell className="whitespace-normal">
                <Link to={`/flats/${lease.flat.id}`} className="underline">
                  {lease.flat.number}, {lease.building.name}
                </Link>
                {lease.role !== undefined && (
                  <span className="block text-xs text-muted-foreground">
                    {ROLE_LABEL[lease.role]}
                  </span>
                )}
              </TableCell>
            )}
            {show !== 'flat' && (
              <TableCell className="whitespace-normal">
                <TenantLinks tenants={lease.tenants} />
              </TableCell>
            )}
            <TableCell>
              <StatusBadge kind="lease" status={lease.status} />
            </TableCell>
            <TableCell>
              <Link to={`/leases/${lease.id}`} className="underline">
                {formatDate(lease.startDate)} – {formatDate(lease.endDate)}
              </Link>
              {lease.previousLeaseId !== null && (
                <Badge variant="outline" className="ml-2">
                  Renewal
                </Badge>
              )}
              {lease.moveOutDate !== null && (
                <span className="block text-xs text-muted-foreground">
                  Last day {formatDate(lease.moveOutDate)}
                </span>
              )}
            </TableCell>
            <TableCell className="text-right">{formatPaise(lease.monthlyRentPaise)}</TableCell>
            {withUnbilled && (
              <TableCell className="whitespace-normal">
                {joinList((lease.unbilledMonths ?? []).map(formatMonth))}
                <Link to={`/leases/${lease.id}/rent`} className="block underline">
                  Generate rent
                </Link>
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
