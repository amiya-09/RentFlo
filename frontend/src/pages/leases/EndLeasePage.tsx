import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { z } from 'zod';
import { useEndLease, useEndPreview, type LeaseDetail } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { DateInput } from '@/components/DateInput';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import { formatDate, isIsoDate } from '@/lib/dates';
import { isoDateSchema, optionalTextSchema } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { EndingSummary } from './EndingSummary';
import { LeaseActionPage } from './LeaseActionPage';
import { LeaseRefusal } from './LeaseRefusal';
import { endedText } from './leaseText';
import { PreviewGate } from './PreviewGate';
import { isReady, messageFor } from './previews';

// POST /leases/:id/end: the tenants have left. It settles the rent to their last day, issues
// numbered documents and can't be undone, so it's previewed for the very day being confirmed.
export default function EndLeasePage() {
  return (
    <LeaseActionPage title="End lease" action="END">
      {(lease) => <EndForm lease={lease} />}
    </LeaseActionPage>
  );
}

const endSchema = z.object({
  moveOutDate: isoDateSchema('Enter their last day.'),
  note: optionalTextSchema(500),
});
type EndInputs = z.input<typeof endSchema>;
type EndValues = z.output<typeof endSchema>;

function EndForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const to = `/leases/${lease.id}`;
  const form = useForm<EndInputs, unknown, EndValues>({
    resolver: zodResolver(endSchema),
    // Under notice their last day is known. Otherwise it's left blank, not filled with today:
    // the rent is settled to it, so the Owner has to say it.
    defaultValues: {
      moveOutDate: lease.status === 'NOTICE' ? (lease.moveOutDate ?? '') : '',
      note: '',
    },
  });
  const { errors } = form.formState;
  const typed = useWatch({ control: form.control, name: 'moveOutDate' });
  // While a year is being typed the input already gives days such as 0002-12-26.
  const lastDay = isIsoDate(typed) && typed >= '2000' ? typed : null;
  const preview = useEndPreview(lease.id, lastDay);
  const end = useEndLease(lease.id);

  const dateRefusal = messageFor('moveOutDate', preview.error);
  const onSubmit = form.handleSubmit(({ moveOutDate, note }) => {
    end.mutate(note === null ? { moveOutDate } : { moveOutDate, note }, {
      onSuccess: (result) => {
        const state: NoticeState = { notice: endedText(result), warnings: result.warnings };
        navigate(to, { state });
      },
    });
  });

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        <Field data-invalid={errors.moveOutDate !== undefined || dateRefusal !== null}>
          <FieldLabel htmlFor="moveOutDate">Their last day</FieldLabel>
          <DateInput
            id="moveOutDate"
            readOnly={end.isPending}
            aria-invalid={errors.moveOutDate !== undefined || dateRefusal !== null}
            {...form.register('moveOutDate')}
          />
          <FieldDescription>
            The day they left, today at the latest. Rent is due for that day too.
          </FieldDescription>
          <FieldError
            errors={[
              errors.moveOutDate,
              dateRefusal === null ? undefined : { message: dateRefusal },
            ]}
          />
        </Field>
        <Field data-invalid={errors.note !== undefined}>
          <FieldLabel htmlFor="note">Note (optional)</FieldLabel>
          <Textarea id="note" rows={2} {...form.register('note')} />
          <FieldError errors={[errors.note]} />
        </Field>
        {lastDay !== null && (
          <PreviewGate preview={preview} what="what ending it will do">
            {(data) => <EndingSummary preview={data} lease={lease} />}
          </PreviewGate>
        )}
        <LeaseRefusal
          // The preview's refusal of the date is shown under the date, and the write's own
          // refusal of it would only repeat it.
          previewError={dateRefusal === null ? preview.error : null}
          writeError={
            dateRefusal !== null && messageFor('moveOutDate', end.error) !== null ? null : end.error
          }
          lease={lease}
          onChecked={end.reset}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="destructive"
            disabled={end.isPending || lastDay === null || !isReady(preview)}
          >
            {end.isPending
              ? 'Ending…'
              : lastDay === null
                ? 'End the lease'
                : `End the lease on ${formatDate(lastDay)}`}
          </Button>
          <ButtonLink to={to} variant="outline">
            Cancel
          </ButtonLink>
          <p className="text-sm text-muted-foreground">This can't be undone.</p>
        </div>
      </FieldGroup>
    </form>
  );
}
