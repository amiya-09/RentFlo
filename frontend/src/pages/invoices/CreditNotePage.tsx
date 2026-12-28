import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import type { z } from 'zod';
import { useIssueCreditNote, type InvoiceDetail } from '@/api/invoices';
import { ButtonLink } from '@/components/ButtonLink';
import { DetailList } from '@/components/DetailList';
import { MoneyInput } from '@/components/MoneyInput';
import { SavedAfterAll } from '@/components/SavedAfterAll';
import { SubmitButton } from '@/components/SubmitButton';
import { UnsureNotice } from '@/components/UnsureNotice';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import { isUnsure } from '@/lib/forms';
import { formatPaise, parseRupeesToPaise } from '@/lib/money';
import type { NoticeState } from '@/lib/routeNotice';
import { refusedRequestId } from '@/lib/requestIdRefusal';
import { useFormError } from '@/lib/useFormError';
import { useSentOnce } from '@/lib/useSentOnce';
import { creditNoteSchema } from './creditNote';
import { InvoiceActionPage } from './InvoiceActionPage';
import { creditNotedText, creditNoteEffect } from './invoiceText';

// POST /invoices/:id/credit-notes: an invoice was too high. An issued invoice never changes, so
// it's lowered by a numbered document of its own.
export default function CreditNotePage() {
  return (
    <InvoiceActionPage title="Issue a credit note" action="ISSUE_CREDIT_NOTE">
      {(invoice) => <CreditNoteForm invoice={invoice} />}
    </InvoiceActionPage>
  );
}

type Schema = ReturnType<typeof creditNoteSchema>;

function CreditNoteForm({ invoice }: { invoice: InvoiceDetail }) {
  const navigate = useNavigate();
  const to = `/invoices/${invoice.id}`;
  const issue = useIssueCreditNote(invoice.id);
  const creditNote = useSentOnce(`credit-note:${invoice.id}`, (note: z.output<Schema>, requestId) =>
    issue.mutateAsync({ ...note, requestId }),
  );
  const form = useForm<z.input<Schema>, unknown, z.output<Schema>>({
    resolver: zodResolver(creditNoteSchema(invoice.creditablePaise)),
    defaultValues: { amountPaise: '', reason: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit, clear } = useFormError(form.setError, [
    'amountPaise',
    'reason',
  ]);
  const typed = parseRupeesToPaise(useWatch({ control: form.control, name: 'amountPaise' }));

  const onSubmit = form.handleSubmit((values) =>
    submit(
      async () => {
        const state: NoticeState = { notice: creditNotedText(await creditNote.send(values)) };
        navigate(to, { state });
      },
      { once: true },
    ),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        <DetailList
          items={[
            ['Billed', formatPaise(invoice.totalPaise)],
            ['Credited so far', formatPaise(invoice.creditedPaise)],
            ['Still owed', formatPaise(invoice.balancePaise)],
          ]}
        />
        {/* Locked after an unknown answer: the same details go out again (useSentOnce). */}
        <fieldset disabled={creditNote.locked} className="flex min-w-0 flex-col gap-5">
          <Field data-invalid={errors.amountPaise !== undefined}>
            <FieldLabel htmlFor="amountPaise">Amount to take off</FieldLabel>
            <MoneyInput id="amountPaise" control={form.control} name="amountPaise" />
            <FieldDescription>
              {typed.ok && typed.paise > 0 && typed.paise <= invoice.creditablePaise
                ? creditNoteEffect(invoice, typed.paise)
                : `At most ${formatPaise(invoice.creditablePaise)}.`}
            </FieldDescription>
            <FieldError errors={[errors.amountPaise]} />
          </Field>
          <Field data-invalid={errors.reason !== undefined}>
            <FieldLabel htmlFor="reason">Reason</FieldLabel>
            <Textarea
              id="reason"
              rows={2}
              aria-invalid={errors.reason !== undefined}
              {...form.register('reason')}
            />
            <FieldDescription>The tenants see this on the invoice.</FieldDescription>
            <FieldError errors={[errors.reason]} />
          </Field>
        </fieldset>
        {creditNote.locked && (
          <UnsureNotice
            look={to}
            lookLabel="Look at the invoice"
            busy={isSubmitting}
            onNotThere={() => {
              creditNote.notThere();
              clear();
            }}
          >
            Send it again: the same credit note can't be issued twice. Or look for it on the invoice
            first.
          </UnsureNotice>
        )}
        {!isUnsure(error) && <WriteRefusal error={error} message={banner} unsure="" />}
        <SavedAfterAll error={error} look="Look at the invoice before issuing another." />
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText="Issuing…"
            waitSeconds={waitSeconds}
            disabled={refusedRequestId(error)}
          >
            {creditNote.locked ? 'Send it again' : 'Issue credit note'}
          </SubmitButton>
          <ButtonLink to={to} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
