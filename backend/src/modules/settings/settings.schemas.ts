import { z } from 'zod';
import { isTimeZoneName } from '../../lib/dates.js';

// SPEC rule 1: both billing days are 1–28 (every month has them) and the due day can't be
// before the generation day. The database repeats this as the AppSettings_days CHECK.
const dayOfMonthSchema = z.number().int().min(1).max(28);

// Stored exactly as sent (after trimming). Not as Intl's resolved name: this Node's ICU
// resolves Asia/Kolkata to the old alias Asia/Calcutta, which would silently change the
// Owner's choice.
const timeZoneSchema = z
  .string()
  .trim()
  .refine(isTimeZoneName, 'Unknown time zone. Use an IANA name such as Asia/Kolkata.');

// PATCH /settings, strict like every PATCH: a missing field is left alone, {} and unknown
// keys are 400. No field can be cleared, so nothing is nullable.
export const updateSettingsBodySchema = z
  .strictObject({
    businessName: z.string().trim().min(1).max(200),
    businessAddress: z.string().trim().min(1).max(500),
    invoiceGenerationDay: dayOfMonthSchema,
    invoiceDueDay: dayOfMonthSchema,
    timezone: timeZoneSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change')
  // Both days sent: checked here. Only one sent: the service checks it against the stored
  // other day, under the settings row lock.
  .superRefine((body, ctx) => {
    const { invoiceGenerationDay: generation, invoiceDueDay: due } = body;
    if (generation !== undefined && due !== undefined && due < generation) {
      ctx.addIssue({
        code: 'custom',
        path: ['invoiceDueDay'],
        message: `The due day (${due}) must be on or after the generation day (${generation})`,
      });
    }
  });

export type UpdateSettingsBody = z.infer<typeof updateSettingsBodySchema>;
