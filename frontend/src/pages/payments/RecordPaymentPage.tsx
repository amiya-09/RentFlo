import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import type { InvoiceDetail } from '@/api/invoices';
import { OFFLINE_METHODS, PAYMENT_METHOD_LABEL, useRecordPayment } from '@/api/payments';
import { useSettings } from '@/api/settings';
import { ButtonLink } from '@/components/ButtonLink';
import { DateInput } from '@/components/DateInput';
import { DetailList } from '@/components/DetailList';
import { LoadError } from '@/components/LoadError';
import { MoneyInput } from '@/components/MoneyInput';
import { SubmitButton } from '@/components/SubmitButton';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { todayIn } from '@/lib/dates';
import { withoutNulls } from '@/lib/forms';
import { formatPaise, paiseToRupeesInput, parseRupeesToPaise } from '@/lib/money';
import type { NoticeState } from '@/lib/routeNotice';
import { refusedRequestId } from '@/lib/requestIdRefusal';
import { useFormError } from '@/lib/useFormError';
import { useRequestId } from '@/lib/useRequestId';
import { InvoiceActionPage } from '@/pages/invoices/InvoiceActionPage';
import { paymentEffect, recordedText } from './paymentText';
import {
  recordPaymentSchema,
  type RecordPaymentInputs,
  type RecordPaymentValues,
} from './recordPayment';

// POST /invoices/:id/payments: money the Owner received outside the app.
export default function RecordPaymentPage() {
  const settings = useSettings();
  return (
    <InvoiceActionPage title="Record a payment" action="RECORD_PAYMENT">
      {(invoice) =>
        settings.data !== undefined ? (
          <RecordPaymentForm invoice={invoice} today={todayIn(settings.data.timezone)} />
        ) : settings.isError ? (
          <LoadError
            what="your settings"
            error={settings.error}
            onRetry={() => void settings.refetch()}
            retrying={settings.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading…</p>
        )
      }
    </InvoiceActionPage>
  );
}

function RecordPaymentForm({ invoice, today }: { invoice: InvoiceDetail; today: string }) {
  const navigate = useNavigate();
  const to = `/invoices/${invoice.id}`;
  const record = useRecordPayment(invoice.id);
  const [requestId, release] = useRequestId(`payment:${invoice.id}`);
  const [only, ...others] = invoice.members;
  const form = useForm<RecordPaymentInputs, unknown, RecordPaymentValues>({
    resolver: zodResolver(recordPaymentSchema(today)),
    defaultValues: {
      amountPaise: '', // typed, or the button: a filled-in amount nobody read would be recorded
      method: 'UPI_DIRECT',
      payerTenantId: others.length === 0 ? (only?.id ?? '') : '',
      paidOn: today,
      reference: '',
    },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit } = useFormError(form.setError, [
    'amountPaise',
    'method',
    'payerTenantId',
    'paidOn',
    'reference',
  ]);
  const typed = parseRupeesToPaise(useWatch({ control: form.control, name: 'amountPaise' }));

  const onSubmit = form.handleSubmit((values) =>
    submit(
      async () => {
        try {
          const { reference, ...rest } = values;
          const result = await record.mutateAsync({
            ...rest,
            ...withoutNulls({ reference }),
            requestId,
          });
          release(); // recorded: the next payment on this invoice is another one
          const state: NoticeState = { notice: recordedText(result) };
          navigate(to, { state });
        } catch (err) {
          if (refusedRequestId(err)) {
            release();
          }
          throw err;
        }
      },
      { once: true },
    ),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        <DetailList
          items={[
            ['Still owed', formatPaise(invoice.balancePaise)],
            invoice.pendingPaise === 0
              ? null
              : ['Being paid online now', formatPaise(invoice.pendingPaise)],
          ]}
        />
        <Field data-invalid={errors.amountPaise !== undefined}>
          <FieldLabel htmlFor="amountPaise">Amount received</FieldLabel>
          <div className="flex items-center gap-2">
            <MoneyInput id="amountPaise" control={form.control} name="amountPaise" />
            {invoice.availablePaise > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  form.setValue('amountPaise', paiseToRupeesInput(invoice.availablePaise), {
                    shouldValidate: true,
                  })
                }
              >
                All of it: {formatPaise(invoice.availablePaise)}
              </Button>
            )}
          </div>
          {typed.ok && typed.paise > 0 && (
            <FieldDescription>{paymentEffect(invoice, typed.paise)}</FieldDescription>
          )}
          <FieldError errors={[errors.amountPaise]} />
        </Field>
        <Field data-invalid={errors.method !== undefined}>
          <FieldLabel htmlFor="method">How it was paid</FieldLabel>
          <NativeSelect id="method" {...form.register('method')}>
            {OFFLINE_METHODS.map((method) => (
              <NativeSelectOption key={method} value={method}>
                {PAYMENT_METHOD_LABEL[method]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldError errors={[errors.method]} />
        </Field>
        <Field data-invalid={errors.payerTenantId !== undefined}>
          <FieldLabel htmlFor="payerTenantId">Who paid</FieldLabel>
          <NativeSelect
            id="payerTenantId"
            aria-invalid={errors.payerTenantId !== undefined}
            {...form.register('payerTenantId')}
          >
            {others.length > 0 && <NativeSelectOption value="">Choose…</NativeSelectOption>}
            {invoice.members.map((member) => (
              <NativeSelectOption key={member.id} value={member.id}>
                {member.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldError errors={[errors.payerTenantId]} />
        </Field>
        <Field data-invalid={errors.paidOn !== undefined}>
          <FieldLabel htmlFor="paidOn">Day it arrived</FieldLabel>
          <DateInput
            id="paidOn"
            max={today}
            aria-invalid={errors.paidOn !== undefined}
            {...form.register('paidOn')}
          />
          <FieldError errors={[errors.paidOn]} />
        </Field>
        <Field data-invalid={errors.reference !== undefined}>
          <FieldLabel htmlFor="reference">Reference</FieldLabel>
          <Input
            id="reference"
            aria-invalid={errors.reference !== undefined}
            {...form.register('reference')}
          />
          <FieldDescription>
            Optional: a UTR or cheque number. It's on the receipt.
          </FieldDescription>
          <FieldError errors={[errors.reference]} />
        </Field>
        <WriteRefusal
          error={error}
          message={banner}
          unsure="We couldn't tell if that was saved. Press the button again: the same payment can't be recorded twice."
        />
        {refusedRequestId(error) && (
          <p className="text-sm">
            An earlier try was saved after all, with something different in it. Look at the payments
            on the invoice before recording another.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText="Recording…"
            waitSeconds={waitSeconds}
            disabled={refusedRequestId(error)}
          >
            Record payment
          </SubmitButton>
          <ButtonLink to={to} variant="outline">
            {refusedRequestId(error) ? 'Look at the invoice' : 'Cancel'}
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
