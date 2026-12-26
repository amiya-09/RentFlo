import { zodResolver } from '@hookform/resolvers/zod';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { CHARGE_LINE_KINDS, useRaiseCharge } from '@/api/invoices';
import type { LeaseDetail } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { MoneyInput } from '@/components/MoneyInput';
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
import { useFormError } from '@/lib/useFormError';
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
        const { invoice } = await raise.mutateAsync(lines);
        const state: NoticeState = { notice: chargedText(invoice) };
        navigate(`/invoices/${invoice.id}`, { state });
      },
      { once: true },
    ),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        {fields.map((field, index) => {
          const rowErrors = errors.lines?.[index];
          const label = (name: string) =>
            fields.length === 1 ? name : `${name}, line ${index + 1}`;
          return (
            <div key={field.id} className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
              <Field data-invalid={rowErrors?.description !== undefined} className="sm:col-span-2">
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
        {isUnsure(error) ? (
          <UnsureNotice
            look={`/invoices?leaseId=${lease.id}`}
            lookLabel="Look at the lease's invoices"
            onNotThere={clear}
          >
            Look for the charge in the lease's invoices: sending it again could bill it twice.
          </UnsureNotice>
        ) : (
          <WriteRefusal error={error} message={banner} unsure="" />
        )}
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText="Raising…"
            waitSeconds={waitSeconds}
            disabled={isUnsure(error)}
          >
            Raise the charge
          </SubmitButton>
          <ButtonLink to={`/leases/${lease.id}`} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
