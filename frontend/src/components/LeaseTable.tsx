import { Link } from 'react-router-dom';
import type { Lease, LeaseRole } from '@/api/leases';
import { StatusBadge } from '@/components/StatusBadge';
import { TenantLinks } from '@/components/TenantLinks';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';

const ROLE_LABEL: Record<LeaseRole, string> = {
  PRIMARY: 'Primary tenant',
  CO_TENANT: 'Co-tenant',
};

// Leases on a flat's page (who lived there) or a tenant's page (where, and as what). The
// `show` prop names the column the page itself doesn't already say.
export function LeaseTable({
  leases,
  show,
}: {
  leases: (Lease & { role?: LeaseRole })[];
  show: 'tenants' | 'flat';
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{show === 'tenants' ? 'Tenants' : 'Flat'}</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Term</TableHead>
          <TableHead className="text-right">Monthly rent</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {leases.map((lease) => (
          <TableRow key={lease.id}>
            <TableCell className="whitespace-normal">
              {show === 'tenants' ? (
                <TenantLinks tenants={lease.tenants} />
              ) : (
                <>
                  <Link to={`/flats/${lease.flat.id}`} className="underline">
                    {lease.flat.number}, {lease.building.name}
                  </Link>
                  {lease.role !== undefined && (
                    <span className="block text-xs text-muted-foreground">
                      {ROLE_LABEL[lease.role]}
                    </span>
                  )}
                </>
              )}
            </TableCell>
            <TableCell>
              <StatusBadge kind="lease" status={lease.status} />
            </TableCell>
            <TableCell>
              {formatDate(lease.startDate)} – {formatDate(lease.endDate)}
              {lease.moveOutDate !== null && (
                <span className="block text-xs text-muted-foreground">
                  Last day {formatDate(lease.moveOutDate)}
                </span>
              )}
            </TableCell>
            <TableCell className="text-right">{formatPaise(lease.monthlyRentPaise)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
