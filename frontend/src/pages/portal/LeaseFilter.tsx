import { useMyLeases } from '@/api/myLeases';
import { FilterSelect } from '@/components/FilterSelect';
import { formatDate } from '@/lib/dates';
import { useAddressFilters } from '@/lib/useAddressFilters';
import { placeText } from './portalText';

// `?leaseId=` above a list, for somebody with more than one lease (a renewal is one of its own).
// Shows nothing for one lease, or when the leases can't be read: the list works without it.
export function LeaseFilter() {
  const leases = useMyLeases();
  const { params, set } = useAddressFilters();
  if (leases.data === undefined || leases.data.length < 2) {
    return null;
  }
  return (
    <FilterSelect
      label="Lease"
      any="All of them"
      value={params.get('leaseId')}
      options={leases.data.map((lease) => ({
        value: lease.id,
        label: `${placeText(lease)}, from ${formatDate(lease.startDate)}`,
      }))}
      onChange={(leaseId) => set({ leaseId })}
    />
  );
}
