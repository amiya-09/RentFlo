import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import type { LeaseMember } from '@/api/leases';
import {
  REFUND_METHOD_LABEL,
  REFUND_METHODS,
  useRefundSources,
  type AskedRefund,
  type RefundBody,
} from '@/api/refunds';
import { useSettings } from '@/api/settings';
import { ButtonLink } from '@/components/ButtonLink';
import { DateInput } from '@/components/DateInput';
import { LoadError } from '@/components/LoadError';
import { MoneyInput } from '@/components/MoneyInput';
import { SubmitButton } from '@/components/SubmitButton';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { formatDate, todayIn } from '@/lib/dates';
import { formatPaise, paiseToRupeesInput } from '@/lib/money';
import { refusedRequestId } from '@/lib/requestIdRefusal';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import { useRequestId } from '@/lib/useRequestId';
import {
  askedText,
  refundBody,
  refundSchema,
  type RefundInputs,
  type RefundLimits,
  type RefundValues,
} from './refundRules';

interface RefundFormProps {
  kind: 'DEPOSIT' | 'CREDIT';
  leaseId: string;
  requestKey: string; // what is being refunded, for useRequestId
  duePaise: number;
  members: LeaseMember[];
  to: string; // where it goes afterwards, and on Cancel
  send: (body: RefundBody) => Promise<AskedRefund>;
}

// One form for both refunds, of a deposit and of a lease's credit: the API's bodies are the same.
// First it reads what the form needs: today, and the online payments the money can go back through.
export function RefundForm(props: RefundFormProps) {
  const settings = useSettings();
  const sources = useRefundSources(props.kind, props.leaseId);
  const failed = settings.isError ? settings : sources.isError ? sources : null;
  if (settings.data !== undefined && sources.data !== undefined) {
    const today = todayIn(settings.data.timezone);
    return <Form {...props} limits={{ duePaise: props.duePaise, sources: sources.data, today }} />;
  }
  return failed === null ? (
    <p className="text-muted-foreground">Looking for online payments it can go back through…</p>
  ) : (
    <LoadError
      what="the payments of this lease"
      error={failed.error}
      onRetry={() => void failed.refetch()}
      retrying={failed.isFetching}
    />
  );
}

