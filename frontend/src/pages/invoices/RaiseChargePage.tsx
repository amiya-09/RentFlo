import { zodResolver } from '@hookform/resolvers/zod';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { CHARGE_LINE_KINDS, useRaiseCharge, type NewChargeLine } from '@/api/invoices';
import type { LeaseDetail } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { MoneyInput } from '@/components/MoneyInput';
import { SavedAfterAll } from '@/components/SavedAfterAll';
import { SubmitButton } from '@/components/SubmitButton';
import { UnsureNotice } from '@/components/UnsureNotice';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { isUnsure } from '@/lib/forms';
import { formatPaise } from '@/lib/money';
import type { NoticeState } from '@/lib/routeNotice';
import { refusedRequestId } from '@/lib/requestIdRefusal';
import { useFormError } from '@/lib/useFormError';
import { useSentOnce } from '@/lib/useSentOnce';
import { LeaseActionPage } from '@/pages/leases/LeaseActionPage';
import {
  chargeSchema,
  EMPTY_LINE,
  KIND_LABEL,
  MAX_CHARGE_LINES,
  typedTotal,
  type ChargeInputs,
  type ChargeValues,
} from './chargeValues';
import { chargedText } from './invoiceText';

// POST /invoices: something other than rent or the deposit is owed. A missed bill, damage found
// at move-out, days of rent no invoice covers.
export default function RaiseChargePage() {
  return (
    <LeaseActionPage title="Raise a charge" action="RAISE_CHARGE">
      {(lease) => <ChargeForm lease={lease} />}
    </LeaseActionPage>
  );
}

function ChargeForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const raise = useRaiseCharge(lease.id);
  const charge = useSentOnce(`charge:${lease.id}`, (lines: NewChargeLine[], requestId) =>
    raise.mutateAsync({ lines, requestId }),
  );
  const form = useForm<ChargeInputs, unknown, ChargeValues>({
    resolver: zodResolver(chargeSchema),
    defaultValues: { lines: [EMPTY_LINE] },
  });
  // Rows the Owner can add and remove. `field.id` is React Hook Form's own key for a row: with
  // the position as the key, removing the first row would leave its text in the second.
  const { fields, append, remove } = useFieldArray({ control: form.control, name: 'lines' });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit, clear } = useFormError(form.setError, ['lines']);
  const total = typedTotal(useWatch({ control: form.control, name: 'lines' }));

  const onSubmit = form.handleSubmit(({ lines }) =>
    submit(
      async () => {
        const { invoice } = await charge.send(lines);
        const state: NoticeState = { notice: chargedText(invoice) };
        navigate(`/invoices/${invoice.id}`, { state });
      },
      { once: true },
    ),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        {/* A disabled <fieldset> disables every input and button in it: after an unknown answer the
            same details go out again, so they mustn't look as if they could be changed. */}
        <fieldset disabled={charge.locked} className="flex min-w-0 flex-col gap-5">
          {fields.map((field, index) => {
            const rowErrors = errors.lines?.[index];
            const label = (name: string) =>
              fields.length === 1 ? name : `${name}, line ${index + 1}`;
            return (
              <div key={field.id} className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
                <Field
                  data-invalid={rowErrors?.description !== undefined}
                  className="sm:col-span-2"
                >
                  <FieldLabel htmlFor={`${field.id}-description`}>
                    {label('What it is for')}
                  </FieldLabel>
                  <Input
                    id={`${field.id}-description`}
                    aria-invalid={rowErrors?.description !== undefined}
                    {...form.register(`lines.${index}.description`)}
                  />
                  <FieldError errors={[rowErrors?.description]} />
                </Field>
                <Field data-invalid={rowErrors?.kind !== undefined}>
                  <FieldLabel htmlFor={`${field.id}-kind`}>{label('Kind')}</FieldLabel>
                  <NativeSelect id={`${field.id}-kind`} {...form.register(`lines.${index}.kind`)}>
                    {CHARGE_LINE_KINDS.map((kind) => (
                      <NativeSelectOption key={kind} value={kind}>
                        {KIND_LABEL[kind]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldError errors={[rowErrors?.kind]} />
                </Field>
                <Field data-invalid={rowErrors?.amountPaise !== undefined}>
                  <FieldLabel htmlFor={`${field.id}-amount`}>{label('Amount')}</FieldLabel>
                  <MoneyInput
                    id={`${field.id}-amount`}
                    control={form.control}
                    name={`lines.${index}.amountPaise`}
                  />
                  <FieldError errors={[rowErrors?.amountPaise]} />
                </Field>
                {fields.length > 1 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="justify-self-start"
                    onClick={() => remove(index)}
                  >
                    Remove line {index + 1}
                  </Button>
                )}
              </div>
            );
          })}
          {/* About the lines together. `root` is where Zod's message about a whole array lands;
            the server's own lands on the array itself. */}
          <FieldError errors={[errors.lines?.root, errors.lines]} />
          <div className="flex flex-wrap items-center gap-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={fields.length >= MAX_CHARGE_LINES}
              onClick={() => append(EMPTY_LINE)}
            >
              Add a line
            </Button>
            <p>
              Total: <strong>{formatPaise(total)}</strong>
            </p>
          </div>
        </fieldset>
        {charge.locked && (
          <UnsureNotice
            look={`/invoices?leaseId=${lease.id}`}
            lookLabel="Look at the lease's invoices"
            busy={isSubmitting}
            onNotThere={() => {
              charge.notThere();
              clear();
            }}
          >
            Send it again: the same charge can't be raised twice. Or look for it in the lease's
            invoices first.
          </UnsureNotice>
        )}
        {!isUnsure(error) && <WriteRefusal error={error} message={banner} unsure="" />}
        <SavedAfterAll error={error} look="Look at the lease's invoices before raising another." />
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText="Raising…"
            waitSeconds={waitSeconds}
            disabled={refusedRequestId(error)}
          >
            {charge.locked ? 'Send it again' : 'Raise the charge'}
          </SubmitButton>
          <ButtonLink to={`/leases/${lease.id}`} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
