import type { ComponentProps } from 'react';
import { useController, type Control, type FieldValues, type Path } from 'react-hook-form';
import { Input } from '@/components/ui/input';
import { formatPaise, parseRupeesToPaise } from '@/lib/money';

// An amount in rupees. The form field holds the text as typed ("150000", "1,50,000.50");
// rupeesSchema (lib/forms.ts) turns it into paise on submit. Under the input, the amount as
// it will be saved ("₹1,50,000"), so a missing or extra zero shows before anything is sent.
//
// It reads and writes the field through React Hook Form's useController, which needs the
// form's `control` and the field's `name`. A generic component: `T` is the form's values,
// so `name` must be one of that form's fields (a typo is a type error), and `TOut` is what
// its schema turns them into on submit (paise instead of text), which RHF tracks separately.
type MoneyInputProps<T extends FieldValues, TOut> = Omit<
  ComponentProps<'input'>,
  'name' | 'value' | 'defaultValue' | 'onChange' | 'onBlur' | 'type'
> & {
  control: Control<T, unknown, TOut>;
  name: Path<T>;
};

export function MoneyInput<T extends FieldValues, TOut>({
  control,
  name,
  ...props
}: MoneyInputProps<T, TOut>) {
  const { field, fieldState } = useController({ control, name });
  const text = typeof field.value === 'string' ? field.value : '';
  const parsed = parseRupeesToPaise(text);

  return (
    <div className="grid gap-1">
      <div className="relative">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-sm text-muted-foreground"
        >
          ₹
        </span>
        <Input
          {...props}
          // name, ref (so RHF can focus the field on an error), onChange, onBlur, disabled
          {...field}
          value={text}
          type="text"
          inputMode="decimal" // a phone shows the number pad with a decimal point
          autoComplete="off"
          aria-invalid={fieldState.invalid}
          className="pl-6"
        />
      </div>
      {parsed.ok && <p className="text-xs text-muted-foreground">{formatPaise(parsed.paise)}</p>}
    </div>
  );
}
