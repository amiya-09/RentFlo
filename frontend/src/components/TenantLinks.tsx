import { Fragment } from 'react';
import { Link } from 'react-router-dom';
import type { LeaseMember } from '@/api/leases';

// "Priya Sharma, Ravi Kumar", each linked to their page. Primary tenant first, as the API
// sends them.
export function TenantLinks({ tenants }: { tenants: LeaseMember[] }) {
  return tenants.map((tenant, index) => (
    <Fragment key={tenant.id}>
      {index > 0 && ', '}
      <Link to={`/tenants/${tenant.id}`} className="underline">
        {tenant.name}
      </Link>
    </Fragment>
  ));
}
