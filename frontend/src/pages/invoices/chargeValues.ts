import { z } from 'zod';
import { CHARGE_LINE_KINDS, type ChargeLineKind } from '@/api/invoices';
import { rupeesSchema } from '@/lib/forms';
import { formatPaise, MAX_PAISE, parseRupeesToPaise } from '@/lib/money';

// The rules of POST /invoices, for the form.

export const MAX_CHARGE_LINES = 20;

export const KIND_LABEL: Record<ChargeLineKind, string> = {
  OTHER: 'Repairs, damage or other',
  UTILITY: 'Electricity, water or gas',
};

export const chargeSchema = z.object({
  lines: z
    .array(
      z.object({
        kind: z.enum(CHARGE_LINE_KINDS),
        description: z
          .string()
          .trim()
          .min(1, 'Say what it is for.')
          .max(200, 'At most 200 characters.'),
        amountPaise: rupeesSchema(),
      }),
    )
    .min(1, 'Add at least one line.')
    .max(MAX_CHARGE_LINES, `At most ${MAX_CHARGE_LINES} lines.`)
    // Each line fits in one field, but their sum has to fit in one invoice too.
    .refine((lines) => totalOf(lines) <= MAX_PAISE, {
      error: `The lines add up to more than ${formatPaise(MAX_PAISE)}, the most for one invoice.`,
    }),
});

export type ChargeInputs = z.input<typeof chargeSchema>;
export type ChargeValues = z.output<typeof chargeSchema>;

export const EMPTY_LINE: ChargeInputs['lines'][number] = {
  kind: 'OTHER',
  description: '',
  amountPaise: '',
};

export function totalOf(lines: readonly { amountPaise: number }[]): number {
  return lines.reduce((sum, line) => sum + line.amountPaise, 0);
}

// The total of what's typed so far. Lines not filled in, or not an amount yet, count as nothing.
export function typedTotal(lines: readonly { amountPaise?: string }[]): number {
  return totalOf(
    lines.map(({ amountPaise = '' }) => {
      const parsed = parseRupeesToPaise(amountPaise);
      return { amountPaise: parsed.ok ? parsed.paise : 0 };
    }),
  );
}