function Form({
  kind,
  requestKey,
  members,
  to,
  send,
  limits,
}: RefundFormProps & { limits: RefundLimits }) {
  // As they were when the form opened. After a lost answer the deposit is read again, and if the
  // refund did go through there's ₹0 left to refund: with limits that follow it, the form would
  // refuse the very retry that finds that out. The server checks every amount anyway.
  const [opened] = useState(limits);
  const { duePaise, sources, today } = opened;
  const navigate = useNavigate();
  const [requestId, release] = useRequestId(requestKey);
  const form = useForm<RefundInputs, unknown, RefundValues>({
    // A schema per submit: which fields are asked for depends on the method chosen.
    resolver: (values, context, options) =>
      zodResolver(refundSchema(values, opened))(values, context, options),
    defaultValues: {
      method: 'UPI',
      amountPaise: '',
      payeeTenantId: members.length === 1 ? (members[0]?.id ?? '') : '',
      paidOn: today,
      reference: '',
      sourcePaymentId: '',
    },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit } = useFormError(form.setError, [
    'method',
    'amountPaise',
    'payeeTenantId',
    'paidOn',
    'reference',
    'sourcePaymentId',
  ]);
  const [method, sourceId] = useWatch({
    control: form.control,
    name: ['method', 'sourcePaymentId'],
  });
  const online = method === 'RAZORPAY';
  const source = online ? sources.find(({ id }) => id === sourceId) : undefined;
  const mostPaise = Math.min(duePaise, source?.refundablePaise ?? duePaise);
  const used = refusedRequestId(error);

  const onSubmit = form.handleSubmit((values) =>
    submit(
      async () => {
        try {
          const body = refundBody(values, requestId);
          const asked = await send(body);
          // Also when Razorpay refused it (FAILED): it was recorded, and undone. Another try is
          // another refund.
          release();
          const payee = members.find(({ id }) => id === values.payeeTenantId)?.name ?? 'the tenant';
          const state: NoticeState = {
            notice: askedText(asked, body, payee, kind),
            warnings: asked.warnings,
          };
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
        <Field data-invalid={errors.method !== undefined}>
          <FieldLabel htmlFor="method">How the money goes back</FieldLabel>
          <NativeSelect id="method" {...form.register('method')}>
            {REFUND_METHODS.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {value === 'RAZORPAY'
                  ? 'Through Razorpay: it sends the money'
                  : `I paid it myself, by ${REFUND_METHOD_LABEL[value]}`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>
            {online
              ? 'Razorpay sends it to the card, UPI or bank account it was paid from. This button moves the money.'
              : 'This only records money you have already sent. It sends nothing.'}
          </FieldDescription>
          <FieldError errors={[errors.method]} />
        </Field>

        {online && (
          <Field data-invalid={errors.sourcePaymentId !== undefined}>
            <FieldLabel htmlFor="sourcePaymentId">Back through which payment</FieldLabel>
            {sources.length === 0 ? (
              <p className="text-sm">
                No online payment can carry it: there is none, or it's more than 6 months old, or it
                has gone back already. Send the money yourself instead.
              </p>
            ) : (
              <NativeSelect
                id="sourcePaymentId"
                aria-invalid={errors.sourcePaymentId !== undefined}
                {...form.register('sourcePaymentId')}
              >
                <NativeSelectOption value="">Choose…</NativeSelectOption>
                {sources.map((payment) => (
                  <NativeSelectOption key={payment.id} value={payment.id}>
                    {payment.payer?.name}, {formatPaise(payment.amountPaise)}
                    {payment.paidOn === null ? '' : ` on ${formatDate(payment.paidOn)}`} (up to{' '}
                    {formatPaise(payment.refundablePaise ?? 0)})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            <FieldError errors={[errors.sourcePaymentId]} />
          </Field>
        )}

        <Field data-invalid={errors.amountPaise !== undefined}>
          <FieldLabel htmlFor="amountPaise">Amount</FieldLabel>
          <div className="flex items-center gap-2">
            <MoneyInput id="amountPaise" control={form.control} name="amountPaise" />
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                form.setValue('amountPaise', paiseToRupeesInput(mostPaise), {
                  shouldDirty: true,
                })
              }
            >
              The most: {formatPaise(mostPaise)}
            </Button>
          </div>
          <FieldError errors={[errors.amountPaise]} />
        </Field>

        {!online && (
          <>
            <Field data-invalid={errors.payeeTenantId !== undefined}>
              <FieldLabel htmlFor="payeeTenantId">Who got it</FieldLabel>
              <NativeSelect
                id="payeeTenantId"
                aria-invalid={errors.payeeTenantId !== undefined}
                {...form.register('payeeTenantId')}
              >
                {members.length > 1 && <NativeSelectOption value="">Choose…</NativeSelectOption>}
                {members.map((member) => (
                  <NativeSelectOption key={member.id} value={member.id}>
                    {member.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <FieldError errors={[errors.payeeTenantId]} />
            </Field>
            <Field data-invalid={errors.paidOn !== undefined}>
              <FieldLabel htmlFor="paidOn">Day you paid it</FieldLabel>
              <DateInput
                id="paidOn"
                max={today}
                aria-invalid={errors.paidOn !== undefined}
                {...form.register('paidOn')}
              />
              <FieldError errors={[errors.paidOn]} />
            </Field>
            <Field data-invalid={errors.reference !== undefined}>
              <FieldLabel htmlFor="reference">UTR or reference</FieldLabel>
              <Input
                id="reference"
                aria-invalid={errors.reference !== undefined}
                {...form.register('reference')}
              />
              {method === 'CASH' && <FieldDescription>Optional for cash.</FieldDescription>}
              <FieldError errors={[errors.reference]} />
            </Field>
          </>
        )}

        <WriteRefusal
          error={error}
          message={banner}
          unsure="We couldn't tell if that was done. Press the button again: the same refund can't be sent or recorded twice."
        />
        {used && (
          <p className="text-sm">
            An earlier try went through after all, with something different in it. Look at the
            statement before refunding again.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText={online ? 'Asking Razorpay…' : 'Recording…'}
            waitSeconds={waitSeconds}
            disabled={used || (online && sources.length === 0)}
          >
            {online ? 'Refund through Razorpay' : 'Record the refund'}
          </SubmitButton>
          <ButtonLink to={to} variant="outline">
            {used ? 'Look at the statement' : 'Cancel'}
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
