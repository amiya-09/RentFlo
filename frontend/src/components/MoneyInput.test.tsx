import { zodResolver } from '@hookform/resolvers/zod';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { ApiError } from '@/lib/api';
import { applyApiError, isoDateSchema, rupeesSchema } from '@/lib/forms';
import { paiseToRupeesInput } from '@/lib/money';
import { DateInput } from './DateInput';
import { FormErrorBanner } from './FormErrorBanner';
import { MoneyInput } from './MoneyInput';

// A small form the way piece 42+ screens build theirs: field names are the API's body keys,
// the form holds text, and the schema hands over paise and "YYYY-MM-DD".
const schema = z.object({
  rentPaise: rupeesSchema(),
  startDate: isoDateSchema('Enter the start date.'),
});

function RentForm({
  startPaise,
  onSave,
}: {
  startPaise?: number;
  onSave: (body: z.output<typeof schema>) => Promise<void>;
}) {
  const [banner, setBanner] = useState<string | null>(null);
  // Three types here: what the fields hold (text), a context nobody uses, and what the
  // schema hands to onSubmit (paise as a number).
  const form = useForm<z.input<typeof schema>, unknown, z.output<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: {
      rentPaise: startPaise === undefined ? '' : paiseToRupeesInput(startPaise),
      startDate: '',
    },
  });
  const { errors } = form.formState;
  const onSubmit = form.handleSubmit(async (body) => {
    try {
      await onSave(body);
    } catch (err) {
      setBanner(applyApiError(err, form.setError, ['rentPaise', 'startDate']));
    }
  });
  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate>
      <FormErrorBanner message={banner} />
      <Field>
        <FieldLabel htmlFor="rentPaise">Monthly rent</FieldLabel>
        <MoneyInput id="rentPaise" control={form.control} name="rentPaise" />
        <FieldError errors={[errors.rentPaise]} />
      </Field>
      <Field>
        <FieldLabel htmlFor="startDate">Start date</FieldLabel>
        <DateInput id="startDate" {...form.register('startDate')} />
        <FieldError errors={[errors.startDate]} />
      </Field>
      <button type="submit">Save</button>
    </form>
  );
}

function setup(props: { startPaise?: number; fail?: unknown } = {}) {
  const saved: z.output<typeof schema>[] = [];
  const user = userEvent.setup();
  render(
    <RentForm
      startPaise={props.startPaise}
      onSave={(body) => {
        saved.push(body);
        return props.fail === undefined ? Promise.resolve() : Promise.reject(props.fail);
      }}
    />,
  );
  return { user, saved };
}

const rent = () => screen.getByLabelText('Monthly rent');
const start = () => screen.getByLabelText('Start date');

describe('MoneyInput and DateInput in a form', () => {
  it('rupees as typed, shown as they will be saved, sent as paise; the day as YYYY-MM-DD', async () => {
    const { user, saved } = setup();

    await user.type(rent(), '1,50,000.5');
    expect(screen.getByText('₹1,50,000.50')).toBeVisible();
    await user.type(start(), '2026-12-23');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(saved).toEqual([{ rentPaise: 15000050, startDate: '2026-12-23' }]);
  });

  it('starts from an amount in paise, as plain rupees to edit', () => {
    setup({ startPaise: 1500050 });
    expect(rent()).toHaveValue('15000.50');
    expect(screen.getByText('₹15,000.50')).toBeVisible();
  });

  it('an amount it cannot read is refused under the field, with no preview, nothing sent', async () => {
    const { user, saved } = setup();

    await user.type(rent(), '15.123');
    await user.type(start(), '2026-12-23');
    expect(screen.queryByText(/^₹\d/)).not.toBeInTheDocument(); // the preview, not the ₹ sign
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Use at most 2 digits after the decimal point.')).toBeVisible();
    expect(rent()).toHaveAttribute('aria-invalid', 'true');
    expect(saved).toEqual([]);
  });

  it('zero and blanks are refused', async () => {
    const { user, saved } = setup();

    await user.type(rent(), '0');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Enter an amount above ₹0.')).toBeVisible();
    expect(screen.getByText('Enter the start date.')).toBeVisible();
    expect(saved).toEqual([]);
  });

  it("the server's error at the body key lands under the money field", async () => {
    const { user } = setup({
      startPaise: 1500000,
      fail: new ApiError(400, 'Validation failed', 'VALIDATION_ERROR', [
        { path: ['rentPaise'], message: 'Rent must be at least ₹1,000.' },
      ]),
    });

    await user.type(start(), '2026-12-23');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Rent must be at least ₹1,000.')).toBeVisible();
    expect(rent()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Validation failed')).not.toBeInTheDocument(); // no banner
  });
});
