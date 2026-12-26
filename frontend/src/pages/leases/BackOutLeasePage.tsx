import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { z } from 'zod';
import { useBackOutLease, useBackOutPreview, type LeaseDetail } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import { formatDate } from '@/lib/dates';
import { optionalTextSchema } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { EndingSummary } from './EndingSummary';
import { LeaseActionPage } from './LeaseActionPage';
import { LeaseRefusal } from './LeaseRefusal';
import { endedText } from './leaseText';
import { PreviewGate } from './PreviewGate';
import { isReady } from './previews';

// POST /leases/:id/back-out: an active lease whose tenants never moved in. Possible up to and
// including its first day. The last day isn't asked: it's the day before the first.
export default function BackOutLeasePage() {
  return (
    <LeaseActionPage title="They backed out" action="BACK_OUT">
      {(lease) => <BackOutForm lease={lease} />}
    </LeaseActionPage>
  );
}

const backOutSchema = z.object({ note: optionalTextSchema(500) });

function BackOutForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const to = `/leases/${lease.id}`;
  const preview = useBackOutPreview(lease.id);
  const backOut = useBackOutLease(lease.id);
  const form = useForm<z.input<typeof backOutSchema>, unknown, z.output<typeof backOutSchema>>({
    resolver: zodResolver(backOutSchema),
    defaultValues: { note: '' },
  });
  const { errors } = form.formState;

  const onSubmit = form.handleSubmit(({ note }) => {
    backOut.mutate(note === null ? {} : { note }, {
      onSuccess: (result) => {
        const state: NoticeState = { notice: endedText(result), warnings: result.warnings };
        navigate(to, { state });
      },
    });
  });

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        <p>
          For tenants who never moved in. The lease was to start on {formatDate(lease.startDate)};
          any rent billed is credited back in full.
        </p>
        <PreviewGate preview={preview} what="what this will do">
          {(data) => <EndingSummary preview={data} lease={lease} />}
        </PreviewGate>
        <Field data-invalid={errors.note !== undefined}>
          <FieldLabel htmlFor="note">Note (optional)</FieldLabel>
          <Textarea id="note" rows={2} {...form.register('note')} />
          <FieldError errors={[errors.note]} />
        </Field>
        <LeaseRefusal
          previewError={preview.error}
          writeError={backOut.error}
          lease={lease}
          onChecked={backOut.reset}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="destructive"
            disabled={backOut.isPending || !isReady(preview)}
          >
            {backOut.isPending ? 'Ending…' : 'End it: they backed out'}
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
