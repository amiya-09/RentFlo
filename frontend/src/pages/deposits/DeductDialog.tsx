import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useDeduct, type DepositDetail, type SettlementRow } from '@/api/deposits';
import { DialogFrame, type ActionResult } from '@/components/DialogFrame';
import { MoneyInput } from '@/components/MoneyInput';
import { SubmitButton } from '@/components/SubmitButton';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { rupeesSchema } from '@/lib/forms';
import { formatPaise, paiseToRupeesInput } from '@/lib/money';
import { refusedRequestId } from '@/lib/requestIdRefusal';
import { useFormError } from '@/lib/useFormError';
import { useRequestId } from '@/lib/useRequestId';
import { deductedText, deductLimit } from './depositText';

// POST /deposits/:id/deductions: the deposit pays one unpaid invoice, or part of it. The amount
// starts as the server's proposal, which the Owner has just read in the table.
export function DeductDialog({
  deposit,
  row,
  onClose,
}: {
  deposit: DepositDetail;
  row: SettlementRow;
  onClose: () => void;
}) {
  const deduct = useDeduct(deposit.id);
  const [requestId, release] = useRequestId(`deduction:${deposit.id}:${row.invoiceId}`);
  const [result, setResult] = useState<ActionResult | null>(null);
  // Kept as it was: after a lost answer the deposit is read again, and may hold less only because
  // this deduction went through. A retry must still reach the server to find that out.
  const [limitPaise] = useState(() => deductLimit(deposit, row));
  const form = useForm<{ amountPaise: string }, unknown, { amountPaise: number }>({
    resolver: zodResolver(
      z.object({
        amountPaise: rupeesSchema().refine((paise) => paise <= limitPaise, {
          error: `At most ${formatPaise(limitPaise)} can be deducted for this invoice.`,
        }),
      }),
    ),
    defaultValues: { amountPaise: paiseToRupeesInput(row.proposedPaise) },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit } = useFormError(form.setError, ['amountPaise']);
  const used = refusedRequestId(error);

  const onSubmit = form.handleSubmit(({ amountPaise }) =>
    submit(
      async () => {
        try {
          const deducted = await deduct.mutateAsync({
            requestId,
            invoiceId: row.invoiceId,
            amountPaise,
          });
          release();
          setResult({ notice: deductedText(deducted) });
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
    <DialogFrame
      title={`Deduct for ${row.number}`}
      description={`${row.description ?? 'This invoice'}: ${formatPaise(row.duePaise)} is owed. The deposit pays it, and it can be undone until the deposit is settled.`}
      result={result}
      busy={isSubmitting}
      onClose={onClose}
    >
      <form onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4">
        <FieldGroup>
          <Field data-invalid={errors.amountPaise !== undefined}>
            <FieldLabel htmlFor="deduct-amount">Amount to deduct</FieldLabel>
            <MoneyInput id="deduct-amount" control={form.control} name="amountPaise" />
            {row.fromCreditPaise > 0 && (
              <FieldDescription>
                Credit on the lease pays {formatPaise(row.fromCreditPaise)} of it first.
              </FieldDescription>
            )}
            <FieldError errors={[errors.amountPaise]} />
          </Field>
          <WriteRefusal
            error={error}
            message={banner}
            unsure="We couldn't tell if that was done. Press the button again: the same deduction can't be made twice."
          />
          {used && (
            <p className="text-sm">
              An earlier try went through after all, with another amount. Close this and look at the
              statement.
            </p>
          )}
        </FieldGroup>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={isSubmitting} onClick={onClose}>
            {used ? 'Close' : 'Cancel'}
          </Button>
          <SubmitButton
            pending={isSubmitting}
            pendingText="Deducting…"
            waitSeconds={waitSeconds}
            disabled={used}
          >
            Deduct
          </SubmitButton>
        </DialogFooter>
      </form>
    </DialogFrame>
  );
}
