import { useNavigate } from 'react-router-dom';
import { useUpdateLease, type LeaseDetail } from '@/api/leases';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { formatDate } from '@/lib/dates';
import { pickChanged } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { LeaseActionPage } from './LeaseActionPage';
import { LeaseForm } from './LeaseForm';
import { leaseInputsOf } from './leaseValues';

// PATCH /leases/:id with only the changed terms. A draft only.
export default function EditLeasePage() {
  return (
    <LeaseActionPage title="Edit draft" action="UPDATE">
      {(lease) => <EditForm lease={lease} />}
    </LeaseActionPage>
  );
}

function EditForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const update = useUpdateLease(lease.id);
  const to = `/leases/${lease.id}`;
  return (
    <>
      {lease.previousLease !== null && (
        <Alert>
          <AlertDescription>
            This is a renewal: activating it ends the current lease on the day before its first day.
            That lease started on {formatDate(lease.previousLease.startDate)}, so the first day here
            must be later.
          </AlertDescription>
        </Alert>
      )}
      <LeaseForm
        defaultValues={leaseInputsOf(lease)}
        submitLabel="Save changes"
        pendingText="Saving…"
        cancelTo={to}
        save={async (values, changed) => {
          const { warnings } = await update.mutateAsync(pickChanged(values, changed));
          const state: NoticeState = { notice: 'Saved the draft.', warnings };
          navigate(to, { state });
        }}
      />
    </>
  );
}
